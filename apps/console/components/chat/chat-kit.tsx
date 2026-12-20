"use client";

// Presentational chat kit shared by the merchant admin and the Tesserix console (same file in both repos).
// It knows nothing about transport or roles: callers pass messages, mark which are "own", and handle sending.
// Only tokens both apps define are used (background, foreground, border and opacity modifiers).

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { AlertCircle, Check, Clock, FileText, Image as ImageIcon, Loader2, Paperclip, SendHorizontal, ShieldAlert, X } from "lucide-react";
import { Avatar, AvatarFallback, Badge, Button, Textarea } from "@tesserix/web";

export interface ChatFile {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  /** Scan state: only "clean" files can be opened. */
  status: "pending" | "scanning" | "clean" | "blocked" | "rejected";
}

/** A file being uploaded in the composer before the message is sent. */
export interface PendingFile {
  key: string;
  filename: string;
  sizeBytes: number;
  state: "uploading" | "checking" | "ready" | "failed";
  error?: string;
}

export const ACCEPT = ".png,.jpg,.jpeg,.gif,.webp,.pdf,.txt,.csv";

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface ChatBubble {
  key: string;
  kind: "own" | "other" | "system";
  author: string;
  body: string;
  at: string;
  status?: "sending" | "failed" | "sent";
  files?: ChatFile[];
}

const cx = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" ");

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "")).toUpperCase();
}

export function formatTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function dayLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (d.toDateString() === now.toDateString()) return "Today";
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  return d.toDateString() === y.toDateString() ? "Yesterday" : d.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
}

export type Presence = "online" | "away" | "offline";

export function PresenceDot({ state, label }: { state: Presence; label?: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-foreground/60">
      <span aria-hidden className={cx("size-2 rounded-full", state === "online" && "bg-emerald-500", state === "away" && "bg-amber-500", state === "offline" && "bg-foreground/30")} />
      {label ?? (state === "online" ? "Online" : state === "away" ? "Away" : "Offline")}
    </span>
  );
}

export function TypingIndicator({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-xs text-foreground/60" role="status" aria-live="polite">
      <span aria-hidden className="flex gap-1 rounded-full bg-foreground/5 px-2.5 py-2">
        {[0, 150, 300].map((delay) => (
          <span key={delay} className="size-1.5 animate-bounce rounded-full bg-foreground/50" style={{ animationDelay: `${delay}ms` }} />
        ))}
      </span>
      {label}
    </div>
  );
}

function StatusMark({ status }: { status?: ChatBubble["status"] }) {
  if (status === "sending") return <Clock className="size-3" aria-label="Sending" />;
  if (status === "failed") return <AlertCircle className="size-3" aria-label="Not sent" />;
  if (status === "sent") return <Check className="size-3" aria-label="Sent" />;
  return null;
}

function FileChip({ file, own, onOpen }: { file: ChatFile; own: boolean; onOpen?: (id: string) => void }) {
  const Icon = file.contentType.startsWith("image/") ? ImageIcon : FileText;
  const open = file.status === "clean" && onOpen;
  const note =
    file.status === "clean" ? formatSize(file.sizeBytes)
    : file.status === "blocked" ? "Blocked by security scan"
    : file.status === "rejected" ? "Rejected"
    : "Checking for viruses…";
  return (
    <button
      type="button"
      disabled={!open}
      onClick={() => onOpen?.(file.id)}
      aria-label={`${file.filename}, ${note}`}
      className={cx(
        "flex w-full max-w-64 items-center gap-2.5 rounded-xl border px-3 py-2 text-left text-xs transition-colors",
        own ? "border-background/20 bg-background/10 text-background" : "border-border bg-background text-foreground",
        open ? "hover:opacity-80" : "cursor-default opacity-80",
      )}
    >
      {file.status === "blocked" || file.status === "rejected" ? <ShieldAlert className="size-4 shrink-0 text-red-500" /> : file.status === "clean" ? <Icon className="size-4 shrink-0" /> : <Loader2 className="size-4 shrink-0 animate-spin" />}
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{file.filename}</span>
        <span className="block opacity-70">{note}</span>
      </span>
    </button>
  );
}

export function MessageList({ messages, typingLabel, empty, className, onOpenFile }: { messages: ChatBubble[]; typingLabel?: string; empty?: ReactNode; className?: string; onOpenFile?: (id: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => (pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, typingLabel]);

  let lastDay = "";
  return (
    <div ref={ref} role="log" aria-live="polite" aria-label="Conversation" className={cx("flex-1 space-y-1 overflow-y-auto px-4 py-5 sm:px-6", className)}>
      {messages.length === 0 && (empty ?? null)}
      {messages.map((m, i) => {
        const day = dayLabel(m.at);
        const showDay = day !== lastDay;
        lastDay = day;
        const prev = messages[i - 1];
        const grouped = !showDay && prev && prev.kind === m.kind && prev.author === m.author && prev.kind !== "system";
        return (
          <div key={m.key}>
            {showDay && (
              <div className="my-4 flex items-center gap-3 text-[11px] font-medium uppercase tracking-wide text-foreground/40">
                <span className="h-px flex-1 bg-border" />
                {day}
                <span className="h-px flex-1 bg-border" />
              </div>
            )}
            {m.kind === "system" ? (
              <p className="mx-auto my-3 max-w-md rounded-full bg-foreground/5 px-4 py-1.5 text-center text-xs text-foreground/60">{m.body}</p>
            ) : (
              <div className={cx("flex items-end gap-2", m.kind === "own" && "flex-row-reverse", grouped ? "mt-0.5" : "mt-3")}>
                {m.kind === "other" ? (
                  <Avatar className={cx("size-7 shrink-0", grouped && "invisible")}>
                    <AvatarFallback className="bg-foreground/10 text-[10px] font-medium text-foreground">{initials(m.author)}</AvatarFallback>
                  </Avatar>
                ) : null}
                <div className={cx("flex max-w-[78%] flex-col", m.kind === "own" ? "items-end" : "items-start")}>
                  {!grouped && m.kind === "other" && <span className="mb-1 px-1 text-xs font-medium text-foreground/60">{m.author}</span>}
                  <div
                    className={cx(
                      "whitespace-pre-wrap break-words px-3.5 py-2 text-sm leading-relaxed shadow-xs",
                      m.kind === "own" ? "rounded-2xl rounded-br-md bg-foreground text-background" : "rounded-2xl rounded-bl-md bg-foreground/[0.06] text-foreground",
                      m.status === "failed" && "ring-1 ring-red-500/60",
                    )}
                  >
                    {m.body}
                    {m.files && m.files.length > 0 && (
                      <div className={cx("flex flex-col gap-1.5", m.body && "mt-2")}>
                        {m.files.map((f) => <FileChip key={f.id} file={f} own={m.kind === "own"} onOpen={onOpenFile} />)}
                      </div>
                    )}
                  </div>
                  <span className="mt-1 flex items-center gap-1 px-1 text-[11px] text-foreground/40">
                    {formatTime(m.at)}
                    <StatusMark status={m.status} />
                    {m.status === "failed" && <span className="text-red-600">Not sent</span>}
                  </span>
                </div>
              </div>
            )}
          </div>
        );
      })}
      {typingLabel && <div className="mt-3"><TypingIndicator label={typingLabel} /></div>}
    </div>
  );
}

export function Composer({
  value, onChange, onSend, disabled, busy, placeholder, maxLength = 4000, sendLabel = "Send", leading, pending, onPickFiles, onRemoveFile,
}: {
  value: string; onChange: (v: string) => void; onSend: () => void; disabled?: boolean; busy?: boolean; placeholder?: string; maxLength?: number; sendLabel?: string; leading?: ReactNode;
  /** Files being attached; passing onPickFiles shows the paperclip. */
  pending?: PendingFile[]; onPickFiles?: (files: File[]) => void; onRemoveFile?: (key: string) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [value]);
  const settling = pending?.some((f) => f.state === "uploading" || f.state === "checking") ?? false;
  const ready = pending?.filter((f) => f.state === "ready").length ?? 0;
  const canSend = !disabled && !busy && !settling && (value.trim().length > 0 || ready > 0);
  return (
    <div className="border-t border-border bg-background px-4 py-3 sm:px-6">
      {pending && pending.length > 0 && (
        <ul className="mb-2 flex flex-wrap gap-2" aria-label="Attachments">
          {pending.map((f) => (
            <li key={f.key} className={cx("flex max-w-56 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs", f.state === "failed" ? "border-red-500/50 text-red-700" : "border-border")}>
              {f.state === "failed" ? <AlertCircle className="size-3.5 shrink-0" /> : f.state === "ready" ? <Check className="size-3.5 shrink-0 text-emerald-600" /> : <Loader2 className="size-3.5 shrink-0 animate-spin" />}
              <span className="min-w-0">
                <span className="block truncate">{f.filename}</span>
                <span className="block text-[11px] opacity-60">{f.state === "failed" ? f.error : f.state === "uploading" ? "Uploading…" : f.state === "checking" ? "Checking…" : formatSize(f.sizeBytes)}</span>
              </span>
              <button type="button" aria-label={`Remove ${f.filename}`} onClick={() => onRemoveFile?.(f.key)} className="shrink-0 rounded p-0.5 hover:bg-foreground/10"><X className="size-3" /></button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-end gap-2 rounded-2xl border border-border bg-background p-2 shadow-xs focus-within:ring-2 focus-within:ring-foreground/15">
        {onPickFiles && (
          <>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              accept={ACCEPT}
              aria-label="Attach files"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = "";
                if (files.length) onPickFiles(files);
              }}
            />
            <Button type="button" variant="ghost" size="icon" aria-label="Attach a file" disabled={disabled} onClick={() => picker.current?.click()} className="size-9 shrink-0 rounded-xl">
              <Paperclip className="size-4" />
            </Button>
          </>
        )}
        {leading}
        <Textarea
          ref={ref}
          aria-label="Message"
          value={value}
          rows={1}
          maxLength={maxLength}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (canSend) onSend();
            }
          }}
          className="max-h-40 min-h-9 flex-1 resize-none border-0 bg-transparent px-2 py-1.5 text-sm shadow-none focus-visible:ring-0"
        />
        <Button type="button" size="icon" aria-label={sendLabel} disabled={!canSend} onClick={onSend} className="size-9 shrink-0 rounded-xl">
          <SendHorizontal className="size-4" />
        </Button>
      </div>
      <p className="mt-1.5 flex justify-between px-1 text-[11px] text-foreground/40">
        <span>Enter to send · Shift+Enter for a new line{onPickFiles ? " · png, jpg, gif, webp up to 5 MB; pdf 10 MB; txt, csv" : ""}</span>
        {value.length > maxLength * 0.9 && <span>{value.length}/{maxLength}</span>}
      </p>
    </div>
  );
}

/** Frame: header row, optional banner, scrolling body, footer. Height comes from the caller. */
export function ChatFrame({ header, banner, children, footer, className }: { header: ReactNode; banner?: ReactNode; children: ReactNode; footer: ReactNode; className?: string }) {
  return (
    <section className={cx("flex min-h-0 flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-xs", className)}>
      <header className="flex items-center justify-between gap-4 border-b border-border px-4 py-3.5 sm:px-6">{header}</header>
      {banner}
      {children}
      {footer}
    </section>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn"; children: ReactNode }) {
  return (
    <div role="status" className={cx("px-4 py-2 text-xs sm:px-6", tone === "warn" ? "bg-amber-500/10 text-amber-800" : "bg-foreground/[0.04] text-foreground/70")}>
      {children}
    </div>
  );
}

export function StatusBadge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "success" | "warning" | "info" }) {
  return <Badge variant={tone}>{children}</Badge>;
}
