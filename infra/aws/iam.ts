// Pure helpers for sst.config.ts's platform-api trust wiring, kept here so they can be tested.

/** What a role may be to platform-api: platform-auth's IAM_PRINCIPALS entry (Go `ParseIAMPrincipals`). */
export type IamPrincipal =
  | { kind: "operator-proxy" }
  | { kind: "service"; capabilities: string[]; product?: string };

/**
 * IAM_PRINCIPALS: a JSON object keyed by full role ARN. A role listed twice is refused rather than
 * letting the later entry silently win (two components sharing a role would merge their grants).
 */
export function iamPrincipals(entries: [roleArn: string, principal: IamPrincipal][]): string {
  const out: Record<string, IamPrincipal> = {};
  for (const [arn, principal] of entries) {
    if (!/^arn:aws:iam::\d{12}:role\/[\w+=,.@-]+$/.test(arn)) throw new Error(`IAM_PRINCIPALS: ${arn} is not a role ARN without a path`);
    if (arn in out) throw new Error(`IAM_PRINCIPALS: ${arn} is listed twice`);
    out[arn] = principal;
  }
  return JSON.stringify(out);
}

/**
 * Identity policy letting a role call an IAM-auth function URL. Since October 2025 a URL call needs
 * both actions; InvokeFunction is held to calls made through the URL, so the role cannot send the
 * Invoke API a hand-made function-URL event claiming another caller's identity (platform-auth iam.go).
 */
export function invokeUrlPolicy(functionArn: string): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: "lambda:InvokeFunctionUrl",
        Resource: functionArn,
        Condition: { StringEquals: { "lambda:FunctionUrlAuthType": "AWS_IAM" } },
      },
      {
        Effect: "Allow",
        Action: "lambda:InvokeFunction",
        Resource: functionArn,
        Condition: { Bool: { "lambda:InvokedViaFunctionUrl": "true" } },
      },
    ],
  });
}

/**
 * mark8ly production's roles that call platform-api. Their names are pinned in mark8ly's own
 * sst.config.ts: the ARNs must be known here, in another account, and a Lambda resource policy
 * refuses a principal that does not exist, so mark8ly deploys them first.
 */
export const MARK8LY_PRODUCTION = {
  account: "838547582458",
  roles: {
    adminServer: "mark8ly-production-admin-server",
    marketplaceAdmin: "mark8ly-production-marketplace-admin",
    backendTask: "mark8ly-production-backend-task",
  },
} as const;

/** mark8ly development's admin server role, pinned in mark8ly's sst.config.ts. It files development-tagged support chats. */
export const MARK8LY_DEVELOPMENT = {
  account: "737498657979",
  roles: { adminServer: "mark8ly-development-admin-server" },
} as const;

/**
 * mark8ly production's platform-admin function, which platform-api federates into over IAM. The name
 * and URL are mark8ly's generated ones (no trailing slash): if mark8ly ever replaces the function, both
 * change and must be copied here. sst.config.ts turns federation and the ParityCheck schedule on when
 * the URL is non-empty.
 */
export const MARK8LY_ADMIN = {
  functionArn: "arn:aws:lambda:ap-south-1:838547582458:function:mark8ly-production-MarketplaceAdminFunction-matxunee",
  url: "https://zpwmb7ozmanovvfaugdfo4xgfu0nlbnj.lambda-url.ap-south-1.on.aws",
};

/** Roamie's read-only admin function (its repo, infra/aws/production/admin.tf); fill in url after its apply. */
export const ROAMIE_ADMIN = {
  functionArn: "arn:aws:lambda:ap-south-1:838547582458:function:roamie-production-admin",
  url: "",
};

/** platform-api's federation settings: IAM-only, and a product joins once its URL is known. */
export function federationEnv(mark8lyUrl: string, roamieUrl: string): Record<string, string> {
  const products: string[] = [];
  const env: Record<string, string> = {};
  if (mark8lyUrl) {
    products.push("mark8ly");
    // Both mark8ly services sit behind its one function URL.
    Object.assign(env, {
      FEDERATION_MARK8LY_SERVICES: "marketplace-api,platform-api",
      FEDERATION_MARK8LY_DEFAULT_SERVICE: "marketplace-api",
      FEDERATION_MARK8LY_MARKETPLACE_API_BASE_URL: `${mark8lyUrl}/api/v1/platform`,
      FEDERATION_MARK8LY_MARKETPLACE_API_ENTITIES: "tenants,users",
      FEDERATION_MARK8LY_MARKETPLACE_API_ENDPOINTS: "outbox,onboarding,onboarding-requests,billing,inbox,conversions,email-templates,email-sends,usage",
      FEDERATION_MARK8LY_PLATFORM_API_BASE_URL: `${mark8lyUrl}/platform/api/v1/platform`,
      FEDERATION_MARK8LY_PLATFORM_API_ENDPOINTS: "email-templates",
    });
  }
  if (roamieUrl) {
    products.push("roamie");
    Object.assign(env, {
      FEDERATION_ROAMIE_BASE_URL: roamieUrl.replace(/\/+$/, ""),
      FEDERATION_ROAMIE_ENTITIES: "users,deletion-requests",
    });
  }
  return products.length ? { FEDERATION_PRODUCTS: products.join(","), ...env } : {};
}

/** Dedicated to the four development assistance routes. */
export const DEVELOPMENT_ASSISTANCE = {
  functionArn: "arn:aws:lambda:ap-south-1:737498657979:function:mark8ly-development-MarketplaceAdminFunction-erxrznhf",
  url: "https://udfkpmdcgby3ja24z6lynarvyy0zfdhh.lambda-url.ap-south-1.on.aws",
};

/**
 * The mark8ly roles platform-api admits, and what each may read. Each is a `service` scoped to
 * product mark8ly; each also gets the cross-account URL grants (crossAccountUrlGrants).
 * - production admin server: relays platform tickets and chats, shows the announcement banner;
 *   holds read-maintenance too, unused by mark8ly today.
 * - production API Lambda: reads the plan and promo catalogs.
 * - production backend task: reads the catalogs, and is mark8ly's one maintenance poller
 *   (mark8ly#1576, option a); it shares the state with mark8ly's other servers through mark8ly's
 *   own database, so storefront and onboarding need no role here.
 * - development admin server: development stores chat with the same support team.
 */
export const MARK8LY_CALLERS: readonly [roleArn: string, capabilities: string[]][] = [
  [accountRoleArn(MARK8LY_PRODUCTION.account, MARK8LY_PRODUCTION.roles.adminServer), ["product-support", "product-chat", "read-announcements", "read-maintenance"]],
  [accountRoleArn(MARK8LY_PRODUCTION.account, MARK8LY_PRODUCTION.roles.marketplaceAdmin), ["read-plan-catalog", "read-promo-catalog"]],
  [accountRoleArn(MARK8LY_PRODUCTION.account, MARK8LY_PRODUCTION.roles.backendTask), ["read-plan-catalog", "read-promo-catalog", "read-maintenance"]],
  [accountRoleArn(MARK8LY_DEVELOPMENT.account, MARK8LY_DEVELOPMENT.roles.adminServer), ["product-chat"]],
];

/**
 * The platform-api subjects (`iam:<role arn>`, platform-auth iam.go) that speak for a development
 * environment: every caller in mark8ly's development account. Their support chats are tagged
 * development and they read development's maintenance state, never production's.
 */
export function developmentSubjects(callers: readonly (readonly [string, unknown])[] = MARK8LY_CALLERS): string {
  return callers
    .map(([arn]) => arn)
    .filter((arn) => arn.startsWith(`arn:aws:iam::${MARK8LY_DEVELOPMENT.account}:`))
    .map((arn) => `iam:${arn}`)
    .join(",");
}

/** platform-api's own role, pinned (transform.role in sst.config.ts) so mark8ly's account can grant it by ARN. */
export const PLATFORM_API_ROLE_ARN = "arn:aws:iam::916521377677:role/tesserix-platform-api";

export function accountRoleArn(account: string, name: string): string {
  return `arn:aws:iam::${account}:role/${name}`;
}

/** One `aws.lambda.Permission` worth of arguments, minus the function. */
export type UrlGrant = {
  action: "lambda:InvokeFunctionUrl" | "lambda:InvokeFunction";
  principal: string;
  functionUrlAuthType?: "AWS_IAM";
  invokedViaFunctionUrl?: true;
};

/**
 * The resource-policy half of a cross-account function-URL call (the caller's own identity policy
 * is the other half). Same conditions as invokeUrlPolicy: InvokeFunction only through the URL, so
 * the role cannot hand the Invoke API a made-up function-URL event naming another caller.
 */
export function crossAccountUrlGrants(roleArn: string): UrlGrant[] {
  return [
    { action: "lambda:InvokeFunctionUrl", principal: roleArn, functionUrlAuthType: "AWS_IAM" },
    { action: "lambda:InvokeFunction", principal: roleArn, invokedViaFunctionUrl: true },
  ];
}
