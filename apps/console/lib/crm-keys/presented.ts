import { bearerToken } from "@tesserix/platform-auth";

/**
 * The CRM key a connector request presents, or null.
 *
 * CloudFront's origin access control signs every request to the console's
 * Lambda with its own `Authorization` (SigV4), overwriting the caller's. A
 * viewer-request injection (infra/aws/sst.config.ts) copies the caller's
 * header to `x-forwarded-authorization` first, so that is read first.
 * `authorization` still works locally, and `x-crm-key` is there for clients
 * that can only set a plain header.
 */
export function presentedKey(headers: Headers): string | null {
  return (
    bearerToken(headers.get("x-forwarded-authorization")) ??
    bearerToken(headers.get("authorization")) ??
    (headers.get("x-crm-key")?.trim() || null)
  );
}
