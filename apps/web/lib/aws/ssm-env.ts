/**
 * A copy of apps/console/lib/aws/ssm-env.ts (keep the two in step).
 * Secrets on AWS (infra/aws): SSM_ENV is "NAME=/param/path,..."; each variable
 * not already set is read through the Parameters and Secrets Lambda extension
 * the server Lambda carries. Unset on GKE and locally, so a no-op there.
 * Values are never logged. Same contract as platform-api's config.LoadSSMEnv.
 */
const EXTENSION_URL = "http://localhost:2773/systemsmanager/parameters/get";

export async function loadSsmEnv(
  spec: string | undefined = process.env.SSM_ENV,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!spec) return;
  for (const raw of spec.split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const eq = entry.indexOf("=");
    const name = entry.slice(0, eq).trim();
    const path = entry.slice(eq + 1).trim();
    if (eq < 1 || !path) throw new Error(`ssm-env: malformed entry "${name || entry}"`);
    if (process.env[name] !== undefined) continue;
    const res = await fetchImpl(`${EXTENSION_URL}?withDecryption=true&name=${encodeURIComponent(path)}`, {
      headers: { "X-Aws-Parameters-Secrets-Token": process.env.AWS_SESSION_TOKEN ?? "" },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status !== 200) throw new Error(`ssm-env: ${path}: ${res.status}`);
    const body = (await res.json()) as { Parameter?: { Value?: string } };
    const value = body.Parameter?.Value;
    if (!value) throw new Error(`ssm-env: ${path}: empty value`);
    process.env[name] = value;
  }
}

let loaded: Promise<void> | null = null;

/** loadSsmEnv once per process; a failure is not cached, so the next request retries. */
export function ensureSsmEnv(): Promise<void> {
  loaded ??= loadSsmEnv().catch((err: unknown) => {
    loaded = null;
    throw err;
  });
  return loaded;
}
