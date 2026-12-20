import { describe, expect, it } from "vitest";

import type { Chat } from "./support-chat";
import { applyBatch, bucketOf, initialState, inBucket, waitLabel, withPositions } from "./support-chat-state";

const chat = (id: string, extra: Partial<Chat> = {}): Chat => ({
  id, environment: "development", tenant_id: "t", tenant_name: "Acme", store_name: "Acme Store", requester_id: "u", requester_name: "Pat",
  status: "queued", queued_at: `2026-12-01T09:0${id}:00Z`, customer_seen_at: "2026-12-01T09:00:00Z", last_message_at: `2026-12-01T09:0${id}:00Z`, created_at: "2026-12-01T09:00:00Z", ...extra,
});
const ev = (seq: number, type: string, payload: Record<string, unknown>, chat_id = "1") => ({ seq, chat_id, type, payload });

describe("queue", () => {
  it("numbers waiting chats oldest first and keeps numbers right after one is accepted", () => {
    const s = initialState([chat("3"), chat("1"), chat("2")]);
    expect(withPositions(s.chats).find((c) => c.id === "1")?.queue_position).toBe(1);
    const after = applyBatch(s, [ev(1, "chat.accepted", { chat: chat("1", { status: "active", assignee_id: "me" }) })], null, "me", 0).state;
    expect(withPositions(after.chats).find((c) => c.id === "2")?.queue_position).toBe(1);
    expect(withPositions(after.chats).find((c) => c.id === "1")?.queue_position).toBeUndefined();
  });

  it("sorts buckets: waiting oldest first, others by latest activity", () => {
    const s = initialState([chat("2", { status: "active", assignee_id: "me", last_message_at: "2026-12-01T10:00:00Z" }), chat("3", { status: "active", assignee_id: "me", last_message_at: "2026-12-01T11:00:00Z" }), chat("4", { status: "active", assignee_id: "bob" })]);
    expect(inBucket(s.chats, "mine", "me").map((c) => c.id)).toEqual(["3", "2"]);
    expect(bucketOf(s.chats["4"], "me")).toBe("others");
  });
});

describe("applyBatch", () => {
  const base = initialState([chat("1", { status: "active", assignee_id: "me" }), chat("2")]);

  it("alerts for a new or released chat so another agent can pick it up", () => {
    const r = applyBatch(base, [ev(1, "chat.created", { chat: chat("5") }, "5"), ev(2, "chat.released", { chat: chat("2") }, "2")], null, "me", 0);
    expect(r.alerts.map((a) => a.kind)).toEqual(["new-chat", "new-chat"]);
  });

  it("counts unread and alerts only for customer messages in my other chats", () => {
    const msg = (author: string) => ({ chat: chat("1", { status: "active", assignee_id: "me" }), message: { id: 1, chat_id: "1", author_type: author, author_name: "Pat", body: "hi", created_at: "x" } });
    expect(applyBatch(base, [ev(1, "message.created", msg("customer"))], "1", "me", 0).alerts).toHaveLength(0);
    const r = applyBatch(base, [ev(1, "message.created", msg("customer"))], "2", "me", 0);
    expect(r.alerts).toHaveLength(1);
    expect(r.state.unread["1"]).toBe(1);
    expect(applyBatch(base, [ev(1, "message.created", msg("agent"))], "2", "me", 0).alerts).toHaveLength(0);
  });

  it("tracks the customer typing for a few seconds and clears it on their message", () => {
    const typing = applyBatch(base, [ev(1, "typing", { party: "customer", typing: true })], null, "me", 1000);
    expect(typing.state.typing["1"]).toBeGreaterThan(1000);
    const sent = applyBatch(typing.state, [ev(2, "message.created", { chat: chat("1"), message: { author_type: "customer" } })], null, "me", 2000);
    expect(sent.state.typing["1"]).toBeUndefined();
  });
});

it("formats waiting time", () => {
  const now = Date.parse("2026-12-01T10:30:00Z");
  expect(waitLabel("2026-12-01T10:29:40Z", now)).toBe("just now");
  expect(waitLabel("2026-12-01T10:12:00Z", now)).toBe("18m");
  expect(waitLabel("2026-12-01T08:00:00Z", now)).toBe("2h 30m");
});
