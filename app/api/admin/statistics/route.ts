import { NextResponse } from "next/server";
import { getActor, unauthorized, forbidden, bad } from "@/lib/server-auth";
import { supabase } from "@/lib/supabase-server";

const sources = [
  { key: "users", table: "users", date: "created_at", label: "Регистрация", fields: "id,created_at" },
  { key: "books", table: "books", date: "created_at", label: "Добавлена книга", fields: "id,created_at,title" },
  { key: "bookings", table: "bookings", date: "created_at", label: "Создано бронирование", fields: "id,created_at,book_title" },
  { key: "returned", table: "booking_events", date: "created_at", label: "Возвращена книга", fields: "id,created_at", action: "return" },
  { key: "cancelled", table: "booking_events", date: "created_at", label: "Отменено бронирование", fields: "id,created_at", action: "cancel" },
  { key: "reports", table: "reports", date: "handled_at", label: "Обработана жалоба", fields: "id,handled_at,target_label" },
  { key: "moderation", table: "moderation_logs", date: "created_at", label: "Действие модерации", fields: "id,created_at,book_title,action" },
  { key: "reviews", table: "reviews", date: "created_at", label: "Добавлен отзыв", fields: "id,created_at" },
  { key: "messages", table: "messages", date: "created_at", label: "Отправлено сообщение", fields: "id,created_at" },
];

const ACTION_NAMES: Record<string, string> = {
  hidden: "Скрытие",
  published: "Публикация",
  deleted: "Удаление",
  restored: "Восстановление",
  approved: "Одобрение",
  auto_published: "Автопубликация",
  deleted_by_owner: "Удаление владельцем",
  hidden_by_owner: "Скрытие владельцем",
  shown_by_owner: "Публикация владельцем",
};

function day(value: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const t = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value ? t : NaN;
}

type RankRow = { label: string; count: number };

function mapRank(raw: unknown, mapLabel?: (label: string) => string): RankRow[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => {
    const row = r as { label?: unknown; cnt?: unknown; count?: unknown };
    const label = String(row.label ?? "");
    return {
      label: mapLabel ? mapLabel(label) : label,
      count: Number(row.cnt ?? row.count ?? 0),
    };
  });
}

/** Fallback: агрегация в Node, если RPC ещё не применён. */
async function detailsInNode(from: string, to: string) {
  async function allRows(table: string, fields: string) {
    const rows: Record<string, unknown>[] = [];
    for (let offset = 0; ; offset += 500) {
      const response = await supabase
        .from(table)
        .select(fields)
        .gte("created_at", from)
        .lt("created_at", to)
        .order("id")
        .range(offset, offset + 499);
      if (response.error) throw response.error;
      const batch = (response.data ?? []) as unknown as Record<string, unknown>[];
      rows.push(...batch);
      if (batch.length < 500) return rows;
    }
  }
  const [bookRows, bookingRows, moderationRows] = await Promise.all([
    allRows("books", "id,category_key,author,owner_id,created_at"),
    allRows("bookings", "id,book_id,legacy_book_id,book_title,user_id,created_at,status"),
    allRows("moderation_logs", "id,action"),
  ]);
  const categories = await supabase.from("categories").select("key,label");
  if (categories.error) throw categories.error;
  const categoryNames = new Map((categories.data ?? []).map((r) => [String(r.key), String(r.label)]));
  function rank(
    rows: Record<string, unknown>[],
    label: (r: Record<string, unknown>) => string,
    identity = label,
  ) {
    const counts = new Map<string, { label: string; count: number }>();
    for (const row of rows) {
      const key = identity(row);
      const entry = counts.get(key);
      if (entry) entry.count++;
      else counts.set(key, { label: label(row), count: 1 });
    }
    return [...counts.values()]
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "ru"))
      .slice(0, 10);
  }
  return {
    categories: rank(
      bookRows,
      (r) => categoryNames.get(String(r.category_key)) ?? String(r.category_key ?? "Без категории"),
    ),
    authors: rank(bookRows, (r) => String(r.author || "Не указан")),
    popular: rank(
      bookingRows,
      (r) => String(r.book_title || "Без названия"),
      (r) => String(r.book_id ?? r.legacy_book_id ?? r.book_title ?? r.id),
    ),
    owners: new Set(bookRows.map((r) => r.owner_id).filter(Boolean)).size,
    borrowers: new Set(bookingRows.map((r) => r.user_id).filter(Boolean)).size,
    moderation: rank(moderationRows, (r) => ACTION_NAMES[String(r.action)] ?? String(r.action)),
  };
}

export async function GET(req: Request) {
  const actor = await getActor(req);
  if (!actor) return unauthorized();
  if (actor.role !== "admin") return forbidden();
  try {
    const p = new URL(req.url).searchParams;
    const start = day(p.get("from"));
    const end = day(p.get("to"));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 365 * 86400000) {
      return bad("Выберите период до 366 дней");
    }
    const from = new Date(start - 18000000).toISOString();
    const to = new Date(end + 86400000 - 18000000).toISOString();

    // Метрики: только count + последние 100 событий (без полной выгрузки таблиц)
    const results = await Promise.all(
      sources.map(async (s) => {
        let q = supabase.from(s.table).select(s.fields, { count: "exact" }).gte(s.date, from).lt(s.date, to);
        if (s.action) q = q.eq("action", s.action);
        const { data, count, error } = await q.order(s.date, { ascending: false }).order("id", { ascending: false }).limit(100);
        if (error) throw new Error(`${s.table}: ${error.message}`);
        const rows = (data ?? []) as unknown as Record<string, unknown>[];
        return {
          key: s.key,
          label: s.label,
          count: count ?? 0,
          events: rows.map((r) => ({
            id: `${s.key}:${r.id}`,
            type: s.key,
            label: s.label,
            date: String(r[s.date]),
            detail: String(r.title ?? r.book_title ?? r.target_label ?? ""),
          })),
        };
      }),
    );

    // Детали: предпочтительно одна RPC в PostgreSQL
    let details: Awaited<ReturnType<typeof detailsInNode>>;
    const rpc = await supabase.rpc("kitapta_stats_rank", { p_from: from, p_to: to });
    if (!rpc.error && rpc.data) {
      const d = rpc.data as Record<string, unknown>;
      details = {
        categories: mapRank(d.categories),
        authors: mapRank(d.authors),
        popular: mapRank(d.popular),
        owners: Number(d.owners ?? 0),
        borrowers: Number(d.borrowers ?? 0),
        moderation: mapRank(d.moderation, (label) => ACTION_NAMES[label] ?? label),
      };
    } else {
      if (rpc.error) console.warn("kitapta_stats_rank fallback:", rpc.error.message);
      details = await detailsInNode(from, to);
    }

    const previousFrom = new Date(start - (end - start + 86400000) - 18000000).toISOString();
    const seriesKeys = ["users", "books", "bookings"] as const;
    const series = await Promise.all(
      seriesKeys.map(async (key) => {
        const s = sources.find((x) => x.key === key)!;
        const previous = await supabase
          .from(s.table)
          .select("id", { count: "exact", head: true })
          .gte(s.date, previousFrom)
          .lt(s.date, from);
        if (previous.error) throw previous.error;

        let days: Record<string, number> = {};
        let statuses: Record<string, number> = {};

        const daysRpc = await supabase.rpc("kitapta_stats_series", {
          p_table: key,
          p_from: from,
          p_to: to,
        });
        if (!daysRpc.error && daysRpc.data && typeof daysRpc.data === "object") {
          days = daysRpc.data as Record<string, number>;
        } else {
          // fallback: читаем только id+created_at (+status для bookings)
          const fields = key === "bookings" ? "id,created_at,status" : "id,created_at";
          for (let offset = 0; ; offset += 1000) {
            const response = await supabase
              .from(key)
              .select(fields)
              .gte("created_at", from)
              .lt("created_at", to)
              .order("id")
              .range(offset, offset + 999);
            if (response.error) throw response.error;
            const batch = (response.data ?? []) as unknown as Record<string, unknown>[];
            for (const row of batch) {
              const date = new Date(Date.parse(String(row.created_at)) + 18000000).toISOString().slice(0, 10);
              days[date] = (days[date] ?? 0) + 1;
              if (row.status) {
                const status = String(row.status);
                statuses[status] = (statuses[status] ?? 0) + 1;
              }
            }
            if (batch.length < 1000) break;
          }
        }

        if (key === "bookings" && Object.keys(statuses).length === 0) {
          // статусы отдельно лёгким запросом (только status)
          for (let offset = 0; ; offset += 1000) {
            const response = await supabase
              .from("bookings")
              .select("status")
              .gte("created_at", from)
              .lt("created_at", to)
              .range(offset, offset + 999);
            if (response.error) break;
            const batch = response.data ?? [];
            for (const row of batch) {
              const status = String(row.status);
              statuses[status] = (statuses[status] ?? 0) + 1;
            }
            if (batch.length < 1000) break;
          }
        }

        return { key, previous: previous.count ?? 0, days, statuses };
      }),
    );

    return NextResponse.json(
      {
        details,
        series,
        metrics: results.map(({ key, label, count }) => ({ key, label, count })),
        events: results.flatMap((r) => r.events).sort((a, b) => Date.parse(b.date) - Date.parse(a.date)),
      },
      { headers: { "Cache-Control": "private, max-age=30" } },
    );
  } catch (e) {
    console.error("Statistics:", e);
    return NextResponse.json({ error: "Не удалось загрузить статистику" }, { status: 500 });
  }
}
