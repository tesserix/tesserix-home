/**
 * Secrets on AWS (infra/aws): SSM_ENV is "NAME=/param/path,..."; each variable
 * not already set is read through the Parameters and Secrets Lambda extension
 * the Lambda carries. Unset on GKE and locally, so a no-op there. Values are
 * never logged. An entry written "NAME=?/param/path" is optional: if it cannot
 * be read the variable stays unset and the app runs without that feature (for
 * non-security settings such as an analytics key; secrets stay required). Same
 * contract as platform-api's config.LoadSSMEnv, which also refuses an empty
 * entry. No Node imports: the site's edge middleware uses it.
 */
const EXTENSION_URL = "http://localhost:2773/systemsmanager/parameters/get";

export async function loadSsmEnv(
  spec: string | undefined = process.env.SSM_ENV,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!spec?.trim()) return;
  for (const raw of spec.split(",")) {
    const entry = raw.trim();
    const eq = entry.indexOf("=");
    const name = entry.slice(0, eq).trim();
    const target = entry.slice(eq + 1).trim();
    const optional = target.startsWith("?");
    const path = optional ? target.slice(1) : target;
    if (eq < 1 || !path) throw new Error(`ssm-env: malformed entry "${name || entry}"`);
    if (process.env[name] !== undefined) continue;
    try {
      process.env[name] = await readParameter(path, fetchImpl);
    } catch (err) {
      if (!optional) throw err;
      console.warn(`ssm-env: optional ${name} left unset: ${(err as Error).message}`);
    }
  }
}

async function readParameter(path: string, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(`${EXTENSION_URL}?withDecryption=true&name=${encodeURIComponent(path)}`, {
    headers: { "X-Aws-Parameters-Secrets-Token": process.env.AWS_SESSION_TOKEN ?? "" },
    signal: AbortSignal.timeout(5000),
  });
  if (res.status !== 200) throw new Error(`ssm-env: ${path}: ${res.status}`);
  const body = (await res.json()) as { Parameter?: { Value?: string } };
  const value = body.Parameter?.Value;
  if (!value) throw new Error(`ssm-env: ${path}: empty value`);
  return value;
}

let loaded: Promise<void> | null = null;

/**
 * loadSsmEnv once per process. A failure is not cached: the caller fails
 * closed and the next call reads again (only the variables still unset).
 */
export function ensureSsmEnv(fetchImpl?: typeof fetch): Promise<void> {
  loaded ??= loadSsmEnv(process.env.SSM_ENV, fetchImpl).catch((err: unknown) => {
    loaded = null;
    throw err;
  });
  return loaded;
}
