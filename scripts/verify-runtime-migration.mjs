// Read-only проверка после запуска sql/bookings-runtime.sql, authors-runtime.sql, reviews-runtime.sql.
//   node --env-file=.env.local scripts/verify-runtime-migration.mjs
import { createClient } from "@supabase/supabase-js";

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

async function all(table, cols) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(cols).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...data);
    if (data.length < 1000) return out;
  }
}
let bad = 0;
const check = (ok, msg, extra = "") => { console.log(`${ok ? "OK  " : "FAIL"} ${msg}${extra ? " — " + extra : ""}`); if (!ok) bad++; };

const [bookings, transactions, books, authors, bookAuthors, reviews] = await Promise.all([
  all("bookings", "id,book_id,legacy_book_id,status"),
  all("transactions", "id,book_id,legacy_book_id,status,legacy_data"),
  all("books", "id,status,author,deleted"),
  all("authors", "id"),
  all("book_authors", "book_id,author_id"),
  all("reviews", "id,target_type,target_id,author_id,rating"),
]);
console.log(`bookings=${bookings.length} transactions=${transactions.length} books=${books.length} authors=${authors.length} reviews=${reviews.length}`);

// бронирования
const active = bookings.filter((b) => ["reserved", "borrowed"].includes(b.status));
const perBook = new Map();
for (const b of active) perBook.set(b.legacy_book_id, (perBook.get(b.legacy_book_id) ?? 0) + 1);
const dup = [...perBook].filter(([, n]) => n > 1);
check(dup.length === 0, "нет двух активных броней у одной книги", dup.map(([k]) => k).join(","));
const orphans = bookings.filter((b) => b.book_id === null);
console.log(`INFO исторических броней без книги (не удаляются): ${orphans.length}`);

// статус книги = функция от броней/транзакций
const given = new Set(), reserved = new Set();
for (const b of bookings) (b.status === "borrowed" ? given : b.status === "reserved" ? reserved : null)?.add(b.legacy_book_id);
for (const t of transactions) {
  const id = t.legacy_book_id ?? t.book_id;
  if (["borrowed", "overdue"].includes(t.status)) given.add(id);
  else if (t.status === "reserved") reserved.add(id);
}
const touched = new Set([...bookings.map((b) => b.legacy_book_id), ...transactions.map((t) => t.legacy_book_id ?? t.book_id)]);
const mismatch = books.filter((b) => touched.has(b.id) && b.status !== (given.has(b.id) ? "given" : reserved.has(b.id) ? "reserved" : "available"));
check(mismatch.length === 0, "books.status согласован с бронями и транзакциями", `расхождений: ${mismatch.length} (${mismatch.slice(0, 10).map((b) => b.id)}) — исправляется вызовом kitapta_sync_book_status(id)`);

// авторы
const linked = new Set(bookAuthors.map((l) => l.book_id));
const unlinked = books.filter((b) => !b.deleted && (b.author ?? "").trim() && !linked.has(b.id));
check(unlinked.length === 0, "у всех книг с автором есть связь в book_authors", `без связи: ${unlinked.length} — select kitapta_backfill_book_authors();`);
const ids = new Set(authors.map((a) => a.id));
check(bookAuthors.every((l) => ids.has(l.author_id)), "book_authors ссылаются на существующих авторов");

// отзывы
const seen = new Set(); let dupReviews = 0;
for (const r of reviews) { const k = `${r.target_type}|${r.target_id}|${r.author_id}`; if (seen.has(k)) dupReviews++; seen.add(k); }
check(dupReviews === 0, "нет повторных отзывов одного автора на один объект");
check(reviews.every((r) => r.rating >= 1 && r.rating <= 5), "оценки в диапазоне 1..5");

process.exit(bad ? 1 : 0);
