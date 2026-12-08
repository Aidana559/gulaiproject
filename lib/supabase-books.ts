import "server-only";
import { supabase } from "./supabase-server";
import type { ServerBook } from "./books-store";

type GenreLink = { genres: { name: string } | null };

/** Явный список колонок: не тянем лишние/тяжёлые поля без нужды. */
const BOOK_LIST_COLS =
  "id,title,author,category_key,status,owner_name,owner_id,legacy_owner_id,city,year,pages,description,isbn,google_id,gradient,cover_url,campus,condition,views,created_at,updated_at,reviewed,hidden,deleted,owner_hidden,owner_hidden_at,hidden_until,hidden_reason,hidden_at,hidden_by,deleted_at,deleted_reason,deleted_by,moderation_note,legacy_data,book_genres(genres(name))";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowToBook(row: any): ServerBook {
  const id = Number(row.id);
  if (!Number.isSafeInteger(id) || String(id) !== row.id) {
    throw new Error(`Unsupported book ID: ${row.id}`);
  }
  const names = (row.book_genres as unknown as GenreLink[])
    .flatMap((link) => link.genres ? [link.genres.name] : []);
  const original = row.legacy_data?.user ?? row.legacy_data?.catalog;
  const originalGenres: string[] = Array.isArray(row.legacy_data?.runtime_genres) ? row.legacy_data.runtime_genres : Array.isArray(original?.genres)
    ? original.genres : original?.genre ? [original.genre] : [];
  const key = (name: string) => name.trim().toLowerCase().replace(/ё/g, "е");
  const ordered = originalGenres.flatMap((name) => names.filter((n) => key(n) === key(name)));
  const genres = [...new Set([...ordered, ...names])];
  return {
    id,
    title: row.title,
    author: row.author ?? "",
    category: row.category_key,
    genre: genres[0] ?? "—",
    genres,
    status: row.status,
    owner: row.owner_name ?? "",
    ownerId: row.owner_id ?? row.legacy_owner_id ?? undefined,
    city: row.city ?? "—",
    year: row.year ?? 0,
    pages: row.pages ?? 0,
    description: row.description ?? "",
    isbn: row.isbn ?? undefined,
    googleId: row.google_id ?? undefined,
    gradient: row.gradient ?? "",
    coverUrl: row.cover_url ?? null,
    campus: row.campus ?? undefined,
    condition: row.condition ?? undefined,
    views: row.views,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? undefined,
    reviewed: row.reviewed,
    hidden: row.hidden,
    deleted: row.deleted,
    ownerHidden: row.owner_hidden,
    ownerHiddenAt: row.owner_hidden_at ?? undefined,
    hiddenUntil: row.hidden_until,
    hiddenReason: row.hidden_reason ?? undefined,
    hiddenAt: row.hidden_at ?? undefined,
    hiddenBy: row.hidden_by ?? undefined,
    deletedAt: row.deleted_at ?? undefined,
    deletedReason: row.deleted_reason ?? undefined,
    deletedBy: row.deleted_by ?? undefined,
    moderationNote: row.moderation_note ?? undefined,
  };
}

/**
 * Весь каталог за минимум обращений к Supabase: первая страница приходит вместе с общим числом строк,
 * остальные страницы (если они есть) грузятся ПАРАЛЛЕЛЬНО, а не по очереди.
 * Размер страницы берётся из фактического ответа, поэтому лимит max_rows на стороне Supabase не ломает загрузку.
 */
async function fetchAllBooks(): Promise<ServerBook[]> {
  const size = 1000;
  const first = await supabase
    .from("books")
    .select(BOOK_LIST_COLS, { count: "exact" })
    .order("id")
    .range(0, size - 1);
  if (first.error) throw new Error(first.error.message);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows: any[] = [...first.data];
  const got = first.data.length;
  const total = first.count ?? got;
  if (got > 0 && got < total) {
    const offsets: number[] = [];
    for (let o = got; o < total; o += got) offsets.push(o);
    const pages = await Promise.all(offsets.map(async (o) => {
      const { data, error } = await supabase
        .from("books")
        .select(BOOK_LIST_COLS)
        .order("id")
        .range(o, o + got - 1);
      if (error) throw new Error(error.message);
      return data;
    }));
    for (const page of pages) rows.push(...page);
  }
  return rows.map(rowToBook).sort((a, b) => Number(a.id) - Number(b.id));
}

/**
 * Кэш каталога в памяти сервера. Раньше КАЖДЫЙ запрос (главная, каталог, карточка книги, брони, жалобы,
 * статистика…) заново тянул всю таблицу books с join жанров, причём по несколько раз за запрос.
 * Теперь: кэш на несколько секунд + один общий запрос для одновременных вызовов (inflight).
 * Любая запись (saveSupabaseBook, жанры/категории, брони) сбрасывает кэш через invalidateBooksCache().
 * Ключ в globalThis: в dev-режиме Next может создать модуль несколько раз.
 */
const BOOKS_TTL_MS = 15_000;
/** После TTL данные ещё отдаются мгновенно, а свежие подгружаются в фоне (пользователь не ждёт Supabase). */
const BOOKS_STALE_MS = 10 * 60_000;
type BooksCache = { at: number; data: ServerBook[] | null; inflight: Promise<ServerBook[]> | null; gen: number };
const gb = globalThis as unknown as { __booksCache?: BooksCache };
const bc = (gb.__booksCache ??= { at: 0, data: null, inflight: null, gen: 0 });

/** Сбросить кэш каталога. Загрузки, начатые до сброса, в кэш уже не попадут. */
export function invalidateBooksCache() {
  bc.gen++;
  bc.data = null;
  bc.inflight = null;
}

/** Копия данных: результат можно спокойно менять, кэш от этого не портится. */
export async function readSupabaseBooks(): Promise<ServerBook[]> {
  const age = bc.data ? Date.now() - bc.at : Infinity;
  if (bc.data && age < BOOKS_TTL_MS) return structuredClone(bc.data);
  // stale-while-revalidate: кэш чуть устарел — отдаём его сразу, обновляем в фоне
  if (bc.data && age < BOOKS_STALE_MS) {
    void loadBooks().catch(() => undefined);
    return structuredClone(bc.data);
  }
  return structuredClone(await loadBooks());
}

function loadBooks(): Promise<ServerBook[]> {
  if (!bc.inflight) {
    const gen = bc.gen;
    const run: Promise<ServerBook[]> = fetchAllBooks()
      .then((list) => {
        if (gen === bc.gen) { bc.data = list; bc.at = Date.now(); }
        return list;
      })
      .finally(() => {
        if (bc.inflight === run) bc.inflight = null;
      });
    bc.inflight = run;
  }
  return bc.inflight as Promise<ServerBook[]>;
}

/** Одна книга одним запросом (раньше для этого читали весь каталог). */
export async function readSupabaseBook(id: string | number): Promise<ServerBook | undefined> {
  const { data, error } = await supabase
    .from("books")
    .select(BOOK_LIST_COLS)
    .eq("id", String(id))
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? rowToBook(data) : undefined;
}

const fields = {
  title: "title", author: "author", category: "category_key", ownerId: "owner_id", owner: "owner_name",
  description: "description", isbn: "isbn", googleId: "google_id", coverUrl: "cover_url", gradient: "gradient",
  city: "city", campus: "campus", year: "year", pages: "pages", condition: "condition", status: "status",
  views: "views", reviewed: "reviewed", hidden: "hidden", deleted: "deleted", ownerHidden: "owner_hidden",
  ownerHiddenAt: "owner_hidden_at", hiddenUntil: "hidden_until", hiddenReason: "hidden_reason", hiddenAt: "hidden_at",
  hiddenBy: "hidden_by", deletedAt: "deleted_at", deletedReason: "deleted_reason", deletedBy: "deleted_by",
  moderationNote: "moderation_note", createdAt: "created_at", updatedAt: "updated_at",
} as const;

export async function saveSupabaseBook(book: Partial<ServerBook> & { id: number }, create: boolean): Promise<ServerBook> {
  const values: Record<string, unknown> = {};
  for (const [key, column] of Object.entries(fields)) {
    if (Object.prototype.hasOwnProperty.call(book, key)) values[column] = book[key as keyof ServerBook] ?? null;
  }
  const { data, error } = await supabase.rpc("kitapta_save_book", {
    p_id: String(book.id), p_values: values, p_create: create, p_genres: book.genres ?? null,
  });
  invalidateBooksCache();
  if (error) throw new Error(error.message);
  const saved = await readSupabaseBook(String(data));
  if (!saved) throw new Error("Книга не найдена после сохранения");
  return saved;
}

export async function incrementSupabaseViews(id: string): Promise<void> {
  const { error } = await supabase.rpc("kitapta_increment_views", { p_id: id });
  if (error) throw new Error(error.message);
  // счётчик просмотров обновляем прямо в кэше: сбрасывать весь каталог на каждый просмотр незачем
  const hit = bc.data?.find((b) => String(b.id) === String(id));
  if (hit) hit.views = (hit.views ?? 0) + 1;
}
