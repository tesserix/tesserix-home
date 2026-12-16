import { describe, expect, it } from "vitest";

import { deliveryState, readPageNumber, readView } from "./page";
import { storeNameMap } from "@/lib/store-names";

describe("readView", () => {
  const VIEWS = [{ value: "a" }, { value: "b" }] as const;

  it("maps mark8ly tenants by their own id, ignoring other products", () => {
    expect(
      storeNameMap([
        { id: "mark8ly:t-1", name: "Glebe Flowers", status: "active", source: "mark8ly" },
        { id: "helivanta:t-1", name: "Clinic", status: "active", source: "helivanta" },
      ]),
    ).toEqual({ "t-1": "Glebe Flowers" });
  });

  it("takes an offered view and falls back to the default for anything else", () => {
    expect(readView({ jobs: "b" }, "jobs", VIEWS, "a")).toBe("b");
    expect(readView({ jobs: "nonsense" }, "jobs", VIEWS, "a")).toBe("a");
    expect(readView({}, "jobs", VIEWS, "a")).toBe("a");
    expect(readView({ jobs: ["b", "a"] }, "jobs", VIEWS, "a")).toBe("a");
  });
});

describe("readPageNumber", () => {
  it("is 1 unless the URL carries a positive whole number", () => {
    expect(readPageNumber({ p: "3" }, "p")).toBe(3);
    expect(readPageNumber({ p: "0" }, "p")).toBe(1);
    expect(readPageNumber({ p: "-2" }, "p")).toBe(1);
    expect(readPageNumber({ p: "2.5" }, "p")).toBe(1);
    expect(readPageNumber({ p: "x" }, "p")).toBe(1);
    expect(readPageNumber({}, "p")).toBe(1);
  });
});

describe("deliveryState", () => {
  it("is ready with rows", () => {
    expect(deliveryState({ error: null, rows: [1], filtered: false })).toEqual({ kind: "ready" });
  });

  it("is empty on the default view and filtered-empty on any other", () => {
    expect(deliveryState({ error: null, rows: [], filtered: false })).toEqual({ kind: "empty" });
    expect(deliveryState({ error: null, rows: [], filtered: true })).toEqual({ kind: "filtered-empty" });
  });

  it("is the calm unavailable state on a 501, not an error", () => {
    const state = deliveryState({
      error: Object.assign(new Error("x"), { status: 501, code: "NOT_IMPLEMENTED" }),
      rows: [],
      filtered: false,
    });
    expect(state.kind).toBe("instrumentation-unavailable");
  });

  it("is an error with our own sentence, never the upstream text, on a failure", () => {
    const state = deliveryState({
      error: Object.assign(new Error("host db.internal"), { status: 503, code: "SERVICE_UNAVAILABLE" }),
      rows: [],
      filtered: false,
    });
    expect(state.kind).toBe("error");
    expect(JSON.stringify(state)).not.toMatch(/db\.internal/);
  });
});
