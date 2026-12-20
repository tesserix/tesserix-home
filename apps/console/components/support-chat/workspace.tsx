"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bell, BellOff, Inbox, UserCheck } from "lucide-react";
import { Avatar, AvatarFallback, Badge, Button } from "@tesserix/web";

import { accept, acceptNextInQueue, endChat, fileLink, fileStatus, finishUpload, openThread, prepareUpload, release, reply, typing as sendTyping } from "@/app/(console)/mark8ly/support-chat/actions";
import { ChatFrame, Composer, MessageList, Notice, PresenceDot, StatusBadge, initials, type ChatBubble } from "@/components/chat/chat-kit";
import { toChatFiles, useAttachments, useScanPolling } from "@/components/chat/chat-files";
import type { Attachment, Batch, Chat, ChatEnvironment, Message } from "@/lib/support-chat";
import {
  CLOSE_LABEL, STATUS_LABEL, applyBatch, bucketOf, customerOnline, inBucket, initialState, waitLabel, type Alert, type Bucket, type WorkspaceState,
} from "@/lib/support-chat-state";

const TABS: { id: Bucket; label: string }[] = [
  { id: "waiting", label: "Waiting" },
  { id: "mine", label: "Mine" },
  { id: "others", label: "Others" },
  { id: "closed", label: "Closed" },
];

function beep() {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.value = 0.05;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.15);
  } catch {
    /* audio is optional */
  }
}

export function SupportChatWorkspace({ environment, initialChats, cursor, myId, canRespond }: {
  environment: ChatEnvironment; initialChats: Chat[]; cursor: number; myId: string; canRespond: boolean;
}) {
  const [state, setState] = useState<WorkspaceState>(() => initialState(initialChats));
  const [tab, setTab] = useState<Bucket>("waiting");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [notify, setNotify] = useState(() => (typeof Notification !== "undefined" ? Notification.permission : "denied"));
  const selectedRef = useRef<string | null>(null);
  const lastTyping = useRef(0);
  useEffect(() => {
    selectedRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(t);
  }, []);

  const selected = selectedId ? state.chats[selectedId] ?? null : null;
  const waiting = useMemo(() => inBucket(state.chats, "waiting", myId), [state.chats, myId]);
  const unreadTotal = Object.values(state.unread).reduce((a, b) => a + b, 0);

  useEffect(() => {
    document.title = waiting.length + unreadTotal > 0 ? `(${waiting.length + unreadTotal}) Support chat` : "Support chat";
  }, [waiting.length, unreadTotal]);

  const load = useCallback(async (id: string) => {
    const r = await openThread(environment, id);
    if (r.ok && selectedRef.current === id) {
      setState((s) => ({ ...s, chats: { ...s.chats, [id]: { ...s.chats[id], ...r.value.chat } } }));
      setMessages(r.value.messages);
    }
  }, [environment]);

  const alertAgent = useCallback((alerts: Alert[]) => {
    if (!alerts.length) return;
    beep();
    if (typeof Notification === "undefined" || Notification.permission !== "granted" || document.hasFocus()) return;
    const a = alerts[alerts.length - 1];
    new Notification(a.kind === "new-chat" ? `New chat: ${a.chat.store_name || a.chat.tenant_name}` : `${a.chat.store_name || a.chat.tenant_name} replied`, {
      body: a.kind === "message" ? a.message.body.slice(0, 120) : `${a.chat.requester_name} is waiting`, tag: a.chat.id,
    });
  }, []);

  useEffect(() => {
    let source: EventSource | null = null;
    let cancelled = false;
    let failures = 0;
    let after = cursor;
    const connect = () => {
      if (cancelled) return;
      source = new EventSource(`/api/support-chat/events?environment=${environment}&after=${after}`);
      source.addEventListener("batch", (e) => {
        failures = 0;
        setConnected(true);
        const batch = JSON.parse((e as MessageEvent).data) as Batch;
        after = batch.cursor;
        if (!batch.events.length) return;
        const sel = selectedRef.current;
        for (const ev of batch.events) {
          const m = ev.payload.message as Message | undefined;
          if (ev.type === "message.created" && m && ev.chat_id === sel) setMessages((prev) => (prev.some((x) => x.id === m.id) ? prev : [...prev, m]));
          if (ev.type === "chat.closed" && ev.chat_id === sel) void load(ev.chat_id);
        }
        setState((prev) => {
          const r = applyBatch(prev, batch.events, sel, myId, Date.now());
          queueMicrotask(() => alertAgent(r.alerts));
          return r.state;
        });
      });
      source.onerror = () => {
        if (source?.readyState === EventSource.CLOSED) {
          source.close();
          failures += 1;
          if (failures > 1) setConnected(false);
          setTimeout(connect, Math.min(15_000, 500 * 2 ** failures));
        }
      };
    };
    connect();
    return () => {
      cancelled = true;
      source?.close();
    };
  }, [environment, cursor, myId, load, alertAgent]);

  const select = (id: string) => {
    setSelectedId(id);
    setMessages([]);
    setError("");
    setDraft("");
    setState((s) => ({ ...s, unread: { ...s.unread, [id]: 0 } }));
    selectedRef.current = id;
    void load(id);
  };

  const run = async (fn: () => Promise<{ ok: boolean; message?: string }>, after?: () => void) => {
    setError("");
    setBusy(true);
    const r = await fn();
    setBusy(false);
    if (!r.ok) setError(r.message ?? "That did not work.");
    else after?.();
  };

  const onAccept = (id: string) => run(() => accept(environment, id), () => { select(id); setTab("mine"); });
  const onAcceptNext = () => run(async () => {
    const r = await acceptNextInQueue(environment);
    if (r.ok) { select(r.value.id); setTab("mine"); }
    return r;
  });

  const mine = selected ? bucketOf(selected, myId) === "mine" : false;
  const files = useAttachments(
    {
      request: async (name, contentType, size) => {
        const r = await prepareUpload(environment, selectedRef.current ?? "", name, contentType, size);
        return r.ok ? { ok: true, ...r.value } : { ok: false, message: r.message };
      },
      complete: async (attachmentId) => {
        const r = await finishUpload(environment, selectedRef.current ?? "", attachmentId);
        return r.ok ? { ok: true } : { ok: false, message: r.message };
      },
    },
    mine,
  );
  useScanPolling(
    messages.flatMap((m) => (m.attachments ?? []).filter((a) => a.status === "scanning" || a.status === "pending").map((a) => a.id)),
    async (attachmentId) => {
      const r = selectedId ? await fileStatus(environment, selectedId, attachmentId) : null;
      return r?.ok ? (r.value as Attachment["status"]) : null;
    },
    (attachmentId, status) => setMessages((all) => all.map((m) => ({ ...m, attachments: m.attachments?.map((a) => (a.id === attachmentId ? { ...a, status } : a)) }))),
  );
  const openFile = async (attachmentId: string) => {
    if (!selectedId) return;
    const r = await fileLink(environment, selectedId, attachmentId);
    if (r.ok) window.open(r.value, "_blank", "noopener,noreferrer");
    else setError(r.message);
  };

  const send = async () => {
    const body = draft.trim();
    if (!selected || (!body && files.readyCount === 0)) return;
    const clientId = crypto.randomUUID();
    const attachmentIds = files.take();
    setDraft("");
    setBusy(true);
    const r = await reply(environment, selected.id, body, clientId, attachmentIds);
    setBusy(false);
    if (!r.ok) { setError(r.message); setDraft(body); return; }
    setMessages((prev) => (prev.some((x) => x.id === r.value.id) ? prev : [...prev, r.value]));
  };
  const onDraft = (v: string) => {
    setDraft(v);
    if (selected && mine && v && Date.now() - lastTyping.current > 3_000) {
      lastTyping.current = Date.now();
      void sendTyping(environment, selected.id);
    }
  };

  const bubbles: ChatBubble[] = messages.map((m) => ({
    key: m.client_id ?? String(m.id),
    kind: m.author_type === "agent" ? "own" : m.author_type === "system" ? "system" : "other",
    author: m.author_name,
    body: m.body,
    at: m.created_at,
    files: toChatFiles(m.attachments),
  }));
  const rows = inBucket(state.chats, tab, myId);
  const counts = Object.fromEntries(TABS.map((t) => [t.id, inBucket(state.chats, t.id, myId).length])) as Record<Bucket, number>;
  const customerTyping = selected && (state.typing[selected.id] ?? 0) > now;
  const minsLeft = selected?.reply_deadline ? Math.max(0, Math.ceil((Date.parse(selected.reply_deadline) - now) / 60_000)) : null;

  return (
    <div className="grid h-[calc(100vh-14rem)] min-h-[32rem] gap-4 lg:grid-cols-[22rem_1fr]">
      <aside className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-xs" aria-label="Chat queue">
        <div className="flex items-center justify-between gap-2 border-b border-border p-3">
          <Button type="button" size="sm" disabled={!canRespond || busy || waiting.length === 0} onClick={onAcceptNext}>
            <UserCheck className="mr-1.5 size-4" />
            Accept next{waiting.length ? ` (${waiting.length})` : ""}
          </Button>
          {notify === "default" ? (
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Enable desktop notifications" onClick={() => void Notification.requestPermission().then(setNotify)}><Bell className="size-4" /></Button>
          ) : notify === "denied" ? (
            <BellOff className="size-4 text-foreground/30" aria-label="Notifications are blocked in this browser" />
          ) : (
            <Bell className="size-4 text-foreground/60" aria-label="Desktop notifications on" />
          )}
        </div>
        <div role="tablist" aria-label="Chat lists" className="flex gap-1 border-b border-border p-2">
          {TABS.map((t) => (
            <button key={t.id} role="tab" type="button" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
              className={`flex-1 rounded-lg px-2 py-1.5 text-xs font-medium ${tab === t.id ? "bg-foreground text-background" : "text-foreground/60 hover:bg-foreground/5"}`}>
              {t.label}{counts[t.id] ? ` ${counts[t.id]}` : ""}
            </button>
          ))}
        </div>
        <ul className="min-h-0 flex-1 divide-y divide-border overflow-y-auto">
          {rows.length === 0 && (
            <li className="flex flex-col items-center gap-2 px-6 py-12 text-center text-sm text-foreground/50"><Inbox className="size-6" />Nothing here.</li>
          )}
          {rows.map((c) => (
            <li key={c.id}>
              <button type="button" onClick={() => select(c.id)} aria-current={selectedId === c.id}
                className={`flex w-full gap-3 px-3 py-3 text-left hover:bg-foreground/[0.03] ${selectedId === c.id ? "bg-foreground/[0.06]" : ""}`}>
                <Avatar className="size-9 shrink-0"><AvatarFallback className="bg-foreground/10 text-xs">{initials(c.store_name || c.tenant_name)}</AvatarFallback></Avatar>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium text-foreground">{c.store_name || c.tenant_name}</span>
                    <span className="shrink-0 text-[11px] text-foreground/40">{c.status === "queued" ? waitLabel(c.queued_at, now) : waitLabel(c.last_message_at, now)}</span>
                  </span>
                  <span className="block truncate text-xs text-foreground/60">{c.tenant_name} · {c.requester_name}</span>
                  <span className="mt-0.5 flex items-center justify-between gap-2">
                    <span className="truncate text-xs text-foreground/50">{c.last_message ?? ""}</span>
                    {(state.unread[c.id] ?? 0) > 0 && <Badge variant="default">{state.unread[c.id]}</Badge>}
                    {c.status === "queued" && c.queue_position ? <Badge variant="warning">#{c.queue_position}</Badge> : null}
                    {c.status === "closed" && c.close_reason ? <span className="shrink-0 text-[11px] text-foreground/40">{CLOSE_LABEL[c.close_reason]}</span> : null}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      {selected ? (
        <ChatFrame
          className="min-h-0"
          header={
            <>
              <div className="flex min-w-0 items-center gap-3">
                <Avatar className="size-10"><AvatarFallback className="bg-foreground/10 text-sm">{initials(selected.requester_name)}</AvatarFallback></Avatar>
                <div className="min-w-0">
                  <h2 className="truncate text-base font-semibold text-foreground">{selected.store_name || selected.tenant_name}</h2>
                  <p className="truncate text-xs text-foreground/60">
                    {selected.tenant_name} · {selected.requester_name}{selected.requester_email ? ` (${selected.requester_email})` : ""}
                  </p>
                  <div className="mt-0.5 flex items-center gap-2">
                    <PresenceDot state={customerOnline(selected, now) ? "online" : selected.status === "closed" ? "offline" : "away"} label={customerOnline(selected, now) ? "Store user online" : "Store user away"} />
                    <StatusBadge tone={selected.status === "active" ? "success" : selected.status === "queued" ? "warning" : "neutral"}>{STATUS_LABEL[selected.status]}</StatusBadge>
                    {selected.assignee_name && <span className="text-xs text-foreground/50">with {selected.assignee_name}</span>}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 gap-2">
                {selected.status === "queued" && <Button type="button" size="sm" disabled={!canRespond || busy} onClick={() => void onAccept(selected.id)}>Accept chat</Button>}
                {mine && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(() => release(environment, selected.id), () => { setSelectedId(null); })}>Release</Button>}
                {mine && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(() => endChat(environment, selected.id), () => void load(selected.id))}>End chat</Button>}
              </div>
            </>
          }
          banner={
            <>
              {!connected && <Notice tone="warn">Reconnecting to live updates…</Notice>}
              {mine && minsLeft !== null && <Notice>Closes automatically in {minsLeft} min if the store does not reply.</Notice>}
              {selected.status === "closed" && selected.close_reason && <Notice>{CLOSE_LABEL[selected.close_reason]}</Notice>}
            </>
          }
          footer={
            mine ? (
              <>
                {error && <p role="alert" className="px-6 pt-2 text-sm text-red-600">{error}</p>}
                <Composer value={draft} onChange={onDraft} onSend={() => void send()} busy={busy} placeholder={`Reply to ${selected.requester_name}`} pending={files.pending} onPickFiles={files.add} onRemoveFile={files.remove} />
              </>
            ) : (
              <div className="border-t border-border px-6 py-3 text-sm text-foreground/60">
                {error && <span role="alert" className="mr-3 text-red-600">{error}</span>}
                {selected.status === "queued" ? "Accept this chat to reply." : selected.status === "active" ? `This chat is with ${selected.assignee_name ?? "another agent"}.` : "This chat has ended."}
              </div>
            )
          }
        >
          <MessageList messages={bubbles} onOpenFile={(id) => void openFile(id)} typingLabel={customerTyping ? `${selected.requester_name} is typing…` : undefined} />
        </ChatFrame>
      ) : (
        <div className="flex items-center justify-center rounded-2xl border border-dashed border-border text-sm text-foreground/50">
          Select a chat, or accept the next one in the queue.
        </div>
      )}
    </div>
  );
}
