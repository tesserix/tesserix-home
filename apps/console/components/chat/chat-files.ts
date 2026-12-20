"use client";

// Attachment helpers shared by the merchant admin and the Tesserix console (same file in both repos).
// The server stays the authority: it re-checks type, size and content and scans every file before it is served.

import { useCallback, useEffect, useRef, useState } from "react";

import type { ChatFile, PendingFile } from "./chat-kit";

const MB = 1024 * 1024;

const KINDS: Record<string, { type: string; max: number }> = {
  ".png": { type: "image/png", max: 5 * MB },
  ".jpg": { type: "image/jpeg", max: 5 * MB },
  ".jpeg": { type: "image/jpeg", max: 5 * MB },
  ".gif": { type: "image/gif", max: 5 * MB },
  ".webp": { type: "image/webp", max: 5 * MB },
  ".pdf": { type: "application/pdf", max: 10 * MB },
  ".txt": { type: "text/plain", max: 1 * MB },
  ".csv": { type: "text/csv", max: 2 * MB },
};

export const MAX_FILES_PER_MESSAGE = 5;

/** Content type is derived from the extension, never from the browser, which guesses csv differently per OS. */
export function checkFile(file: { name: string; size: number }): { ok: true; contentType: string } | { ok: false; error: string } {
  const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
  const kind = file.name.includes(".") ? KINDS[ext] : undefined;
  if (!kind) return { ok: false, error: "This file type is not allowed." };
  if (file.size <= 0) return { ok: false, error: "This file is empty." };
  if (file.size > kind.max) return { ok: false, error: `Files of this type can be at most ${kind.max / MB} MB.` };
  return { ok: true, contentType: kind.type };
}

export interface WireFile {
  id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  status: ChatFile["status"];
}

export function toChatFiles(files: WireFile[] | undefined): ChatFile[] | undefined {
  return files?.map((f) => ({ id: f.id, filename: f.filename, contentType: f.content_type, sizeBytes: f.size_bytes, status: f.status }));
}

export interface UploadApi {
  request(name: string, contentType: string, size: number): Promise<{ ok: true; id: string; url: string; headers: Record<string, string> } | { ok: false; message: string }>;
  complete(id: string): Promise<{ ok: true } | { ok: false; message: string }>;
}

/** Uploads straight to the object store with the presigned URL, then asks the server to verify what arrived. */
export function useAttachments(api: UploadApi, enabled: boolean) {
  const [pending, setPending] = useState<PendingFile[]>([]);
  const ids = useRef(new Map<string, string>());
  const apiRef = useRef(api);
  useEffect(() => {
    apiRef.current = api;
  });

  const patch = useCallback((key: string, next: Partial<PendingFile>) => setPending((p) => p.map((f) => (f.key === key ? { ...f, ...next } : f))), []);

  const upload = useCallback(async (key: string, file: File, contentType: string) => {
    const req = await apiRef.current.request(file.name, contentType, file.size);
    if (!req.ok) return patch(key, { state: "failed", error: req.message });
    try {
      const put = await fetch(req.url, { method: "PUT", headers: req.headers, body: file });
      if (!put.ok) return patch(key, { state: "failed", error: "The upload did not go through." });
    } catch {
      return patch(key, { state: "failed", error: "The upload did not go through." });
    }
    patch(key, { state: "checking" });
    const done = await apiRef.current.complete(req.id);
    if (!done.ok) return patch(key, { state: "failed", error: done.message });
    ids.current.set(key, req.id);
    patch(key, { state: "ready" });
  }, [patch]);

  const add = useCallback((files: File[]) => {
    if (!enabled) return;
    setPending((current) => {
      const room = MAX_FILES_PER_MESSAGE - current.length;
      const next = [...current];
      files.forEach((file, i) => {
        const key = crypto.randomUUID();
        const verdict = checkFile(file);
        if (i >= room) next.push({ key, filename: file.name, sizeBytes: file.size, state: "failed", error: `Up to ${MAX_FILES_PER_MESSAGE} files per message.` });
        else if (!verdict.ok) next.push({ key, filename: file.name, sizeBytes: file.size, state: "failed", error: verdict.error });
        else {
          next.push({ key, filename: file.name, sizeBytes: file.size, state: "uploading" });
          void upload(key, file, verdict.contentType);
        }
      });
      return next;
    });
  }, [enabled, upload]);

  const remove = useCallback((key: string) => {
    ids.current.delete(key);
    setPending((p) => p.filter((f) => f.key !== key));
  }, []);

  const take = useCallback(() => {
    const out = pending.filter((f) => f.state === "ready").map((f) => ids.current.get(f.key)).filter((x): x is string => !!x);
    ids.current.clear();
    setPending([]);
    return out;
  }, [pending]);

  return { pending, add, remove, take, readyCount: pending.filter((f) => f.state === "ready").length };
}

/** Re-checks files still being scanned until the scanner answers, giving up after about two minutes. */
export function useScanPolling(scanning: string[], poll: (id: string) => Promise<ChatFile["status"] | null>, onStatus: (id: string, status: ChatFile["status"]) => void) {
  const tries = useRef(new Map<string, number>());
  const key = scanning.join(",");
  const pollRef = useRef(poll);
  const onRef = useRef(onStatus);
  useEffect(() => {
    pollRef.current = poll;
    onRef.current = onStatus;
  });
  useEffect(() => {
    if (!key) return;
    const timer = setInterval(async () => {
      for (const id of key.split(",")) {
        const n = (tries.current.get(id) ?? 0) + 1;
        tries.current.set(id, n);
        if (n > 40) continue;
        const status = await pollRef.current(id);
        if (status && status !== "scanning" && status !== "pending") onRef.current(id, status);
      }
    }, 3_000);
    return () => clearInterval(timer);
  }, [key]);
}
