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
