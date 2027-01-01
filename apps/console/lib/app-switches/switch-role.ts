// The clients account's tesserix-console-switch role (aws-foundation security/clients/console-switch.tf),
// assumed per switch so the console holds no standing access there.
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";

export const requestHandler = { connectionTimeout: 3_000, requestTimeout: 8_000 };

export async function assumeSwitchRole(accountId: string) {
  const res = await new STSClient({ requestHandler }).send(
    new AssumeRoleCommand({
      RoleArn: `arn:aws:iam::${accountId}:role/tesserix-console-switch`,
      RoleSessionName: "tesserix-console-switch",
      DurationSeconds: 900,
    }),
  );
  const c = res.Credentials;
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error("switch: AssumeRole returned no credentials");
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken };
}
