// Picks the commit the AWS platform deploy should ship, for .github/workflows/deploy-aws-platform.yml.
//
// The target is the newest commit on main that started a run of any required workflow. It ships
// only when, for EVERY required workflow, the newest run for that commit or one of its ancestors
// finished green: a commit that touched only Go is gated on Platform API and on the last CI run
// before it, and the reverse. A run still in progress means "not yet": its completion re-runs the
// gate. A red run means nothing ships until a later commit turns that workflow green again.
//
// Run in CI: node --experimental-strip-types infra/aws/deploy-gate.ts (GITHUB_TOKEN,
// GITHUB_REPOSITORY, GITHUB_OUTPUT set; the checkout has main's full history). Node built-ins
// only, so it needs no install. Writes `sha=<target>` or `sha=` to GITHUB_OUTPUT.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Workflow file → name, as the deploy workflow's `workflow_run.workflows` lists them. */
export const REQUIRED: Record<string, string> = { "ci.yml": "CI", "platform-api.yml": "Platform API" };

export type Run = { head_sha: string; status: string; conclusion: string | null; created_at: string };

/**
 * `workflows`: each workflow's push runs on main, newest first (as the API lists them).
 * `isAncestor` is true also when the two are equal. `main` is the tip of main.
 */
export function pickTarget(
  workflows: { name: string; runs: Run[] }[],
  isAncestor: (ancestor: string, descendant: string) => boolean,
  main: string,
): { sha: string | null; reason: string } {
  const onMain = workflows
    .flatMap((w) => w.runs)
    .filter((r) => isAncestor(r.head_sha, main))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const target = onMain[0]?.head_sha;
  if (!target) return { sha: null, reason: "no required workflow has run on main" };
  for (const { name, runs } of workflows) {
    const run = runs.find((r) => isAncestor(r.head_sha, target));
    const at = run?.head_sha.slice(0, 7);
    if (!run) return { sha: null, reason: `no ${name} run for ${target.slice(0, 7)} or its ancestors` };
    if (run.status !== "completed") return { sha: null, reason: `${name} is still running on ${at}; its completion re-runs this gate` };
    if (run.conclusion !== "success") return { sha: null, reason: `${name} ended ${run.conclusion} on ${at}` };
  }
  return { sha: target, reason: `every required workflow is green for ${target.slice(0, 7)}` };
}

function isAncestor(ancestor: string, descendant: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { stdio: "ignore" });
    return true;
  } catch {
    return false; // not an ancestor (1), or a commit this checkout does not have (128)
  }
}

async function runsOf(file: string): Promise<Run[]> {
  const url = `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/${file}/runs?branch=main&event=push&per_page=100`;
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`listing ${file} runs: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { workflow_runs: Run[] }).workflow_runs;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const workflows = await Promise.all(Object.entries(REQUIRED).map(async ([file, name]) => ({ name, runs: await runsOf(file) })));
  const main = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const { sha, reason } = pickTarget(workflows, isAncestor, main);
  console.log(`::notice::${sha ? "deploying" : "not deploying"}: ${reason}`);
  appendFileSync(process.env.GITHUB_OUTPUT ?? "/dev/stdout", `sha=${sha ?? ""}\n`);
}
