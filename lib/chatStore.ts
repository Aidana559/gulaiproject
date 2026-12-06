"use client";

import { useMemo, useSyncExternalStore } from "react";
import {
  ChatAccessError,
  canUseChat,
  checkChatAccess,
  isParticipant,
  peerIdOf,
  type ChatActor,
  type ChatCheck,
} from "@/lib/chatAccess";
import {
  EMPTY_DB,
  STORAGE_VERSION,
  addText,
  deleteForMe,
  isBookRef,
  lastAt,
  markSeen as markSeenIn,
  migrateLegacy,
  openBook,
  openPair,
  pairId,
  parseDb,
  parseLegacy,
  unreadIn,
  viewFor,
  type ChatDb,
  type Conversation,
} from "@/lib/chatCore";

export { ChatAccessError } from "@/lib/chatAccess";
export { MESSAGE_MAX, isBookRef, otherOf, previewOf, unreadIn } from "@/lib/chatCore";
export type { BookRefMessage, ChatMessage, Conversation, Party, TextMessage } from "@/lib/chatCore";

/**
 * Переписка между пользователями. ИСТОЧНИК ПРАВДЫ — Supabase (через /api/chat/*):
 * диалоги, участники и сообщения хранятся на сервере и доступны с любого устройства.
 * Права проверяет сервер при каждом запросе; проверки в этом файле (guard) — лишь быстрый отказ в интерфейсе.
 *
 * Здесь остался кэш в памяти вкладки: операции применяются к нему сразу (интерфейс не ждёт сеть),
 * затем уходят на сервер по очереди, после чего кэш сверяется с сервером. Каждые несколько секунд
 * (пока вкладка видна) список обновляется, поэтому новые сообщения приходят без перезагрузки.
 *
 * localStorage используется ТОЛЬКО как источник для разового переноса старой переписки
 * (ключи v1 и v2): при входе она отправляется на сервер (importLocalChats) и остаётся в браузере нетронутой.
 */
const KEY = `kitapta:chats:v${STORAGE_VERSION}`;
const LEGACY_KEY = "kitapta:chats:v1";
const importedFlag = (userId: string) => `kitapta:chats:imported:${userId}`;
/** Активная страница чата — чаще, остальной сайт — реже (экономия фоновых запросов). */
const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 15_000;
let pollMs = POLL_IDLE_MS;
/** Вызывается со страницы /messages: true — пользователь смотрит переписку. */
export function setChatPageActive(active: boolean) {
  const next = active ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  if (next === pollMs) return;
  pollMs = next;
  // перезапускаем таймер с новым интервалом
  if (timer) {
    clearInterval(timer);
    timer = setInterval(() => {
      if (document.visibilityState === "visible" && !syncing && pending === 0) void syncNow();
    }, pollMs);
  }
}

export type Me = { id: string; name: string };

// ---------- сессия чата ----------
/**
 * Кто сейчас пользуется чатами, определяется ТОЛЬКО по серверной сессии
 * (/api/auth/me, подписанная cookie) и справочнику /api/chat/directory.
 * Ни одна операция ниже не принимает id или роль пользователя в аргументах.
 */
export type ChatSession = {
  status: "loading" | "anon" | "denied" | "ok";
  me: Me | null;
  /** пользователи с ролью `user` (id → имя); null — справочник не загружен */
  peers: ReadonlyMap<string, string> | null;
};

const LOADING: ChatSession = { status: "loading", me: null, peers: null };
const ANON: ChatSession = { status: "anon", me: null, peers: null };
let session: ChatSession = LOADING;
let actor: ChatActor | null = null;
let sessionSeq = 0;

function setSession(next: ChatSession, nextActor: ChatActor | null) {
  session = next;
  actor = nextActor;
  listeners.forEach((l) => l());
}

// Справочник собеседников почти не меняется: не перезапрашиваем его при каждом фокусе окна
const PEERS_TTL_MS = 5 * 60_000;
let peersFor: string | null = null;
let peersAt = 0;

/**
 * Перечитывает сессию с сервера. Вызывается из AuthProvider при входе, выходе и фокусе окна.
 * `known` — уже полученный AuthProvider ответ /api/auth/me (user или null): тогда второй запрос
 * /api/auth/me не делается. Без аргумента функция сама спрашивает сервер.
 */
export async function refreshChatSession(
  known?: { id?: unknown; name?: unknown; role?: unknown } | null,
): Promise<void> {
  const seq = ++sessionSeq;
  try {
    let u: { id?: unknown; name?: unknown; role?: unknown } | null | undefined;
    if (known !== undefined) {
      u = known;
    } else {
      const res = await fetch("/api/auth/me", { cache: "no-store" });
      const data = res.ok ? await res.json() : null;
      u = data?.user;
    }
    if (seq !== sessionSeq) return;
    if (!u || u.id == null) {
      resetCache(null);
      return setSession(ANON, null);
    }

    const a: ChatActor = { id: String(u.id), name: String(u.name), role: String(u.role) };
    if (!canUseChat(a.role)) {
      resetCache(null);
      return setSession({ status: "denied", me: null, peers: null }, a);
    }
    resetCache(a.id); // другой аккаунт в этом же браузере — чужих чатов в памяти не остаётся

    let peers: ReadonlyMap<string, string> | null = null;
    if (session.peers && peersFor === a.id && Date.now() - peersAt < PEERS_TTL_MS) {
      peers = session.peers; // тот же пользователь, справочник свежий
    } else {
      try {
        const r = await fetch("/api/chat/directory", { cache: "no-store" });
        if (r.ok) {
          const j = await r.json();
          peers = new Map((j.users as { id: string; name: string }[]).map((p) => [String(p.id), p.name]));
          peersFor = a.id;
          peersAt = Date.now();
        }
      } catch {
        /* справочника нет — писать нельзя (fail closed), читать свои чаты можно */
      }
    }
    if (seq !== sessionSeq) return;
    setSession({ status: "ok", me: { id: a.id, name: a.name }, peers }, a);
    void importLocalChats(a, peers).finally(() => void syncNow());
  } catch {
    if (seq === sessionSeq) {
      resetCache(null);
      setSession(ANON, null);
    }
  }
}

/** Сброс при выходе: чаты сразу перестают быть доступными. */
export function clearChatSession() {
  sessionSeq++;
  peersFor = null;
  resetCache(null);
  setSession(ANON, null);
}

export function useChatSession(): ChatSession {
  return useSyncExternalStore(subscribe, () => session, () => LOADING);
}

/** Проверка прав для всех операций: бросает ChatAccessError, если доступ запрещён. */
function guard(check: Omit<ChatCheck, "eligibleIds"> = {}): ChatActor {
  const peers = session.peers ? new Set(session.peers.keys()) : null;
  const d = checkChatAccess(actor, { ...check, eligibleIds: peers });
  if (!d.ok) throw new ChatAccessError(d.reason);
  return actor!;
}

// ---------- кэш в памяти и обмен с сервером ----------
let cache: ChatDb = EMPTY_DB;
let cacheOwner: string | null = null;
const listeners = new Set<() => void>();

const snapshot = (): ChatDb => cache;

function setCache(next: ChatDb) {
  cache = next;
  listeners.forEach((l) => l());
}

function resetCache(owner: string | null) {
  if (cacheOwner === owner) return;
  cacheOwner = owner;
  cache = EMPTY_DB;
  queue = Promise.resolve();
  listeners.forEach((l) => l());
}

let timer: ReturnType<typeof setInterval> | null = null;
const onVisible = () => document.visibilityState === "visible" && void syncNow();

function startPolling() {
  if (timer || typeof window === "undefined") return;
  timer = setInterval(() => {
    if (document.visibilityState === "visible" && !syncing && pending === 0) void syncNow();
  }, pollMs);
  document.addEventListener("visibilitychange", onVisible);
}

function stopPolling() {
  if (timer) clearInterval(timer);
  timer = null;
  if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  if (listeners.size === 1) {
    startPolling();
    void syncNow();
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) stopPolling();
  };
}

async function api<T = unknown>(path: string, init?: { method: string; body?: unknown }): Promise<T> {
  const res = await fetch(path, {
    method: init?.method ?? "GET",
    cache: "no-store",
    headers: init?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (!res.ok) {
    const j = await res.json().catch(() => null);
    throw new Error(j?.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/** Применяет ответ сервера. Пустые локальные диалоги (человек нажал «Написать», но ещё не писал) сохраняются. */
function applyServer(chats: Conversation[]) {
  const known = new Set(chats.map((c) => c.id));
  const keep = cache.chats.filter((c) => c.messages.length === 0 && !known.has(c.id));
  const next = [...chats, ...keep];
  if (JSON.stringify(next) === JSON.stringify(cache.chats)) return; // ничего не изменилось — без лишней перерисовки
  setCache({ ...cache, chats: next });
}

// Операции записи идут на сервер строго по очереди (диалог должен существовать до первого сообщения в нём).
let queue: Promise<unknown> = Promise.resolve();
let pending = 0;

function enqueue(task: () => Promise<unknown>) {
  const owner = cacheOwner;
  pending++;
  queue = queue
    .then(() => (owner === cacheOwner ? task() : undefined))
    .catch((e) => console.error("Чат: сервер не принял операцию, данные будут сверены", e))
    .finally(() => {
      pending--;
      if (pending === 0) void syncNow();
    });
}

let syncing: Promise<void> | null = null;
let again = false;

/** Сверить кэш с сервером. Пока есть неотправленные операции, ответ сервера не применяется (иначе они «мигнут»). */
export function syncNow(): Promise<void> {
  if (session.status !== "ok" || !session.me) return Promise.resolve();
  if (syncing) {
    again = true;
    return syncing;
  }
  const owner = session.me.id;
  syncing = (async () => {
    try {
      do {
        again = false;
        const j = await api<{ chats: Conversation[] }>("/api/chat/conversations");
        if (owner !== cacheOwner) return; // за время запроса сменился пользователь
        if (pending === 0 && Array.isArray(j.chats)) applyServer(j.chats);
      } while (again);
    } catch {
      /* сеть недоступна — остаёмся на прежнем состоянии */
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

// ---------- разовый перенос переписки из localStorage ----------
type ImportChat = {
  id: string;
  hiddenAt: string | null;
  messages: {
    id: string;
    type: "text" | "book_reference";
    text?: string;
    bookId?: string;
    book?: { title: string; author: string; coverUrl?: string | null };
    at: string;
    readByPeer: boolean;
  }[];
};

/**
 * Отправляет на сервер переписку из localStorage этого браузера (v2 и объединённая v1).
 * Отправляются только собственные сообщения пользователя: сообщения собеседника сервер примет от него самого.
 * Данные в браузере не удаляются. Метка «перенесено» ставится, только когда сервер принял всё и ничего не осталось
 * «ожидающим» (старые чаты без id владельца); иначе перенос повторится при следующем входе (он идемпотентный).
 */
async function importLocalChats(a: ChatActor, peers: ReadonlyMap<string, string> | null): Promise<void> {
  try {
    const flag = importedFlag(a.id);
    if (localStorage.getItem(flag)) return;
    const rawV2 = localStorage.getItem(KEY);
    const rawV1 = localStorage.getItem(LEGACY_KEY);
    if (!rawV2 && !rawV1) return void localStorage.setItem(flag, new Date().toISOString());

    const byName = new Map<string, string[]>();
    peers?.forEach((name, id) => {
      const k = name.trim().toLowerCase();
      byName.set(k, [...(byName.get(k) ?? []), id]);
    });
    const resolve = (name: string) => {
      const ids = byName.get(name.trim().toLowerCase());
      return ids?.length === 1 ? ids[0] : undefined;
    };
    const merged = migrateLegacy(parseDb(rawV2), parseLegacy(rawV1), resolve);

    const chats: ImportChat[] = [];
    for (const c of merged.db.chats) {
      if (!isParticipant(c, a.id) || c.participants[0].id === c.participants[1].id) continue;
      const peer = peerIdOf(c, a.id);
      const hidden = c.messages.filter((m) => m.hiddenFor?.includes(a.id)).map((m) => m.at);
      const hiddenAt = hidden.length ? hidden.reduce((x, y) => (Date.parse(y) > Date.parse(x) ? y : x)) : null;
      const own = c.messages
        .filter((m) => m.from === a.id)
        .map((m) =>
          isBookRef(m)
            ? { id: m.id, type: "book_reference" as const, bookId: m.bookId, book: m.book, at: m.at, readByPeer: m.readBy.includes(peer) }
            : { id: m.id, type: "text" as const, text: m.text, at: m.at, readByPeer: m.readBy.includes(peer) },
        );
      if (own.length || hiddenAt) chats.push({ id: c.id, hiddenAt, messages: own });
    }

    if (chats.length) await api("/api/chat/import", { method: "POST", body: { chats } });
    if (merged.pending === 0) localStorage.setItem(flag, new Date().toISOString());
  } catch (e) {
    console.error("Не удалось перенести старую переписку на сервер (данные в браузере не изменены):", e);
  }
}

/** Диалог для показа: свои скрытые сообщения убраны, имена — из серверного справочника, если он есть. */
function visibleChats(db: ChatDb, s: ChatSession): Conversation[] {
  const me = s.me;
  if (s.status !== "ok" || !me) return [];
  return db.chats
    .filter((c) => isParticipant(c, me.id))
    .map((c) => viewFor(c, me.id))
    .filter((c): c is Conversation => c !== null)
    .map((c) => {
      const p = c.participants.map((x) => ({ id: x.id, name: s.peers?.get(x.id) ?? x.name })) as Conversation["participants"];
      return p[0].name === c.participants[0].name && p[1].name === c.participants[1].name ? c : { ...c, participants: p };
    })
    .sort((a, b) => lastAt(b).localeCompare(lastAt(a)));
}

// ---------- хуки для интерфейса (без доступа возвращают пустое значение) ----------
const NONE: ChatDb = EMPTY_DB;
function useAllRaw(): ChatDb {
  return useSyncExternalStore(subscribe, snapshot, () => NONE);
}

/** Чаты текущего пользователя: каждый собеседник один раз, по времени последней активности. admin / moderator получают []. */
export function useMyChats(): Conversation[] {
  const all = useAllRaw();
  const s = useChatSession();
  return useMemo(() => visibleChats(all, s), [all, s]);
}

export function useUnreadTotal(): number {
  const mine = useMyChats();
  const s = useChatSession();
  return useMemo(() => (s.me ? mine.reduce((sum, c) => sum + unreadIn(c, s.me!.id), 0) : 0), [mine, s]);
}

// ---------- операции (каждая проверяет права при каждом вызове; сервер проверяет их ещё раз) ----------

/** Список чатов текущего пользователя. */
export function listChats(): Conversation[] {
  guard();
  return visibleChats(snapshot(), session);
}

/** Один чат; чужой или несуществующий — запрещён. */
export function getChat(id: string): Conversation {
  const c = snapshot().chats.find((x) => x.id === id);
  if (!c) throw new ChatAccessError("not-participant"); // не раскрываем, существует ли чат
  guard({ conversation: c });
  const v = viewFor(c, session.me!.id);
  if (!v) throw new ChatAccessError("not-participant");
  return v;
}

/** Количество непрочитанных сообщений. */
export function getUnreadCount(): number {
  const me = guard() && session.me!;
  return listChats().reduce((sum, c) => sum + unreadIn(c, me.id), 0);
}

/**
 * «Написать владельцу»: находит чат с владельцем книги (один на пару пользователей) или создаёт его
 * и добавляет в переписку карточку книги. Повторное обращение по той же книге карточку не дублирует.
 * Возвращает id чата (он известен сразу: это пара id участников); на сервер диалог уходит в фоне.
 */
export function openChatWithBook(
  book: { id: string; title: string; author: string; coverUrl?: string | null },
  ownerId: string,
): string {
  const me = guard() && session.me!;
  const ownerName = session.peers?.get(ownerId) ?? "";
  const probe = { participants: [{ id: me.id }, { id: ownerId }] as const };
  guard({ conversation: probe, write: true }); // оба участника — user, не self
  const db = snapshot();
  const cardId = crypto.randomUUID();
  const r = openBook(db, {
    me,
    owner: { id: ownerId, name: ownerName },
    book,
    now: new Date().toISOString(),
    newId: () => cardId,
  });
  if (r.db !== db) setCache(r.db);
  if (r.added) {
    enqueue(() =>
      api("/api/chat/conversations", {
        method: "POST",
        body: { peerId: ownerId, book: { id: book.id, title: book.title, author: book.author, coverUrl: book.coverUrl ?? null, cardId } },
      }),
    );
  }
  return r.chatId;
}

/**
 * «Написать» из публичного профиля: находит существующий чат с этим пользователем (один на пару)
 * или готовит новый пустой; дубликатов не создаёт. Возвращает id чата.
 * На сервере диалог появится с первым сообщением. Собеседник обязан быть `user` из серверного справочника.
 */
export function openChatWithUser(peerId: string): string {
  const me = guard() && session.me!;
  const peerName = session.peers?.get(peerId) ?? "";
  const probe = { participants: [{ id: me.id }, { id: peerId }] as const };
  guard({ conversation: probe, write: true }); // оба участника — user, не self
  const db = snapshot();
  const r = openPair(db, { me, peer: { id: peerId, name: peerName }, now: new Date().toISOString() });
  if (r.db !== db) setCache(r.db);
  return r.chatId;
}

/** Добавляет текстовое сообщение. Автор — всегда текущий пользователь. */
export function sendMessage(chatId: string, text: string) {
  guard();
  const db = snapshot();
  const c = db.chats.find((x) => x.id === chatId);
  if (!c) throw new ChatAccessError("not-participant");
  guard({ conversation: c, write: true });
  const id = crypto.randomUUID();
  const next = addText(db, { chatId, meId: session.me!.id, text, now: new Date().toISOString(), id });
  if (next === db) return;
  setCache(next);
  enqueue(() => api("/api/chat/messages", { method: "POST", body: { chat: chatId, id, text } }));
}

/** Отметить сообщения чата прочитанными (только за себя). */
export function markSeen(id: string) {
  const db = snapshot();
  const c = db.chats.find((x) => x.id === id);
  if (!c) return;
  guard({ conversation: c });
  const next = markSeenIn(db, id, session.me!.id);
  if (next === db) return;
  setCache(next);
  enqueue(() => api("/api/chat/messages", { method: "PATCH", body: { chat: id } }));
}

/**
 * Удалить выбранные чаты у себя (одной операцией). Собеседник сохраняет переписку.
 * Новое сообщение от собеседника вернёт чат без удалённой истории. Если хотя бы один чат недоступен — не меняется ничего.
 */
export function deleteConversations(ids: string[]) {
  const db = snapshot();
  guard();
  const targets = new Set<string>();
  for (const id of new Set(ids)) {
    const c = db.chats.find((x) => x.id === id);
    if (!c) throw new ChatAccessError("not-participant"); // не раскрываем, существует ли чат
    guard({ conversation: c }); // только участник с ролью user
    targets.add(id);
  }
  if (targets.size === 0) return;
  setCache(deleteForMe(db, [...targets], session.me!.id));
  enqueue(() => api("/api/chat/conversations", { method: "DELETE", body: { ids: [...targets] } }));
}

export { pairId };

// Редактирования сообщений в приложении нет. Если появятся, они обязаны начинаться
// с guard({ conversation }) и проходить через сервер (/api/chat/messages).
