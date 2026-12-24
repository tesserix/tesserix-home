import { describe, expect, it } from "vitest";

import { accountRoleArn, crossAccountUrlGrants, federationEnv, developmentSubjects, iamPrincipals, invokeUrlPolicy, DEVELOPMENT_ASSISTANCE, MARK8LY_ADMIN, MARK8LY_CALLERS, MARK8LY_DEVELOPMENT, MARK8LY_PRODUCTION, PLATFORM_API_ROLE_ARN, ROAMIE_ADMIN } from "./iam";

const role = (name: string) => `arn:aws:iam::916521377677:role/${name}`;

describe("iamPrincipals", () => {
  it("keys each principal by its role ARN", () => {
    const json = iamPrincipals([
      [role("console"), { kind: "operator-proxy" }],
      [role("site"), { kind: "service", capabilities: ["site-intake"] }],
    ]);
    expect(JSON.parse(json)).toEqual({
      [role("console")]: { kind: "operator-proxy" },
      [role("site")]: { kind: "service", capabilities: ["site-intake"] },
    });
  });

  it("refuses a role listed twice", () => {
    expect(() =>
      iamPrincipals([
        [role("shared"), { kind: "operator-proxy" }],
        [role("shared"), { kind: "service", capabilities: ["site-intake"] }],
      ]),
    ).toThrow("listed twice");
  });

  it("refuses anything but a path-free role ARN (an assumed-role ARN never matches a pathed key)", () => {
    expect(() => iamPrincipals([["arn:aws:iam::916521377677:role/path/x", { kind: "operator-proxy" }]])).toThrow();
    expect(() => iamPrincipals([["console", { kind: "operator-proxy" }]])).toThrow();
  });
});

describe("invokeUrlPolicy", () => {
  const fn = "arn:aws:lambda:ap-south-1:916521377677:function:platform-api";
  const statements = () => JSON.parse(invokeUrlPolicy(fn)).Statement as Record<string, unknown>[];

  it("grants both actions on that function only", () => {
    expect(statements().map((s) => [s.Action, s.Resource])).toEqual([
      ["lambda:InvokeFunctionUrl", fn],
      ["lambda:InvokeFunction", fn],
    ]);
  });

  it("holds InvokeFunction to calls made through the function URL", () => {
    expect(statements()[1]).toMatchObject({ Condition: { Bool: { "lambda:InvokedViaFunctionUrl": "true" } } });
  });

  it("holds InvokeFunctionUrl to the IAM auth type", () => {
    expect(statements()[0]).toMatchObject({ Condition: { StringEquals: { "lambda:FunctionUrlAuthType": "AWS_IAM" } } });
  });
});

describe("mark8ly production grants", () => {
  const admin = accountRoleArn(MARK8LY_PRODUCTION.account, MARK8LY_PRODUCTION.roles.adminServer);

  it("builds the pinned role ARN", () => {
    expect(admin).toBe("arn:aws:iam::838547582458:role/mark8ly-production-admin-server");
  });

  it("grants the URL action for IAM auth only, and InvokeFunction only via the URL", () => {
    expect(crossAccountUrlGrants(admin)).toEqual([
      { action: "lambda:InvokeFunctionUrl", principal: admin, functionUrlAuthType: "AWS_IAM" },
      { action: "lambda:InvokeFunction", principal: admin, invokedViaFunctionUrl: true },
    ]);
  });

  it("accepts the roles as product-scoped services", () => {
    const json = iamPrincipals(
      Object.values(MARK8LY_PRODUCTION.roles).map((name) => [
        accountRoleArn(MARK8LY_PRODUCTION.account, name),
        { kind: "service", capabilities: ["read-plan-catalog"], product: "mark8ly" },
      ]),
    );
    expect(Object.keys(JSON.parse(json))).toHaveLength(3);
  });
});

describe("mark8ly callers", () => {
  const prod = (name: string) => accountRoleArn(MARK8LY_PRODUCTION.account, name);

  it("pins exactly what each mark8ly role may read", () => {
    expect(Object.fromEntries(MARK8LY_CALLERS)).toEqual({
      [prod(MARK8LY_PRODUCTION.roles.adminServer)]: ["product-support", "product-chat", "read-announcements", "read-maintenance"],
      [prod(MARK8LY_PRODUCTION.roles.marketplaceAdmin)]: ["read-plan-catalog", "read-promo-catalog"],
      // mark8ly's one maintenance poller (mark8ly#1576, option a).
      [prod(MARK8LY_PRODUCTION.roles.backendTask)]: ["read-plan-catalog", "read-promo-catalog", "read-maintenance"],
      [accountRoleArn(MARK8LY_DEVELOPMENT.account, MARK8LY_DEVELOPMENT.roles.adminServer)]: ["product-chat"],
    });
  });

  it("lists each role once and builds valid IAM_PRINCIPALS", () => {
    const entries = MARK8LY_CALLERS.map(([arn, capabilities]): [string, { kind: "service"; capabilities: string[]; product: string }] =>
      [arn, { kind: "service", capabilities, product: "mark8ly" }]);
    expect(Object.keys(JSON.parse(iamPrincipals(entries)))).toHaveLength(MARK8LY_CALLERS.length);
  });

  it("marks exactly the development account's roles as development", () => {
    const devAdmin = accountRoleArn(MARK8LY_DEVELOPMENT.account, MARK8LY_DEVELOPMENT.roles.adminServer);
    expect(developmentSubjects()).toBe(`iam:${devAdmin}`);
    // A development role added to MARK8LY_CALLERS reads development without another list to edit.
    const devTask = accountRoleArn(MARK8LY_DEVELOPMENT.account, "mark8ly-development-backend-task");
    expect(developmentSubjects([...MARK8LY_CALLERS, [devTask, ["read-maintenance"]]]).split(",")).toEqual([`iam:${devAdmin}`, `iam:${devTask}`]);
  });

  it("never marks a production role as development", () => {
    const subjects = developmentSubjects().split(",");
    for (const [arn] of MARK8LY_CALLERS.filter(([a]) => a.includes(`:${MARK8LY_PRODUCTION.account}:`))) {
      expect(subjects).not.toContain(`iam:${arn}`);
    }
  });
});

describe("platform-api role", () => {
  it("is pinned to tesserix-platform-api", () => {
    expect(PLATFORM_API_ROLE_ARN).toBe("arn:aws:iam::916521377677:role/tesserix-platform-api");
  });
});

describe("mark8ly admin function", () => {
  it("is mark8ly's generated production admin function in the mark8ly account", () => {
    expect(MARK8LY_ADMIN.functionArn).toBe("arn:aws:lambda:ap-south-1:838547582458:function:mark8ly-production-MarketplaceAdminFunction-matxunee");
    expect(MARK8LY_ADMIN.functionArn).toContain(`:${MARK8LY_PRODUCTION.account}:`);
  });

  it("has mark8ly's production function URL, no trailing slash", () => {
    expect(MARK8LY_ADMIN.url).toBe("https://zpwmb7ozmanovvfaugdfo4xgfu0nlbnj.lambda-url.ap-south-1.on.aws");
    expect(MARK8LY_ADMIN.url.endsWith("/")).toBe(false);
  });
});

describe("development assistance", () => {
  it("pins a separate development function and never grants its client production access", () => {
    expect(DEVELOPMENT_ASSISTANCE.functionArn).toMatch(/^arn:aws:lambda:ap-south-1:737498657979:function:mark8ly-development-MarketplaceAdminFunction-[a-z0-9]+$/);
    expect(DEVELOPMENT_ASSISTANCE.url).not.toBe(MARK8LY_ADMIN.url);
    expect(DEVELOPMENT_ASSISTANCE.url).toMatch(/^https:\/\/[a-z0-9]+\.lambda-url\.ap-south-1\.on\.aws$/);
    const policy = invokeUrlPolicy(DEVELOPMENT_ASSISTANCE.functionArn);
    expect(policy).toContain(DEVELOPMENT_ASSISTANCE.functionArn);
    expect(policy).not.toContain(MARK8LY_ADMIN.functionArn);
  });
});

describe("console federation", () => {
  const mark8ly = "https://m.lambda-url.ap-south-1.on.aws";

  it("pins roamie's production admin function", () => {
    expect(ROAMIE_ADMIN.functionArn).toBe("arn:aws:lambda:ap-south-1:838547582458:function:roamie-production-admin");
  });

  it("leaves roamie out until its URL is known, which platform-api would refuse to start on", () => {
    const env = federationEnv(mark8ly, "");
    expect(env.FEDERATION_PRODUCTS).toBe("mark8ly");
    expect(Object.keys(env).filter((key) => key.startsWith("FEDERATION_ROAMIE_"))).toEqual([]);
  });

  it("serves roamie from the function root with its two entity types", () => {
    const env = federationEnv(mark8ly, "https://r.lambda-url.ap-south-1.on.aws/");
    expect(env).toMatchObject({
      FEDERATION_PRODUCTS: "mark8ly,roamie",
      FEDERATION_ROAMIE_BASE_URL: "https://r.lambda-url.ap-south-1.on.aws",
      FEDERATION_ROAMIE_ENTITIES: "users,deletion-requests",
      FEDERATION_MARK8LY_MARKETPLACE_API_BASE_URL: `${mark8ly}/api/v1/platform`,
    });
  });

  it("is empty when no product has a URL", () => {
    expect(federationEnv("", "")).toEqual({});
  });
});
