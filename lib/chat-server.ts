import "server-only";
import { NextResponse } from "next/server";
import { supabase } from "./supabase-server";
import { findUserById } from "./users-store";
import { getActor } from "./server-auth";
import { CHAT_DENY_MESSAGES, checkChatAccess } from "./chatAccess";
import {
  MESSAGE_MAX,
  pairId,
  sortChronologically,
  type BookSnapshot,
  type ChatMessage,
  type Conversation,
  type Party,
} from "./chatCore";

/**
 * Чаты на Supabase (таблицы conversations / conversation_members / messages, см. sql/chats-runtime.sql).
 *
 * Правила доступа проверяются ЗДЕСЬ, на сервере, при каждом запросе:
 *  - пользователь определяется по подписанной cookie сессии (getActor), а не по данным из запроса;
 *  - чатами пользуются только роли `user` (checkChatAccess — те же правила, что и на клиенте);
 *  - читать и менять диалог может только его участник (строка в conversation_members);
 *    чужой и несуществующий диалог неразличимы: в обоих случаях 404;
 *  - писать можно только если собеседник существует, не заблокирован и тоже `user`.
 * Ключ Supabase (SUPABASE_SECRET_KEY) есть только на сервере, а доступ anon/authenticated к таблицам закрыт.
 */

type Row = Record<string, any>;

export class ChatError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "ChatError";
  }
}

const notFound = () => new ChatError(404, "Переписка не найдена");
const fail = (e: { message: string }) => new Error(e.message);

export function chatErrorResponse(e: unknown) {
  if (e instanceof ChatError) return NextResponse.json({ error: e.message }, { status: e.status });
  console.error("Chat error:", e);
  return NextResponse.json({ error: "Не удалось выполнить операцию с сообщениями" }, { status: 500 });
}

export type ChatUser = { id: string; name: string };

/** Вошедший пользователь с ролью `user`. admin и moderator получают 403, гость — 401. */
export async function requireChatActor(): Promise<ChatUser> {
  const actor = await getActor();
  if (!actor) throw new ChatError(401, "Нужна авторизация");
  const d = checkChatAccess({ id: String(actor.id), name: actor.name, role: actor.role });
  if (!d.ok) throw new ChatError(403, d.message);
  return { id: String(actor.id), name: actor.name };
}

// ---------- проверки ----------
const CLIENT_ID = /^[A-Za-z0-9:_.-]{1,80}$/;
const clientId = (v: unknown): string | null => (typeof v === "string" && CLIENT_ID.test(v) ? v : null);

/** Собеседник, с которым можно переписываться: существует, не заблокирован, роль `user`, не сам пользователь. */
async function requirePeer(me: ChatUser, peerId: string) {
  if (!peerId || typeof peerId !== "string") throw new ChatError(400, "Не указан собеседник");
  const d = checkChatAccess(
    { id: me.id, name: me.name, role: "user" },
    { conversation: { participants: [{ id: me.id }, { id: peerId }] }, write: true, eligibleIds: new Set([peerId]) },
  );
  if (!d.ok && d.reason === "self") throw new ChatError(400, d.message);
  const peer = await findUserById(peerId);
  if (!peer || peer.blocked) throw new ChatError(404, "Пользователь не найден");
  if (peer.role !== "user") throw new ChatError(403, CHAT_DENY_MESSAGES["peer-role"]);
  return peer;
}

// ---------- диалог и его участники ----------
type Member = { user_id: string; cleared_at: string | null; last_read_at: string | null };
type Conv = { id: string; key: string; members: Member[] };

const mine = (c: Conv, meId: string) => c.members.find((m) => m.user_id === meId);

/** Ключ диалога должен быть парой разных id, среди которых есть сам пользователь. */
function parseKey(key: unknown, meId: string): [string, string] {
  if (typeof key !== "string") throw notFound();
  const parts = key.split("|");
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] === parts[1] || !parts.includes(meId)) throw notFound();
  if (pairId(parts[0], parts[1]) !== key) throw notFound();
  return [parts[0], parts[1]];
}

/** Диалог по ключу пары. Если пользователь не его участник — 404 (не раскрываем, существует ли диалог). */
async function loadConv(meId: string, key: unknown): Promise<Conv> {
  parseKey(key, meId);
  const { data: c, error } = await supabase.from("conversations").select("id,pair_key").eq("pair_key", key as string).maybeSingle();
  if (error) throw fail(error);
  if (!c) throw notFound();
  const { data: ms, error: e2 } = await supabase
    .from("conversation_members")
    .select("user_id,cleared_at,last_read_at")
    .eq("conversation_id", c.id);
  if (e2) throw fail(e2);
  const members: Member[] = (ms ?? []).map((m: Row) => ({
    user_id: String(m.user_id),
    cleared_at: m.cleared_at ?? null,
    last_read_at: m.last_read_at ?? null,
  }));
  if (!members.some((m) => m.user_id === meId)) throw notFound();
  return { id: String(c.id), key: key as string, members };
}

/** Находит или создаёт диалог пары (один на двух пользователей) вместе с обоими участниками. Повторный вызов безопасен. */
async function ensureConv(meId: string, peerId: string): Promise<Conv> {
  const key = pairId(meId, peerId);
  const { data: c, error } = await supabase
    .from("conversations")
    .upsert({ pair_key: key }, { onConflict: "pair_key" })
    .select("id")
    .single();
  if (error) throw fail(error);
  const { error: e2 } = await supabase
    .from("conversation_members")
    .upsert(
      [
        { conversation_id: c.id, user_id: meId },
        { conversation_id: c.id, user_id: peerId },
      ],
      { onConflict: "conversation_id,user_id", ignoreDuplicates: true },
    );
  if (e2) throw fail(e2);
  return loadConv(meId, key);
}

// ---------- сообщения ----------
function toMessage(r: Row, key: string): ChatMessage {
  const [a, b] = key.split("|");
  const from = String(r.sender_id);
  const recipient = from === a ? b : a;
  const base = {
    id: String(r.legacy_id ?? r.id),
    chatId: key,
    from,
    at: new Date(r.created_at).toISOString(),
    readBy: r.read_at ? [from, recipient] : [from],
  };
  if (r.type === "book_reference") {
    const snap = (r.book_snapshot ?? {}) as Partial<BookSnapshot>;
    return {
      ...base,
      type: "book_reference",
      bookId: String(r.book_id ?? ""),
      book: { title: snap.title ?? "", author: snap.author ?? "", coverUrl: snap.coverUrl ?? null },
    };
  }
  return { ...base, type: "text", text: String(r.body ?? "") };
}

/** Видимые участнику сообщения (после его «удалить у меня»), по возрастанию времени. */
async function fetchMessages(conv: Conv, meId: string, limit = 300): Promise<ChatMessage[]> {
  const cleared = mine(conv, meId)?.cleared_at;
  let q = supabase.from("messages").select("*").eq("conversation_id", conv.id);
  if (cleared) q = q.gt("created_at", cleared);
  const { data, error } = await q
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(Math.max(1, Math.min(limit, 1000)));
  if (error) throw fail(error);
  return sortChronologically((data ?? []).reverse().map((r: Row) => toMessage(r, conv.key)));
}

/** Вставка сообщения. Повтор с тем же клиентским id (повторная отправка, импорт) дубль не создаёт. */
async function insertMessage(conv: Conv, row: Row): Promise<ChatMessage> {
  const { data, error } = await supabase.from("messages").insert({ conversation_id: conv.id, ...row }).select("*").single();
  if (error) {
    if (error.code === "23505" && row.legacy_id) {
      const { data: ex, error: e2 } = await supabase
        .from("messages").select("*").eq("conversation_id", conv.id).eq("legacy_id", row.legacy_id).single();
      if (e2) throw fail(e2);
      return toMessage(ex, conv.key);
    }
    if (error.code === "42501") throw new ChatError(403, CHAT_DENY_MESSAGES["not-participant"]);
    throw fail(error);
  }
  await supabase.from("conversations").update({ last_message_at: data.created_at, updated_at: data.created_at }).eq("id", conv.id);
  return toMessage(data, conv.key);
}

// ---------- операции ----------

/** Список диалогов пользователя с историей (скрытые им сообщения не отдаются; пустые диалоги не показываются). */
export async function listConversations(me: ChatUser): Promise<Conversation[]> {
  const { data: own, error } = await supabase.from("conversation_members").select("conversation_id").eq("user_id", me.id);
  if (error) throw fail(error);
  const ids = (own ?? []).map((r: Row) => String(r.conversation_id));
  if (!ids.length) return [];

  const [{ data: convs, error: e1 }, { data: ms, error: e2 }] = await Promise.all([
    supabase.from("conversations").select("id,pair_key,created_at").in("id", ids),
    supabase.from("conversation_members").select("conversation_id,user_id,cleared_at,last_read_at").in("conversation_id", ids),
  ]);
  if (e1) throw fail(e1);
  if (e2) throw fail(e2);

  const userIds = [...new Set((ms ?? []).map((m: Row) => String(m.user_id)))];
  const { data: users, error: e3 } = await supabase.from("users").select("id,name").in("id", userIds);
  if (e3) throw fail(e3);
  const names = new Map<string, string>((users ?? []).map((u: Row): [string, string] => [String(u.id), String(u.name)]));

  const out: (Conversation | null)[] = await Promise.all(
    (convs ?? []).map(async (c: Row): Promise<Conversation | null> => {
      const key = String(c.pair_key ?? "");
      const members: Member[] = (ms ?? [])
        .filter((m: Row) => String(m.conversation_id) === String(c.id))
        .map((m: Row) => ({ user_id: String(m.user_id), cleared_at: m.cleared_at ?? null, last_read_at: m.last_read_at ?? null }));
      // защита от испорченных данных: ключ должен совпадать с составом участников
      const parts = key.split("|");
      if (parts.length !== 2 || pairId(parts[0], parts[1]) !== key || !parts.includes(me.id)) return null;
      if (!members.some((m) => m.user_id === me.id)) return null;
      const messages = await fetchMessages({ id: String(c.id), key, members }, me.id);
      if (!messages.length) return null;
      const participants = parts.map((id): Party => ({ id, name: names.get(id) ?? "Пользователь" })) as [Party, Party];
      return { id: key, participants, messages, createdAt: new Date(c.created_at).toISOString() };
    }),
  );
  return out
    .filter((c): c is Conversation => c !== null)
    .sort((a: Conversation, b: Conversation) => b.messages[b.messages.length - 1].at.localeCompare(a.messages[a.messages.length - 1].at));
}

/** Сообщения одного диалога (только для его участника). */
export async function getMessages(me: ChatUser, key: unknown, limit?: number): Promise<ChatMessage[]> {
  const conv = await loadConv(me.id, key);
  return fetchMessages(conv, me.id, limit);
}

type BookInput = { id: string; title: string; author: string; coverUrl?: string | null; cardId?: string };

function cleanBook(b: unknown): BookInput {
  const o = (b ?? {}) as Row;
  const id = String(o.id ?? "").trim();
  const title = String(o.title ?? "").trim().slice(0, 300);
  if (!id || id.length > 40 || !title) throw new ChatError(400, "Некорректные данные книги");
  const cover = typeof o.coverUrl === "string" && /^(https?:\/\/|\/)/.test(o.coverUrl) ? o.coverUrl.slice(0, 600) : null;
  return { id, title, author: String(o.author ?? "").trim().slice(0, 300), coverUrl: cover, cardId: clientId(o.cardId) ?? undefined };
}

/**
 * «Написать владельцу» / «Написать» из профиля: находит диалог пары или создаёт его.
 * С книгой — добавляет карточку книги, если такой же карточки в диалоге у пользователя ещё нет.
 */
export async function openConversation(me: ChatUser, peerId: string, book?: unknown): Promise<{ chatId: string; added: boolean }> {
  await requirePeer(me, peerId);
  const conv = await ensureConv(me.id, peerId);
  if (!book) return { chatId: conv.key, added: false };

  const b = cleanBook(book);
  const cleared = mine(conv, me.id)?.cleared_at;
  let q = supabase.from("messages").select("book_snapshot").eq("conversation_id", conv.id).eq("type", "book_reference").eq("book_id", b.id);
  if (cleared) q = q.gt("created_at", cleared);
  const { data, error } = await q;
  if (error) throw fail(error);
  const same = (data ?? []).some((r: Row) => String(r.book_snapshot?.title ?? "").trim().toLowerCase() === b.title.toLowerCase());
  if (same) return { chatId: conv.key, added: false };

  await insertMessage(conv, {
    sender_id: me.id,
    type: "book_reference",
    book_id: b.id,
    book_snapshot: { title: b.title, author: b.author, coverUrl: b.coverUrl ?? null },
    legacy_id: b.cardId ?? null,
  });
  return { chatId: conv.key, added: true };
}

/** Отправка текстового сообщения. Диалог пары создаётся при первом сообщении. Автор — всегда текущий пользователь. */
export async function sendMessage(me: ChatUser, key: unknown, text: unknown, id?: unknown): Promise<ChatMessage> {
  const [x, y] = parseKey(key, me.id);
  const peerId = x === me.id ? y : x;
  await requirePeer(me, peerId);
  const body = String(text ?? "").trim().slice(0, MESSAGE_MAX);
  if (!body) throw new ChatError(400, "Сообщение пустое");

  let conv: Conv;
  try {
    conv = await loadConv(me.id, key);
  } catch (e) {
    if (!(e instanceof ChatError) || e.status !== 404) throw e;
    conv = await ensureConv(me.id, peerId); // первое сообщение пары
  }
  return insertMessage(conv, { sender_id: me.id, type: "text", body, legacy_id: clientId(id) });
}

/** Отметить прочитанными сообщения собеседника (только за себя). */
export async function markRead(me: ChatUser, key: unknown): Promise<number> {
  const conv = await loadConv(me.id, key);
  const now = new Date().toISOString();
  let q = supabase
    .from("messages").update({ read_at: now })
    .eq("conversation_id", conv.id).neq("sender_id", me.id).is("read_at", null);
  const cleared = mine(conv, me.id)?.cleared_at;
  if (cleared) q = q.gt("created_at", cleared);
  const { data, error } = await q.select("id");
  if (error) throw fail(error);
  const { error: e2 } = await supabase
    .from("conversation_members").update({ last_read_at: now }).eq("conversation_id", conv.id).eq("user_id", me.id);
  if (e2) throw fail(e2);
  return data?.length ?? 0;
}

/**
 * «Удалить у меня»: скрывает у пользователя всю текущую историю диалогов. Сообщения НЕ удаляются:
 * у собеседника переписка остаётся, новое сообщение вернёт диалог без скрытой истории.
 * Если хотя бы один диалог недоступен, не меняется ничего.
 */
export async function hideConversations(me: ChatUser, keys: unknown): Promise<number> {
  if (!Array.isArray(keys) || keys.length > 200) throw new ChatError(400, "Некорректный запрос");
  const convs: Conv[] = [];
  for (const k of new Set(keys)) convs.push(await loadConv(me.id, k)); // сначала проверяем доступ ко всем
  let n = 0;
  for (const conv of convs) {
    const { data, error } = await supabase
      .from("messages").select("created_at").eq("conversation_id", conv.id)
      .order("created_at", { ascending: false }).limit(1);
    if (error) throw fail(error);
    const last = data?.[0]?.created_at;
    if (!last) continue;
    // граница = время последнего сообщения (часы БД, без расхождений с часами приложения)
    const { error: e2 } = await supabase
      .from("conversation_members").update({ cleared_at: last }).eq("conversation_id", conv.id).eq("user_id", me.id);
    if (e2) throw fail(e2);
    n++;
  }
  return n;
}

// ---------- разовый перенос переписки из localStorage браузера ----------
const IMPORT_MAX_CHATS = 200;
const IMPORT_MAX_MESSAGES = 2000;

/**
 * Принимает переписку, которая раньше хранилась в localStorage браузера пользователя.
 * Безопасность: принимаются только диалоги, где пользователь — участник, и только ЕГО собственные сообщения
 * (чужие от его имени подделать нельзя; сообщения собеседника придут, когда он сам войдёт с этого браузера).
 * Повторный вызов безопасен: сообщения с тем же id не дублируются.
 */
export async function importLocalChats(me: ChatUser, chats: unknown): Promise<{ imported: number; skippedChats: number }> {
  if (!Array.isArray(chats) || chats.length > IMPORT_MAX_CHATS) throw new ChatError(400, "Некорректный запрос");
  const nowMs = Date.now();
  const clamp = (v: unknown): string | null => {
    const t = typeof v === "string" ? Date.parse(v) : NaN;
    return Number.isNaN(t) ? null : new Date(Math.min(t, nowMs)).toISOString();
  };
  let imported = 0;
  let skippedChats = 0;

  for (const raw of chats) {
    const c = (raw ?? {}) as Row;
    let peerId: string;
    try {
      const [x, y] = parseKey(c.id, me.id);
      peerId = x === me.id ? y : x;
      await requirePeer(me, peerId);
    } catch {
      skippedChats++;
      continue;
    }
    const list: Row[] = Array.isArray(c.messages) ? c.messages.slice(0, IMPORT_MAX_MESSAGES) : [];
    const hiddenAt = clamp(c.hiddenAt);
    const rows: Row[] = [];
    for (const m of list) {
      const id = clientId(m?.id);
      const at = clamp(m?.at);
      if (!id || !at) continue;
      const base = { sender_id: me.id, legacy_id: id, created_at: at, read_at: m.readByPeer ? new Date(nowMs).toISOString() : null };
      if (m.type === "book_reference") {
        let b: BookInput;
        try { b = cleanBook({ id: m.bookId, ...(m.book ?? {}) }); } catch { continue; }
        rows.push({ ...base, type: "book_reference", book_id: b.id, book_snapshot: { title: b.title, author: b.author, coverUrl: b.coverUrl ?? null } });
      } else {
        const body = String(m.text ?? "").trim().slice(0, MESSAGE_MAX);
        if (body) rows.push({ ...base, type: "text", body });
      }
    }
    if (!rows.length && !hiddenAt) continue;

    const conv = await ensureConv(me.id, peerId);
    if (rows.length) {
      const { data, error } = await supabase
        .from("messages")
        .upsert(rows.map((r) => ({ conversation_id: conv.id, ...r })), { onConflict: "conversation_id,legacy_id", ignoreDuplicates: true })
        .select("id");
      if (error) throw fail(error);
      imported += data?.length ?? 0;
      const last = rows.reduce((mx, r) => (r.created_at > mx ? r.created_at : mx), rows[0].created_at);
      await supabase.from("conversations").update({ last_message_at: last }).eq("id", conv.id);
    }
    if (hiddenAt) {
      const cur = mine(conv, me.id)?.cleared_at;
      if (!cur || Date.parse(cur) < Date.parse(hiddenAt)) {
        const { error } = await supabase
          .from("conversation_members").update({ cleared_at: hiddenAt }).eq("conversation_id", conv.id).eq("user_id", me.id);
        if (error) throw fail(error);
      }
    }
  }
  return { imported, skippedChats };
}

export async function readTyping(me: ChatUser, key: unknown): Promise<boolean> {
  const conv = await loadConv(me.id, key);
  const { data, error } = await supabase.from("conversation_members")
    .select("user_id").eq("conversation_id", conv.id).neq("user_id", me.id)
    .gt("typing_until", new Date().toISOString()).limit(1);
  if (error) throw fail(error);
  return Boolean(data?.length);
}

export async function writeTyping(me: ChatUser, key: unknown, typing: boolean): Promise<void> {
  const conv = await loadConv(me.id, key);
  if (typing) {
    const peer = conv.members.find((m) => m.user_id !== me.id);
    if (!peer) throw notFound();
    await requirePeer(me, peer.user_id);
  }
  const { error } = await supabase.from("conversation_members")
    .update({ typing_until: typing ? new Date(Date.now() + 3000).toISOString() : null })
    .eq("conversation_id", conv.id).eq("user_id", me.id);
  if (error) throw fail(error);
}
