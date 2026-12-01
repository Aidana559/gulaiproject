import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SECRET_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  }
);

const apply = process.argv.includes("--apply");

const read = (name) =>
  JSON.parse(readFileSync(`data/${name}.json`, "utf8"));

async function load(table, fields) {
  const { data, error } = await supabase
    .from(table)
    .select(fields);

  if (error) {
    throw new Error(`${table}: ${error.message}`);
  }

  return data;
}

const [users, books] = await Promise.all([
  load("users", "id"),
  load("books", "id"),
]);

const userIds = new Set(users.map((u) => u.id));
const bookIds = new Set(books.map((b) => b.id));

const existingId = (ids, id) =>
  id != null && ids.has(String(id))
    ? String(id)
    : null;

const notifications = read("notifications").map((n) => ({
  id: String(n.id),
  user_id: existingId(userIds, n.userId),
  legacy_user_id: String(n.userId),
  type: n.type,
  text: n.text,
  href: n.href ?? null,
  key: n.key ?? null,
  moderation: n.moderation ?? null,
  read: n.read ?? false,
  created_at: n.createdAt,
  legacy_data: n,
}));

const moderationLogs = read("moderation-log").map((m) => ({
  id: String(m.id),
  book_id: String(m.bookId),
  book_title: m.bookTitle,
  author_id: m.authorId ?? null,
  author_name: m.authorName,
  action: m.action,
  actor_id: m.actorId ?? null,
  actor_name: m.actorName,
  actor_role: m.actorRole,
  reason: m.reason ?? null,
  until: m.until ?? null,
  state_after: m.stateAfter,
  created_at: m.createdAt,
  legacy_data: m,
}));

for (const [table, rows] of [["moderation_logs", moderationLogs], ["notifications", notifications]]) {
  const ids = new Set();
  for (const row of rows) {
    if (!row.id || ids.has(row.id) || !Number.isFinite(Date.parse(row.created_at))) throw new Error(`Invalid row: ${table} ${row.id}`);
    ids.add(row.id);
  }
  console.log(`${table}: ${rows.length} local records`);
  if (!apply) continue;
  for (let i = 0; i < rows.length; i += 100) {
    const { error } = await supabase.from(table).upsert(rows.slice(i,i+100), { onConflict: "id", ignoreDuplicates: true });
    if (error) throw new Error(`${table}: ${error.message}`);
  }
  if (table === "notifications") {
    for (const row of rows.filter(r => r.read)) {
      const { error } = await supabase.from(table).update({ read: true }).eq("id", row.id).eq("legacy_user_id", row.legacy_user_id);
      if (error) throw error;
    }
  }
  for (const row of rows) {
    const { data, error } = await supabase.from(table).select("id").eq("id", row.id).single();
    if (error || !data) throw new Error(`Verification failed: ${table} ${row.id}`);
  }
  console.log(`${table}: verified ${rows.length}`);
}
