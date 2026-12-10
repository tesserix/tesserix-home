import "server-only";

/**
 * The console signs its calls to platform-api's IAM function URL when
 * `PLATFORM_API_SIGV4=true` (AWS); the signer is shared with the site.
 */
export { signedHeaders } from "@tesserix/aws-runtime/sigv4";

export function sigv4Enabled(): boolean {
  return process.env.PLATFORM_API_SIGV4 === "true";
}
