import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Composer, MessageList, dayLabel, initials, type ChatBubble } from "./chat-kit";

const b = (key: string, kind: ChatBubble["kind"], author: string, at: string, extra: Partial<ChatBubble> = {}): ChatBubble => ({ key, kind, author, body: `body ${key}`, at, ...extra });

describe("helpers", () => {
  it("builds initials from one or many names", () => {
    expect(initials("Alice")).toBe("A");
    expect(initials("alice  van der berg")).toBe("AB");
    expect(initials("  ")).toBe("?");
  });

  it("labels today, yesterday and older days", () => {
    const now = new Date("2026-12-20T10:00:00");
    expect(dayLabel("2026-12-20T01:00:00", now)).toBe("Today");
    expect(dayLabel("2026-12-19T23:00:00", now)).toBe("Yesterday");
    expect(dayLabel("2026-11-02T09:00:00", now)).toMatch(/2026/);
  });
});

describe("MessageList", () => {
  const t = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

  it("shows the author once for a run of messages and every message body", () => {
    render(<MessageList messages={[b("1", "other", "Alice", t(5)), b("2", "other", "Alice", t(4)), b("3", "own", "You", t(3))]} />);
    expect(screen.getAllByText("Alice")).toHaveLength(1);
    expect(screen.getByText("body 1")).toBeTruthy();
    expect(screen.getByText("body 3")).toBeTruthy();
    expect(screen.getByText("Today")).toBeTruthy();
  });

  it("renders system notices apart from bubbles and flags unsent messages", () => {
    render(<MessageList messages={[b("s", "system", "Support", t(2)), b("f", "own", "You", t(1), { status: "failed" })]} />);
    expect(screen.getByText("body s").className).toContain("rounded-full");
    expect(screen.getByText("Not sent")).toBeTruthy();
  });

  it("announces typing politely", () => {
    render(<MessageList messages={[]} typingLabel="Alice is typing…" />);
    expect(screen.getByRole("status").textContent).toContain("Alice is typing");
  });
});

describe("Composer", () => {
  it("sends on Enter, not on Shift+Enter, and not when empty", () => {
    const onSend = vi.fn();
    const { rerender } = render(<Composer value="" onChange={() => {}} onSend={onSend} />);
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    rerender(<Composer value="hello" onChange={() => {}} onSend={onSend} />);
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter", shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("disables sending while busy", () => {
    render(<Composer value="hello" onChange={() => {}} onSend={() => {}} busy />);
    expect((screen.getByLabelText("Send") as HTMLButtonElement).disabled).toBe(true);
  });
});
