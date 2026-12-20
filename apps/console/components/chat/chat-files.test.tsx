import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { checkFile, toChatFiles, useAttachments, type UploadApi } from "./chat-files";
import { Composer, MessageList } from "./chat-kit";

const png = (name = "shot.png", size = 1000) => new File([new Uint8Array(size)], name, { type: "image/png" });

describe("checkFile", () => {
  it("derives the content type from the extension and enforces per-type limits", () => {
    expect(checkFile({ name: "a.CSV", size: 10 })).toEqual({ ok: true, contentType: "text/csv" });
    expect(checkFile({ name: "a.png", size: 6 * 1024 * 1024 }).ok).toBe(false);
    expect(checkFile({ name: "a.pdf", size: 9 * 1024 * 1024 }).ok).toBe(true);
    for (const bad of ["a.svg", "a.html", "a.exe", "README", "a.png.exe"]) expect(checkFile({ name: bad, size: 10 }).ok, bad).toBe(false);
    expect(checkFile({ name: "a.png", size: 0 }).ok).toBe(false);
  });

  it("maps wire files to kit files", () => {
    expect(toChatFiles([{ id: "1", filename: "a.png", content_type: "image/png", size_bytes: 5, status: "clean" }])).toEqual([
      { id: "1", filename: "a.png", contentType: "image/png", sizeBytes: 5, status: "clean" },
    ]);
    expect(toChatFiles(undefined)).toBeUndefined();
  });
});

describe("useAttachments", () => {
  const ok = (): UploadApi => ({
    request: vi.fn(async () => ({ ok: true as const, id: "att-1", url: "https://s3.example/put", headers: { "Content-Type": "image/png" } })),
    complete: vi.fn(async () => ({ ok: true as const })),
  });

  it("uploads with the presigned url, completes, and hands over ids once", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = ok();
    const { result } = renderHook(() => useAttachments(api, true));
    act(() => result.current.add([png()]));
    await waitFor(() => expect(result.current.readyCount).toBe(1));
    expect(fetchMock).toHaveBeenCalledWith("https://s3.example/put", expect.objectContaining({ method: "PUT", headers: { "Content-Type": "image/png" } }));
    let ids: string[] = [];
    act(() => { ids = result.current.take(); });
    expect(ids).toEqual(["att-1"]);
    expect(result.current.pending).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("rejects disallowed files locally without calling the server", () => {
    const api = ok();
    const { result } = renderHook(() => useAttachments(api, true));
    act(() => result.current.add([new File(["x"], "evil.exe")]));
    expect(result.current.pending[0]).toMatchObject({ state: "failed" });
    expect(api.request).not.toHaveBeenCalled();
  });

  it("caps files per message at five", () => {
    const api = ok();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
    const { result } = renderHook(() => useAttachments(api, true));
    act(() => result.current.add(Array.from({ length: 7 }, (_, i) => png(`f${i}.png`))));
    expect(result.current.pending.filter((f) => f.state === "failed")).toHaveLength(2);
    vi.unstubAllGlobals();
  });

  it("surfaces a failed object-store upload and does not mark it ready", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 403 })));
    const api = ok();
    const { result } = renderHook(() => useAttachments(api, true));
    act(() => result.current.add([png()]));
    await waitFor(() => expect(result.current.pending[0].state).toBe("failed"));
    expect(api.complete).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("does nothing while attachments are not enabled", () => {
    const { result } = renderHook(() => useAttachments(ok(), false));
    act(() => result.current.add([png()]));
    expect(result.current.pending).toEqual([]);
  });
});

describe("kit rendering", () => {
  const msg = (status: "scanning" | "clean" | "blocked") => ({
    key: "m", kind: "other" as const, author: "Alice", body: "", at: new Date().toISOString(),
    files: [{ id: "f1", filename: "invoice.pdf", contentType: "application/pdf", sizeBytes: 2048, status }],
  });

  it("only lets a clean file be opened", () => {
    const open = vi.fn();
    const { rerender } = render(<MessageList messages={[msg("scanning")]} onOpenFile={open} />);
    fireEvent.click(screen.getByRole("button", { name: /invoice.pdf/ }));
    expect(open).not.toHaveBeenCalled();
    rerender(<MessageList messages={[msg("blocked")]} onOpenFile={open} />);
    expect(screen.getByText("Blocked by security scan")).toBeTruthy();
    rerender(<MessageList messages={[msg("clean")]} onOpenFile={open} />);
    fireEvent.click(screen.getByRole("button", { name: /invoice.pdf/ }));
    expect(open).toHaveBeenCalledWith("f1");
  });

  it("allows sending files alone but never while one is still uploading", () => {
    const onSend = vi.fn();
    const base = { value: "", onChange: () => {}, onSend, onPickFiles: () => {} };
    const { rerender } = render(<Composer {...base} pending={[{ key: "1", filename: "a.png", sizeBytes: 5, state: "ready" }]} />);
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    rerender(<Composer {...base} pending={[{ key: "1", filename: "a.png", sizeBytes: 5, state: "uploading" }]} />);
    expect((screen.getByLabelText("Send") as HTMLButtonElement).disabled).toBe(true);
  });
});
