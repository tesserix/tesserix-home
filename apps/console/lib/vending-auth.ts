import "server-only";
import { cookies } from "next/headers";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

export const operators = ["samyak.rout@gmail.com", "sampurnarout@gmail.com", "subratkrout@gmail.com"];
export const vendingPath = "/auth/vending-machine-checklist";
export const sessionName = "__Secure-vending-id";
export const cookieOptions = { path: vendingPath, httpOnly: true, secure: true, sameSite: "strict" as const };

export function vendingIdentity(payload: JWTPayload) {
  if (payload.token_use !== "id" || payload.email_verified !== true ||
      typeof payload.email !== "string" || !operators.includes(payload.email.toLowerCase()) || !payload.sub) return null;
  if (!Array.isArray(payload.identities) || !payload.identities.some(identity => identity?.providerName === "Google")) return null;
  return payload.sub;
}

let keys: ReturnType<typeof createRemoteJWKSet> | undefined;

export async function verifyVendingToken(token: string) {
  const issuer = process.env.VENDING_ISSUER;
  const audience = process.env.VENDING_CLIENT_ID;
  if (!issuer || !audience) return null;
  keys ??= createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"));
  const { payload } = await jwtVerify(token, keys, {
    issuer, audience, algorithms: ["RS256"], requiredClaims: ["exp", "sub", "iat"],
  });
  return vendingIdentity(payload);
}

export async function vendingUser() {
  const token = (await cookies()).get(sessionName)?.value;
  return token ? verifyVendingToken(token).catch(() => null) : null;
}
