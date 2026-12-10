import "server-only";

import { createHash } from "node:crypto";

import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { AwsV4Signer } from "aws4fetch";

/**
 * SigV4 for the console's calls to platform-api's IAM function URL
 * (`PLATFORM_API_SIGV4=true`). Service `lambda`, region `AWS_REGION`,
 * credentials from the default chain — on Lambda, the function role's env
 * credentials, session token included.
 *
 * aws4fetch signs (zero-dependency, already in the lockfile via sst);
 * credential-provider-node resolves and refreshes the credentials. The body
 * hash is always sent as `x-amz-content-sha256`: SigV4 signs it either way,
 * and CloudFront-fronted function URLs refuse a POST/PUT without the header.
 */

export function sigv4Enabled(): boolean {
  return process.env.PLATFORM_API_SIGV4 === "true";
}

// Memoised by the SDK: refreshes shortly before the role credentials expire.
let credentials: ReturnType<typeof defaultProvider> | undefined;

/** The headers to send: `headers` plus the SigV4 set for this exact request. */
export async function signedHeaders(
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
): Promise<Record<string, string>> {
  const region = process.env.AWS_REGION;
  if (!region) throw new Error("AWS_REGION is not set");
  credentials ??= defaultProvider();
  const { accessKeyId, secretAccessKey, sessionToken } = await credentials();
  const signer = new AwsV4Signer({
    url,
    method,
    headers: {
      ...headers,
      "x-amz-content-sha256": createHash("sha256").update(body ?? "").digest("hex"),
    },
    body,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    service: "lambda",
    region,
  });
  return Object.fromEntries((await signer.sign()).headers);
}
