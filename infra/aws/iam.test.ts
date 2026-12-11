import { describe, expect, it } from "vitest";

import { iamPrincipals, invokeUrlPolicy } from "./iam";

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
