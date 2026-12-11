import { describe, expect, it } from "vitest";

import { pickTarget, type Run } from "./deploy-gate";

// main is a → b → c → d (oldest first); a commit is an ancestor of itself.
const history = ["a", "b", "c", "d"];
const isAncestor = (x: string, y: string) => history.includes(x) && history.indexOf(x) <= history.indexOf(y);
let clock = 0;
const run = (head_sha: string, conclusion: string | null = "success"): Run => ({
  head_sha,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  created_at: new Date(Date.UTC(2026, 11, 1, 0, 0, ++clock)).toISOString(),
});
// Newest first, as the API lists them.
const wf = (name: string, ...runs: Run[]) => ({ name, runs: runs.reverse() });

describe("pickTarget", () => {
  it("ships a Go-only commit once Platform API is green, gated on the last CI run before it", () => {
    const ci = run("a");
    const api = run("b");
    expect(pickTarget([wf("CI", ci), wf("Platform API", api)], isAncestor, "d").sha).toBe("b");
  });

  it("does not ship while the other workflow is red for the commit or an ancestor", () => {
    const api = run("a", "failure");
    const ci = run("b");
    const out = pickTarget([wf("CI", ci), wf("Platform API", api)], isAncestor, "d");
    expect(out).toEqual({ sha: null, reason: "Platform API ended failure on a" });
  });

  it("waits while a run for the target or an ancestor is in progress", () => {
    const api = run("a", null);
    const ci = run("b");
    expect(pickTarget([wf("CI", ci), wf("Platform API", api)], isAncestor, "d").reason).toMatch(/still running on a/);
  });

  it("ships the newest commit once the older run it waited on finishes", () => {
    // a (Go) and b (TS): CI for b finished first and waited; now Platform API for a is green.
    const api = run("a");
    const ci = run("b");
    expect(pickTarget([wf("CI", ci), wf("Platform API", api)], isAncestor, "d").sha).toBe("b");
  });

  it("uses the commit's own run over an older one, and ignores runs not on main", () => {
    const [a, b, c, gone] = [run("a", "failure"), run("b"), run("c"), run("gone")];
    const out = pickTarget([wf("CI", a, c), wf("Platform API", b, gone)], isAncestor, "d");
    expect(out.sha).toBe("c");
  });

  it("refuses when a required workflow has never run for the target's history", () => {
    expect(pickTarget([wf("CI", run("b")), wf("Platform API")], isAncestor, "d")).toEqual({
      sha: null,
      reason: "no Platform API run for b or its ancestors",
    });
    expect(pickTarget([wf("CI"), wf("Platform API")], isAncestor, "d").sha).toBeNull();
  });
});
