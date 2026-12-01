import "server-only";
import { supabase } from "./supabase-server";
import type { Report, ReportTargetType } from "./types";

/**
 * Жалобы в Supabase (таблица reports, см. sql/reports-runtime.sql).
 * Формат Report для интерфейса прежний; в БД поля лежат в snake_case.
 * Изменения защищены от гонок: запись проходит, только если жалоба с момента чтения не менялась
 * (статус и updated_at те же); иначе saveReport вернёт null и вызывающий код перечитает жалобу.
 */
type Row = Record<string, any>;

/** Report плюс служебные поля: значения, которые были в БД при чтении (для проверки «не изменилась ли жалоба»). */
export type StoredReport = Report & { _rawStatus: string; _rawUpdatedAt: string | null };

const iso = (v: unknown): string | undefined => (v ? new Date(v as string).toISOString() : undefined);
const orUndef = <T,>(v: T | null | undefined): T | undefined => (v === null || v === undefined ? undefined : v);

export function fromRow(r: Row): StoredReport {
  const targetType = (r.target_type ?? "book") as ReportTargetType;
  const targetId = String(r.target_id ?? r.legacy_book_id ?? r.book_id ?? "");
  return {
    id: String(r.id),
    targetType,
    targetId,
    targetLabel: orUndef(r.target_label),
    bookId: targetType === "book" ? String(r.legacy_book_id ?? r.book_id ?? targetId) : undefined,
    reporterId: String(r.reporter_id ?? ""),
    reasonCode: orUndef(r.reason_code),
    reason: r.reason ?? "",
    comment: orUndef(r.comment),
    status: r.status,
    createdAt: iso(r.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(r.updated_at),
    handledBy: orUndef(r.handled_by),
    handledById: orUndef(r.handled_by_id),
    handledByRole: orUndef(r.handled_by_role),
    handledAt: iso(r.handled_at),
    decision: orUndef(r.decision),
    decisionNote: orUndef(r.decision_note),
    inReviewBy: orUndef(r.in_review_by),
    inReviewAt: iso(r.in_review_at),
    closedWithReportId: orUndef(r.closed_with_report_id),
    trail: Array.isArray(r.trail) ? r.trail : [],
    _rawStatus: String(r.status ?? ""),
    _rawUpdatedAt: r.updated_at ?? null,
  };
}

/** Без служебных полей: так жалоба уходит в ответ API. */
export function publicReport(r: StoredReport): Report {
  const { _rawStatus: _s, _rawUpdatedAt: _u, ...rest } = r;
  void _s;
  void _u;
  return rest;
}

/** Поля, которые меняются при рассмотрении. Причина, объект и автор жалобы после создания не меняются. */
const mutableRow = (r: Report): Row => ({
  status: r.status,
  decision: r.decision ?? null,
  decision_note: r.decisionNote ?? null,
  handled_by: r.handledBy ?? null,
  handled_by_id: r.handledById ?? null,
  handled_by_role: r.handledByRole ?? null,
  handled_at: r.handledAt ?? null,
  in_review_by: r.inReviewBy ?? null,
  in_review_at: r.inReviewAt ?? null,
  closed_with_report_id: r.closedWithReportId ?? null,
  trail: r.trail ?? [],
  updated_at: r.updatedAt ?? new Date().toISOString(),
});

export async function listReports(): Promise<StoredReport[]> {
  const out: StoredReport[] = [];
  for (let from = 0; ; from += 500) {
    const { data, error } = await supabase
      .from("reports").select("*")
      .order("created_at", { ascending: false }).order("id")
      .range(from, from + 499);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []).map(fromRow));
    if ((data?.length ?? 0) < 500) return out;
  }
}

export async function getReport(id: string): Promise<StoredReport | null> {
  const { data, error } = await supabase.from("reports").select("*").eq("id", id).maybeSingle();
  if (error) {
    if (error.code === "22P02") return null; // id неподходящего формата — такой жалобы нет
    throw new Error(error.message);
  }
  return data ? fromRow(data) : null;
}

/** Ещё не рассмотренные жалобы на объект. */
export async function listOpenForTarget(targetType: ReportTargetType, targetId: string): Promise<StoredReport[]> {
  const { data, error } = await supabase
    .from("reports").select("*")
    .eq("target_type", targetType).eq("target_id", targetId)
    .in("status", ["new", "in_review", "open"]);
  if (error) throw new Error(error.message);
  return (data ?? []).map(fromRow);
}

export async function hasReport(reporterId: string, targetType: ReportTargetType, targetId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("reports").select("id")
    .eq("reporter_id", reporterId).eq("target_type", targetType).eq("target_id", targetId).limit(1);
  if (error) throw new Error(error.message);
  return (data?.length ?? 0) > 0;
}

export type NewReport = {
  id: string;
  targetType: ReportTargetType;
  targetId: string;
  targetLabel: string;
  reporterId: string;
  reasonCode: string;
  reason: string;
  comment?: string;
};

/** Создаёт жалобу. "duplicate" — этот пользователь уже жаловался на этот объект (уникальный индекс в БД). */
export async function createReport(n: NewReport): Promise<StoredReport | "duplicate"> {
  const isBook = n.targetType === "book";
  const { data, error } = await supabase
    .from("reports")
    .insert({
      id: n.id,
      target_type: n.targetType,
      target_id: n.targetId,
      target_label: n.targetLabel || null,
      book_id: isBook ? n.targetId : null,
      legacy_book_id: isBook ? n.targetId : null,
      reporter_id: n.reporterId,
      reason_code: n.reasonCode,
      reason: n.reason,
      comment: n.comment ?? null,
      status: "new",
      trail: [],
      created_at: new Date().toISOString(),
    })
    .select("*")
    .single();
  if (error) {
    if (error.code === "23505") return "duplicate";
    throw new Error(error.message);
  }
  return fromRow(data);
}

/**
 * Сохраняет рассмотрение (статус, решение, журнал). null — жалоба изменилась после чтения
 * (её успел обработать другой сотрудник): нужно перечитать и повторить.
 */
export async function saveReport(r: StoredReport): Promise<StoredReport | null> {
  const base = supabase.from("reports").update(mutableRow(r)).eq("id", r.id).eq("status", r._rawStatus);
  const q = r._rawUpdatedAt ? base.eq("updated_at", r._rawUpdatedAt) : base.is("updated_at", null);
  const { data, error } = await q.select("*");
  if (error) throw new Error(error.message);
  return data && data.length ? fromRow(data[0]) : null;
}
