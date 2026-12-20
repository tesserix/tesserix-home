"use server";

import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";

import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import {
  acceptChat, acceptNext, agentName, attachmentStatus, attachmentUrl, chatErrorMessage, closeChat, completeUpload, requestUpload, fetchThread, isChatId, isEnvironment, releaseChat, sendReply, sendTyping,
  type Chat, type ChatEnvironment, type Message,
} from "@/lib/support-chat";

export type ChatActionResult<T = void> = { ok: true; value: T } | { ok: false; message: string };

const NO_PERMISSION = "You don't have permission to work on support chats.";
const MAX_BODY = 4000;

type Session = NonNullable<Awaited<ReturnType<typeof getCurrentSession>>>;

// Hiding a button is UX, not authorization: every action re-checks the capabilities live.
async function guarded<T>(environment: ChatEnvironment, write: boolean, run: (agentName: string, session: Session) => Promise<T>, failure: string): Promise<ChatActionResult<T>> {
  try {
    if (!isEnvironment(environment)) return { ok: false, message: NO_PERMISSION };
    const session = await getCurrentSession();
    if (!session) return { ok: false, message: NO_PERMISSION };
    await checkOperatorCapabilityLive(session, "support");
    if (environment === "development") await checkOperatorCapabilityLive(session, "platform");
    if (write) await checkOperatorCapabilityLive(session, "respond");
    return { ok: true, value: await run(agentName(session), session) };
  } catch (cause) {
    if (cause instanceof CapabilityError) return { ok: false, message: NO_PERMISSION };
    return { ok: false, message: chatErrorMessage(cause, failure) };
  }
}

const bad = <T>(message: string): ChatActionResult<T> => ({ ok: false, message });
const missing = <T>() => bad<T>("That chat could not be found.");

export async function openThread(environment: ChatEnvironment, id: string): Promise<ChatActionResult<{ chat: Chat; messages: Message[] }>> {
  return isChatId(id) ? guarded(environment, false, () => fetchThread(id), "The chat could not be loaded.") : missing();
}

export async function accept(environment: ChatEnvironment, id: string): Promise<ChatActionResult<void>> {
  return isChatId(id) ? guarded(environment, true, async (n) => void (await acceptChat(id, n)), "The chat could not be accepted.") : missing();
}

export async function acceptNextInQueue(environment: ChatEnvironment): Promise<ChatActionResult<Chat>> {
  return guarded(environment, true, async (n) => (await acceptNext(environment, n)).chat, "The next chat could not be accepted.");
}

export async function release(environment: ChatEnvironment, id: string): Promise<ChatActionResult<void>> {
  return isChatId(id) ? guarded(environment, true, async (n) => void (await releaseChat(id, n)), "The chat could not be released.") : missing();
}

export async function endChat(environment: ChatEnvironment, id: string): Promise<ChatActionResult<void>> {
  return isChatId(id) ? guarded(environment, true, async (n) => void (await closeChat(id, n)), "The chat could not be closed.") : missing();
}

export async function reply(environment: ChatEnvironment, id: string, body: string, clientId: string, attachmentIds: string[] = []): Promise<ChatActionResult<Message>> {
  const text = typeof body === "string" ? body.trim() : "";
  const ids = Array.isArray(attachmentIds) ? attachmentIds.filter((x): x is string => typeof x === "string").slice(0, 5) : [];
  if (!isChatId(id) || (!text && ids.length === 0) || text.length > MAX_BODY) return bad(`Write a message of up to ${MAX_BODY} characters.`);
  return guarded(environment, true, async (n) => (await sendReply(id, n, text, String(clientId).slice(0, 100), ids)).message, "The reply was not sent.");
}

export async function prepareUpload(environment: ChatEnvironment, id: string, filename: string, contentType: string, size: number): Promise<ChatActionResult<{ id: string; url: string; headers: Record<string, string> }>> {
  return isChatId(id)
    ? guarded(environment, true, async (n) => {
        const r = await requestUpload(id, n, String(filename), String(contentType), Number(size));
        return { id: r.attachment.id, url: r.upload_url, headers: r.upload_headers };
      }, "The file could not be uploaded.")
    : missing();
}

export async function finishUpload(environment: ChatEnvironment, id: string, attachmentId: string): Promise<ChatActionResult<void>> {
  return isChatId(id) ? guarded(environment, true, async (n) => void (await completeUpload(id, n, String(attachmentId))), "The file could not be checked.") : missing();
}

export async function fileStatus(environment: ChatEnvironment, id: string, attachmentId: string): Promise<ChatActionResult<string>> {
  return isChatId(id) ? guarded(environment, false, async () => (await attachmentStatus(id, String(attachmentId))).attachment.status, "The file could not be checked.") : missing();
}

export async function fileLink(environment: ChatEnvironment, id: string, attachmentId: string): Promise<ChatActionResult<string>> {
  return isChatId(id) ? guarded(environment, false, async () => (await attachmentUrl(id, String(attachmentId))).url, "The file could not be opened.") : missing();
}

export async function typing(environment: ChatEnvironment, id: string): Promise<void> {
  if (isChatId(id)) await guarded(environment, true, (n) => sendTyping(id, n, true), "").catch(() => undefined);
}
