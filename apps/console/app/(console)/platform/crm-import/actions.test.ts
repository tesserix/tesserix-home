import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  getCurrentSession: vi.fn(),
}));
vi.mock("@/lib/db/crm-repo", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/crm-repo")>()),
  previewImport: vi.fn(),
  commitImport: vi.fn(),
}));
// Ruling 15/17: `commitImportAction` goes through the REAL
// `auditedOperation`/`withCrmWrite` (neither mocked) — only the two leaf
// dependencies are, the same way `suppressions/actions.test.ts` tests the
// shared wrapper. `previewImportAction` does not use `withCrmWrite` at all
// (see actions.ts) so it never touches `tesserixQuery`.
vi.mock("@/lib/db/tesserix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/tesserix")>()),
  tesserixQuery: vi.fn(),
  isDatabaseConfigured: vi.fn(),
}));

import { getCurrentSession } from "@tesserix/platform-auth";
import { revalidatePath } from "next/cache";
import { previewImport, commitImport } from "@/lib/db/crm-repo";
import { tesserixQuery, isDatabaseConfigured } from "@/lib/db/tesserix";
import { MAX_IMPORT_ROWS, MAX_TOTAL_ROWS, type ImportRow } from "@/lib/crm";
import { previewImportAction, commitImportAction } from "./actions";

function manyRows(count: number): ImportRow[] {
  return Array.from({ length: count }, (_, i) => ({ email: `row${i}@example.com` }));
}

function signIn(roles: readonly string[] | undefined) {
  vi.mocked(getCurrentSession).mockResolvedValue({
    sub: "sub-1",
    email: "ava@tesserix.app",
    roles,
    iat: 0,
    exp: 0,
  } as never);
}

function lastAuditInsert(): { actor: string; action: string; target: string | null; summary: unknown } {
  const call = vi.mocked(tesserixQuery).mock.calls.at(-1);
  if (!call) throw new Error("tesserixQuery was never called");
  const [, params] = call;
  const [actor, action, target, , metadata] = params as [
    string,
    string,
    string | null,
    string,
    string | null,
  ];
  return { actor, action, target, summary: metadata ? JSON.parse(metadata) : null };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("AUTH_PROVIDER", "zitadel");
  vi.mocked(isDatabaseConfigured).mockReturnValue(true);
  vi.mocked(tesserixQuery).mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const PREVIEW = {
  toCreate: 1,
  matchedExisting: 0,
  skippedSuppressed: 0,
  skippedErased: 0,
  malformed: 0,
  matchedRows: [],
};
const COMMIT_RESULT = {
  importId: "imp1",
  created: 1,
  matchedExisting: 0,
  skippedSuppressed: 0,
  skippedErased: 0,
  malformed: 0,
  droppedWebsiteUrls: 0,
  droppedCountCells: 0,
  droppedMetadataCells: 0,
  matchedRows: [],
};

describe("previewImportAction", () => {
  it("previews under console entry and returns the counts", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(previewImport).mockResolvedValue(PREVIEW);

    const result = await previewImportAction([{ email: "ava@example.com" }]);

    expect(result).toEqual({ ok: true, preview: PREVIEW });
    expect(previewImport).toHaveBeenCalledWith([{ email: "ava@example.com" }]);
  });

  it("refuses a CRM editor (crm without crm-import): a preview is a bulk read", async () => {
    signIn(["read", "crm"]);

    const result = await previewImportAction([{ email: "ava@example.com" }]);

    expect(result.ok).toBe(false);
    expect(previewImport).not.toHaveBeenCalled();
  });

  it("refuses without console entry", async () => {
    signIn(undefined);

    const result = await previewImportAction([{ email: "ava@example.com" }]);

    expect(result).toEqual({
      ok: false,
      message: "You don't have permission to edit the CRM.",
    });
    expect(previewImport).not.toHaveBeenCalled();
  });

  // Preview writes nothing, so it does not go through `withCrmWrite` /
  // `auditedOperation` — no audit row, no tesserixQuery call at all, for a
  // dry run an operator can trigger repeatedly while adjusting a CSV.
  it("never touches tesserixQuery — a preview is not an audited write", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(previewImport).mockResolvedValue(PREVIEW);

    await previewImportAction([{ email: "ava@example.com" }]);

    expect(tesserixQuery).not.toHaveBeenCalled();
  });

  it("maps a database error to a generic message, not the raw text", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(previewImport).mockRejectedValue(new Error("connection terminated"));

    const result = await previewImportAction([{ email: "ava@example.com" }]);

    expect(result).toEqual({ ok: false, message: "Could not preview this import." });
  });

  // The generic message is right and it is not enough on its own: an operator
  // reports seeing it and, before this, that was everything anyone could
  // learn. No stack, no log line, nothing to grep — the failure was
  // undiagnosable from outside the process that raised it.
  it("logs the cause it refuses to show, so the failure can be diagnosed", async () => {
    signIn(["read", "crm", "crm-import"]);
    const error = new Error("connection terminated");
    vi.mocked(previewImport).mockRejectedValue(error);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await previewImportAction([{ email: "ava@example.com" }]);

    expect(logged).toHaveBeenCalledWith(
      "[crm/import] preview failed",
      expect.objectContaining({ name: "Error", message: "connection terminated", rowCount: 1 }),
    );
    logged.mockRestore();
  });

  // The rows are the operator's input and the whole point of the generic
  // message; a log is read by more people and kept longer than the surface
  // that produced it, so the contact details must not follow the error into
  // it.
  it("keeps row data out of that log line", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(previewImport).mockRejectedValue(new Error("boom"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await previewImportAction([{ email: "ava@example.com", name: "Ava Chen" }]);

    const serialised = JSON.stringify(logged.mock.calls);
    expect(serialised).not.toContain("ava@example.com");
    expect(serialised).not.toContain("Ava Chen");
    logged.mockRestore();
  });

  // A capability refusal already has its own message and its own audit row;
  // logging it here as an unexpected fault would put a routine "no" in the
  // error stream and train whoever reads it to skim past the line that means
  // something.
  it("does not log a capability refusal as a fault", async () => {
    signIn([]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await previewImportAction([{ email: "ava@example.com" }]);

    expect(result).toEqual({ ok: false, message: "You don't have permission to edit the CRM." });
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  // An unbounded file holds the pool's one connection for 2×N round trips —
  // refused before the session or the database is touched at all.
  // #248. The batch's lawful basis is validated at THIS boundary, the same
  // place `product` is checked against `ESTATE`, and before the session or
  // the database is touched — an invalid form is not an audited event.
  //
  // These three are the tests that fail when the check is removed. Without
  // them the enum is free text with extra steps: `commitImport` would happily
  // store "we felt like it" in the column a subject-access request is
  // answered from.
  it("refuses a batch with no declared lawful basis, and writes nothing", async () => {
    signIn(["read", "crm", "crm-import"]);
    const result = await commitImportAction([{ email: "ava@example.com" }], "");

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toMatch(/lawful basis/i);
    expect(getCurrentSession).not.toHaveBeenCalled();
    expect(commitImport).not.toHaveBeenCalled();
  });

  it("refuses free text as a lawful basis, and writes nothing", async () => {
    signIn(["read", "crm", "crm-import"]);
    const result = await commitImportAction([{ email: "ava@example.com" }], "we felt like it");

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toMatch(/not a lawful basis/i);
    expect(getCurrentSession).not.toHaveBeenCalled();
    expect(commitImport).not.toHaveBeenCalled();
  });

  it("refuses the pre-migration marker, which existing rows may hold but no new batch may claim", async () => {
    signIn(["read", "crm", "crm-import"]);
    const result = await commitImportAction(
      [{ email: "ava@example.com" }],
      "not_recorded_pre_migration",
    );

    expect(result.ok).toBe(false);
    expect(commitImport).not.toHaveBeenCalled();
  });

  it("refuses a file over MAX_IMPORT_ROWS, before touching the session or the database", async () => {
    const result = await previewImportAction(manyRows(MAX_IMPORT_ROWS + 1));

    expect(result.ok).toBe(false);
    expect(getCurrentSession).not.toHaveBeenCalled();
    expect(previewImport).not.toHaveBeenCalled();
  });

  it("accepts a file at exactly MAX_IMPORT_ROWS", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(previewImport).mockResolvedValue(PREVIEW);

    const result = await previewImportAction(manyRows(MAX_IMPORT_ROWS));

    expect(result.ok).toBe(true);
    expect(previewImport).toHaveBeenCalledTimes(1);
  });
});

describe("commitImportAction", () => {
  it("commits, audits crm.import under the actor's sub, and revalidates", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(commitImport).mockResolvedValue(COMMIT_RESULT);

    const result = await commitImportAction([{ email: "ava@example.com" }], "legitimate_interests", "leads.csv");

    expect(result).toEqual({ ok: true, result: COMMIT_RESULT });
    // 1 row, no explicit totalRows: defaults to rows.length.
    expect(commitImport).toHaveBeenCalledWith(
      [{ email: "ava@example.com" }],
      "ava@tesserix.app",
      "legitimate_interests",
      "leads.csv",
      1,
    );
    const audit = lastAuditInsert();
    expect(audit.actor).toBe("sub-1");
    expect(audit.action).toBe("crm.import");
    expect(audit.summary).toEqual({ created: 1, matched: 0, skipped: 0, erased: 0, malformed: 0 });
    expect(revalidatePath).toHaveBeenCalledWith("/platform/crm-import");
  });

  it("refuses a CRM editor (crm without crm-import), and never calls commitImport", async () => {
    signIn(["read", "crm"]);

    const result = await commitImportAction([{ email: "ava@example.com" }], "legitimate_interests");

    expect(result.ok).toBe(false);
    expect(commitImport).not.toHaveBeenCalled();
  });

  it("refuses without console entry, and never calls commitImport", async () => {
    signIn(undefined);

    const result = await commitImportAction([{ email: "ava@example.com" }], "legitimate_interests");

    expect(result).toEqual({
      ok: false,
      message: "You don't have permission to edit the CRM.",
    });
    expect(commitImport).not.toHaveBeenCalled();
  });

  it("discards the result when the audit write fails, and does not report success", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(commitImport).mockResolvedValue(COMMIT_RESULT);
    vi.mocked(tesserixQuery).mockRejectedValue(new Error("connection terminated"));

    const result = await commitImportAction([{ email: "ava@example.com" }], "legitimate_interests");

    // `auditedOperation` runs the operation FIRST, so by the time the audit
    // write fails the rows are already in the database. "Not saved" was a
    // plain falsehood on the one write that creates hundreds of them, and an
    // operator who believed it would re-upload the same CSV.
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toMatch(/rows were imported/i);
    expect(result.ok === false && result.message).toMatch(/audit log/i);
    expect(result.ok === false && result.message).not.toMatch(/not saved/i);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("refuses a file over MAX_IMPORT_ROWS, before touching the session or the database", async () => {
    const result = await commitImportAction(manyRows(MAX_IMPORT_ROWS + 1), "legitimate_interests");

    expect(result.ok).toBe(false);
    expect(getCurrentSession).not.toHaveBeenCalled();
    expect(commitImport).not.toHaveBeenCalled();
  });

  // Minor: an operator-supplied filename is untrusted input reaching a
  // network-reachable action, same as any CSV cell — bounded before it
  // becomes the audit target or crm_imports.filename.
  it("trims and truncates the filename before it reaches commitImport or the audit target", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(commitImport).mockResolvedValue(COMMIT_RESULT);
    const long = "  " + "a".repeat(400) + ".csv  ";

    await commitImportAction([{ email: "ava@example.com" }], "legitimate_interests", long);

    const [, , , boundedFilename] = vi.mocked(commitImport).mock.calls[0];
    expect(boundedFilename).toHaveLength(255);
    expect(boundedFilename).not.toMatch(/^\s|\s$/);
    const audit = lastAuditInsert();
    // #248: the basis rides the audit target alongside the filename —
    // `AuditSummary` is counts-only, and "under which basis was this batch
    // declared" is a fact about the decision, not a count.
    expect(audit.target).toBe(`${boundedFilename} (legitimate_interests)`);
  });

  // Important 3 / Minor: the caller (import-view.tsx) knows the FULL file
  // size, including rows client-side parsing already dropped as malformed —
  // forwarded through so crm_imports.row_count reflects the whole file, not
  // just the parsed survivors.
  it("forwards an explicit totalRows to commitImport, not just rows.length", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(commitImport).mockResolvedValue(COMMIT_RESULT);

    await commitImportAction([{ email: "ava@example.com" }], "legitimate_interests", "leads.csv", 5);

    expect(commitImport).toHaveBeenCalledWith(
      [{ email: "ava@example.com" }],
      "ava@tesserix.app",
      "legitimate_interests",
      "leads.csv",
      5,
    );
  });

  // Important 2 (review round 2), Ruling 26 (review round 3): totalRows is
  // a server-action parameter, reachable directly over the network with no
  // client in between — same reasoning as the filename test above, but
  // REJECTED rather than clamped: a silently-corrected value still fed the
  // audit record (`parseMalformed` is derived from it), which let a
  // capability-gated operator plant a false audit summary with no error and
  // no trace — `commitImportAction([oneRow], "x.csv", 1e10)` used to write
  // `row_count: 10000, skipped_count: 9999` and audit `malformed: 9999` for
  // a genuinely one-row import.
  it("rejects an absurd totalRows instead of forwarding it to an integer column, and writes nothing", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(commitImport).mockResolvedValue(COMMIT_RESULT);

    const result = await commitImportAction([{ email: "ava@example.com" }], "legitimate_interests", "leads.csv", 1e10);

    expect(result.ok).toBe(false);
    expect(commitImport).not.toHaveBeenCalled();
    expect(tesserixQuery).not.toHaveBeenCalled();
  });

  it("rejects a totalRows over MAX_TOTAL_ROWS, before touching the session", async () => {
    const result = await commitImportAction(
      [{ email: "ava@example.com" }],
      "legitimate_interests",
      "leads.csv",
      MAX_TOTAL_ROWS + 1,
    );

    expect(result.ok).toBe(false);
    expect(getCurrentSession).not.toHaveBeenCalled();
    expect(commitImport).not.toHaveBeenCalled();
  });

  it("rejects a negative or fractional totalRows, and writes nothing", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(commitImport).mockResolvedValue(COMMIT_RESULT);

    const result = await commitImportAction([{ email: "ava@example.com" }], "legitimate_interests", "leads.csv", -3.7);

    expect(result.ok).toBe(false);
    expect(commitImport).not.toHaveBeenCalled();
  });

  it("rejects a totalRows smaller than the committed row count", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(commitImport).mockResolvedValue(COMMIT_RESULT);

    const result = await commitImportAction(
      [{ email: "ava@example.com" }, { email: "second@example.com" }],
      "legitimate_interests",
      "leads.csv",
      1,
    );

    expect(result.ok).toBe(false);
    expect(commitImport).not.toHaveBeenCalled();
  });

  // Minor (review round 2): the audit summary is a THIRD copy of these
  // counts (alongside the preview card and the committed card in
  // import-view.tsx) — it must fold in the same parseMalformed-derived
  // count as the other two, not report `outcome.malformed` bare.
  it("folds the parse-time malformed count (encoded in totalRows) into the audited malformed count", async () => {
    signIn(["read", "crm", "crm-import"]);
    vi.mocked(commitImport).mockResolvedValue(COMMIT_RESULT);

    // 1 row committed, totalRows 4: 3 rows were dropped client-side before
    // commitImport ever saw them.
    await commitImportAction([{ email: "ava@example.com" }], "legitimate_interests", "leads.csv", 4);

    const audit = lastAuditInsert();
    expect(audit.summary).toEqual({ created: 1, matched: 0, skipped: 0, erased: 0, malformed: 3 });
  });
});
