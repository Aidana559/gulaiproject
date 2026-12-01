import { randomUUID } from "node:crypto";
import { supabase } from "@/lib/supabase-server";
import { getAllBooks, getBook, patchBook, type ServerBook } from "@/lib/books-store";
import { notify, resolveUserId } from "@/lib/notifications";
import { findUserById } from "@/lib/auth";
import {
  APP_TZ,
  actionHeadline,
  actorLabel,
  bookState,
  fmtDate,
  stateLabel,
  type ActorRole,
  type ModerationAction,
  type ModerationEntry,
} from "@/lib/moderation-shared";


export type Actor = { id: string; name: string; role: ActorRole };

export const SYSTEM_ACTOR: Actor = { id: "system", name: "Система", role: "system" };

export async function readLog(): Promise<ModerationEntry[]> {
  const result: ModerationEntry[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabase.from("moderation_logs").select("*").order("id").range(offset, offset + 499);
    if (error) throw error;
    for (const r of data ?? []) result.push({ id: r.id, bookId: r.book_id, bookTitle: r.book_title, authorId: r.author_id ?? undefined, authorName: r.author_name, action: r.action, actorId: r.actor_id, actorName: r.actor_name, actorRole: r.actor_role, reason: r.reason ?? undefined, until: r.action === "hidden" ? r.until : undefined, stateAfter: r.state_after, createdAt: new Date(r.created_at).toISOString() });
    if ((data?.length ?? 0) < 500) return result;
  }
}


export async function historyFor(bookId: string | number): Promise<ModerationEntry[]> {
  const all = await readLog();
  return all
    .filter((e) => e.bookId === String(bookId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function notificationText(e: ModerationEntry): string {
  const parts = [`${actionHeadline(e)}: «${e.bookTitle}».`, `Выполнил: ${actorLabel(e)}.`];
  if (e.reason) parts.push(`Причина: ${e.reason}.`);
  if (e.action === "hidden" && e.until) parts.push(`Скрыта до ${fmtDate(e.until, APP_TZ)}.`);
  return parts.join(" ");
}


async function record(
  book: ServerBook,
  action: ModerationAction,
  actor: Actor,
  extra: { reason?: string; until?: string | null; stateAfter: ModerationEntry["stateAfter"] },
): Promise<ModerationEntry> {
  const authorId = await resolveUserId({ ownerId: book.ownerId, ownerName: book.owner });
  const entry: ModerationEntry = {
    id: randomUUID(),
    bookId: String(book.id),
    bookTitle: book.title,
    authorId,
    authorName: book.owner,
    action,
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    reason: extra.reason || undefined,
    until: action === "hidden" ? (extra.until ?? null) : undefined,
    stateAfter: extra.stateAfter,
    createdAt: new Date().toISOString(),
  };

  const { error } = await supabase.from("moderation_logs").insert({ id: entry.id, book_id: entry.bookId, book_title: entry.bookTitle, author_id: entry.authorId ?? null, author_name: entry.authorName, action: entry.action, actor_id: entry.actorId, actor_name: entry.actorName, actor_role: entry.actorRole, reason: entry.reason ?? null, until: entry.until ?? null, state_after: entry.stateAfter, created_at: entry.createdAt, legacy_data: entry });
  if (error) throw error;

  const selfAction = actor.role === "user" || (authorId != null && authorId === actor.id);
  if (!selfAction) {
    await notify(authorId, {
      type: "moderation",
      text: notificationText(entry),
      href: `/book/${entry.bookId}/info`,
      key: `mod:${entry.id}`,
      moderation: entry,
    });
  }
  return entry;
}

const cleanReason = (r?: string | null) => (r ?? "").trim().slice(0, 500) || undefined;


export async function hideBook(
  book: ServerBook,
  actor: Actor,
  opts: { reason?: string; until?: string | null },
): Promise<ServerBook | undefined> {
  const reason = cleanReason(opts.reason);
  const until = opts.until ?? null;
  const now = new Date().toISOString();

  if (book.hidden && (book.hiddenUntil ?? null) === until && (book.hiddenReason ?? undefined) === reason) {
    return book; 
  }

  const updated = await patchBook(String(book.id), {
    hidden: true,
    hiddenUntil: until,
    hiddenReason: reason,
    hiddenAt: now,
    hiddenBy: { id: actor.id, name: actor.name, role: actor.role },
    moderationNote: reason,
  });
  await record(book, "hidden", actor, { reason, until, stateAfter: "hidden" });
  return updated;
}


export async function unhideBook(
  book: ServerBook,
  actor: Actor,
  opts: { reason?: string } = {},
): Promise<ServerBook | undefined> {
  if (!book.hidden) return book;
  const updated = await patchBook(String(book.id), clearHide());
  const state = bookState({ ...book, hidden: false, hiddenUntil: null });
  await record(book, "published", actor, { reason: cleanReason(opts.reason), stateAfter: state });
  return updated;
}


export async function setOwnerVisibility(
  book: ServerBook,
  actor: Actor,
  hidden: boolean,
): Promise<ServerBook | undefined> {
  if (!!book.ownerHidden === hidden) return book;
  const updated = await patchBook(
    String(book.id),
    hidden
      ? { ownerHidden: true, ownerHiddenAt: new Date().toISOString() }
      : { ownerHidden: false, ownerHiddenAt: undefined },
  );
  await record(book, hidden ? "hidden_by_owner" : "shown_by_owner", actor, {
    stateAfter: bookState(book),
  });
  return updated;
}

const clearHide = (): Partial<ServerBook> => ({
  hidden: false,
  hiddenUntil: null,
  hiddenReason: undefined,
  hiddenAt: undefined,
  hiddenBy: undefined,
  moderationNote: undefined,
});


export async function deleteBook(
  book: ServerBook,
  actor: Actor,
  opts: { reason?: string },
): Promise<void> {
  if (book.deleted) return;
  const reason = cleanReason(opts.reason);
  await patchBook(String(book.id), {
    deleted: true,
    deletedAt: new Date().toISOString(),
    deletedReason: reason,
    deletedBy: { id: actor.id, name: actor.name, role: actor.role },
  });
  await record(book, actor.role === "user" ? "deleted_by_owner" : "deleted", actor, {
    reason,
    stateAfter: "deleted",
  });
}


export async function restoreBook(
  book: ServerBook,
  actor: Actor,
  opts: { reason?: string } = {},
): Promise<ServerBook | undefined> {
  if (!book.deleted) return book;
  const updated = await patchBook(String(book.id), {
    deleted: false,
    deletedAt: undefined,
    deletedReason: undefined,
    deletedBy: undefined,
    ...clearHide(),
  });
  const state = bookState({ ...book, deleted: false, hidden: false, hiddenUntil: null });
  await record(book, "restored", actor, { reason: cleanReason(opts.reason), stateAfter: state });
  return updated;
}


export async function approveBook(book: ServerBook, actor: Actor): Promise<ServerBook | undefined> {
  if (book.reviewed) return book;
  const updated = await patchBook(String(book.id), { reviewed: true });
  await record(book, "approved", actor, { stateAfter: bookState({ ...book, reviewed: true }) });
  return updated;
}


let sweeping: Promise<number> | null = null;



const SWEEP_EVERY_MS = 30_000;
let lastSweep = 0;
export function sweepExpiredHides(): Promise<number> {
  if (sweeping) return sweeping;
  if (Date.now() - lastSweep < SWEEP_EVERY_MS) return Promise.resolve(0);
  lastSweep = Date.now();
  const run = (async () => {
    const now = Date.now();
    const all = await getAllBooks({ includeHidden: true, includeDeleted: true });
    const expired = all.filter(
      (b) =>
        b.hidden &&
        !b.deleted &&
        b.hiddenUntil &&
        new Date(b.hiddenUntil).getTime() <= now,
    );
    let n = 0;
    for (const stale of expired) {
      
      const b = await getBook(String(stale.id), { includeHidden: true, includeDeleted: true });
      if (!b || b.deleted || !b.hidden || !b.hiddenUntil) continue;
      if (new Date(b.hiddenUntil).getTime() > Date.now()) continue;
      await patchBook(String(b.id), clearHide());
      await record(b, "auto_published", SYSTEM_ACTOR, {
        reason: "Срок временного скрытия истёк",
        stateAfter: bookState({ ...b, hidden: false, hiddenUntil: null }),
      });
      n++;
    }
    return n;
  })().finally(() => {
    sweeping = null;
  });
  sweeping = run;
  return run;
}


export async function bookInfo(book: ServerBook, forStaff: boolean) {
  const history = await historyFor(book.id);
  const state = bookState(book);
  const base = {
    id: book.id,
    title: book.title,
    author: book.author,
    description: book.description,
    coverUrl: book.coverUrl ?? null,
    gradient: book.gradient,
    category: book.category,
    genres: book.genres && book.genres.length ? book.genres : book.genre && book.genre !== "—" ? [book.genre] : [],
    publishedAt: book.createdAt ?? null,
    ownerHidden: !!book.ownerHidden && !book.deleted,
    state,
    stateLabel: stateLabel(state, book.hiddenUntil),
    hiddenReason: state === "hidden" ? (book.hiddenReason ?? book.moderationNote ?? null) : null,
    hiddenUntil: state === "hidden" ? (book.hiddenUntil ?? null) : null,
    hiddenBy: state === "hidden" ? (book.hiddenBy ?? null) : null,
    deletedReason: book.deleted ? (book.deletedReason ?? null) : null,
    deletedAt: book.deleted ? (book.deletedAt ?? null) : null,
    deletedBy: book.deleted ? (book.deletedBy ?? null) : null,
    history,
  };
  if (!forStaff) return base;

  const authorId = await resolveUserId({ ownerId: book.ownerId, ownerName: book.owner });
  const author = authorId ? await findUserById(authorId) : undefined;
  return {
    ...base,
    admin: {
      authorId: authorId ?? null,
      authorName: author?.name ?? book.owner,
      authorEmail: author?.email ?? null,
      createdAt: book.createdAt ?? null,
      updatedAt: book.updatedAt ?? null,
      views: book.views ?? 0,
      reviewed: !!book.reviewed,
    },
  };
}

