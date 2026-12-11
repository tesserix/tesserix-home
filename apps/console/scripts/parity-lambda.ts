import { ensureSsmEnv } from "@tesserix/aws-runtime/ssm-env";

import { EXIT_OK, runParityCheckJob } from "./parity-check";

/**
 * The nightly parity check on AWS: infra/aws's `ParityCheck` Lambda, run by a
 * schedule with retries off (a retry writes a second row for the same day, see
 * the GKE CronJob's `backoffLimit: 0`). Same job as the CronJob, minus the
 * process exit: a non-zero code fails the invocation instead, after every row
 * it could write is written.
 */
export async function handler(): Promise<{ exitCode: number }> {
  await ensureSsmEnv();
  const exitCode = await runParityCheckJob();
  if (exitCode !== EXIT_OK) throw new Error(`parity check exited ${exitCode}`);
  return { exitCode };
}
