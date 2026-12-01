// Read-only проверка после запуска sql/chats-runtime.sql и sql/reports-runtime.sql:
//   node --env-file=.env.local scripts/verify-chats-reports.mjs
// Ничего не изменяет. Код возврата 1, если есть FAIL.
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const db = createClient(url, process.env.SUPABASE_SECRET_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

let bad = 0;
const check = (ok, msg, extra = "") => {
  console.log(`${ok ? "OK  " : "FAIL"} ${msg}${extra ? " — " + extra : ""}`);
  if (!ok) bad++;
};

async function all(table, cols) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(cols).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

// ---------- колонки, которые использует приложение ----------
const COLS = {
  conversations: "id,pair_key,created_at,updated_at,last_message_at",
  conversation_members: "conversation_id,user_id,joined_at,last_read_at,cleared_at",
  messages: "id,conversation_id,sender_id,type,body,book_id,book_snapshot,legacy_id,created_at,read_at",
  reports:
    "id,target_type,target_id,target_label,book_id,legacy_book_id,reporter_id,reason_code,reason,comment,status,decision,decision_note,handled_by,handled_by_id,handled_by_role,handled_at,in_review_by,in_review_at,closed_with_report_id,trail,created_at,updated_at",
};
const data = {};
for (const [table, cols] of Object.entries(COLS)) {
  try {
    data[table] = await all(table, cols);
    check(true, `${table}: все нужные колонки есть`, `строк: ${data[table].length}`);
  } catch (e) {
    check(false, `${table}: не читается`, e.message);
  }
}

// ---------- чаты ----------
if (data.conversations && data.conversation_members && data.messages) {
  const users = new Set((await all("users", "id")).map((u) => String(u.id)));
  const membersBy = new Map();
  for (const m of data.conversation_members) {
    const k = String(m.conversation_id);
    membersBy.set(k, [...(membersBy.get(k) ?? []), String(m.user_id)]);
  }
  const keys = new Set();
  let dupKeys = 0, notTwo = 0, mismatched = 0, noKey = 0, ghost = 0;
  for (const c of data.conversations) {
    if (!c.pair_key) { noKey++; continue; }
    if (keys.has(c.pair_key)) dupKeys++;
    keys.add(c.pair_key);
    const ms = membersBy.get(String(c.id)) ?? [];
    if (ms.length !== 2) notTwo++;
    else if ([...ms].sort().join("|") !== c.pair_key) mismatched++;
    if (ms.some((u) => !users.has(u))) ghost++;
  }
  check(noKey === 0, "у каждого диалога есть pair_key", `без ключа: ${noKey}`);
  check(dupKeys === 0, "одна пара пользователей — один диалог", `дублей: ${dupKeys}`);
  check(notTwo === 0, "в каждом диалоге ровно два участника", `нарушений: ${notTwo}`);
  check(mismatched === 0, "pair_key совпадает с участниками", `нарушений: ${mismatched}`);
  check(ghost === 0, "участники диалогов существуют в users", `несуществующих: ${ghost}`);

  const convIds = new Set(data.conversations.map((c) => String(c.id)));
  const orphan = data.messages.filter((m) => !convIds.has(String(m.conversation_id))).length;
  const foreign = data.messages.filter((m) => !(membersBy.get(String(m.conversation_id)) ?? []).includes(String(m.sender_id))).length;
  const badType = data.messages.filter((m) => !["text", "book_reference"].includes(m.type)).length;
  const emptyText = data.messages.filter((m) => m.type === "text" && !String(m.body ?? "").trim()).length;
  check(orphan === 0, "все сообщения относятся к существующим диалогам", `сирот: ${orphan}`);
  check(foreign === 0, "отправитель каждого сообщения — участник диалога", `нарушений: ${foreign}`);
  check(badType === 0 && emptyText === 0, "типы и тексты сообщений корректны", `тип: ${badType}, пустых: ${emptyText}`);
  console.log(`INFO диалогов: ${data.conversations.length}, сообщений: ${data.messages.length}, непрочитанных: ${data.messages.filter((m) => !m.read_at).length}`);
}

// ---------- жалобы ----------
if (data.reports) {
  const src = JSON.parse(readFileSync("data/reports.json", "utf8"));
  const ids = new Set(data.reports.map((r) => String(r.id)));
  const missing = src.filter((r) => !ids.has(String(r.id)));
  check(missing.length === 0, "все жалобы из data/reports.json есть в Supabase", `нет: ${missing.map((r) => r.id).join(",")}`);

  const users = new Set((await all("users", "id")).map((u) => String(u.id)));
  check(data.reports.every((r) => r.reporter_id && users.has(String(r.reporter_id))), "у каждой жалобы есть существующий автор");

  const valid = ["new", "in_review", "resolved", "rejected", "open", "closed"];
  const badStatus = data.reports.filter((r) => !valid.includes(r.status));
  check(badStatus.length === 0, "статусы жалоб допустимы", `некорректных: ${badStatus.length}`);

  const hist = data.reports.filter((r) => ["resolved", "rejected"].includes(r.status));
  const noDecision = hist.filter((r) => !r.decision || !r.handled_at);
  check(noDecision.length === 0, "у рассмотренных жалоб сохранены решение и дата", `без решения: ${noDecision.map((r) => r.id).join(",")}`);

  const seen = new Set();
  let dup = 0;
  for (const r of data.reports) {
    const k = `${r.reporter_id}|${r.target_type}|${r.target_id}`;
    if (seen.has(k)) dup++;
    seen.add(k);
  }
  check(dup === 0, "нет повторных жалоб одного автора на один объект", `повторов: ${dup}`);
  console.log(`INFO жалоб: ${data.reports.length}, текущих: ${data.reports.filter((r) => ["new", "in_review", "open"].includes(r.status)).length}, в истории: ${hist.length}`);
}

// ---------- анонимный ключ не должен видеть чаты и жалобы ----------
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
if (anonKey) {
  const anon = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  for (const t of ["conversations", "conversation_members", "messages", "reports"]) {
    const { data: rows, error } = await anon.from(t).select("*").limit(1);
    check(!!error || (rows ?? []).length === 0, `anon-ключ не читает ${t}`);
  }
} else {
  console.log("INFO anon-ключ не задан — проверка закрытого доступа пропущена");
}

process.exit(bad ? 1 : 0);
