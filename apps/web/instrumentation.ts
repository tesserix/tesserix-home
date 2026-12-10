// On AWS (infra/aws sets SSM_ENV) load the server's secrets from SSM before the
// first request. No-op on GKE and locally.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.SSM_ENV) {
    const { ensureSsmEnv } = await import("@tesserix/aws-runtime/ssm-env");
    await ensureSsmEnv();
  }
}
