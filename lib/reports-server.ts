// Серверные помощники для жалоб: приведение старых записей, фиксация решения, закрытие жалоб по объекту
// и уведомления. Сами жалобы хранятся в Supabase (lib/reports-store.ts).
import { notify } from "./notifications";
import { listUsers } from "./auth";
import { listOpenForTarget, saveReport, type StoredReport } from "./reports-store";
import { DECISION_LABEL, TARGET_LABEL, isHistoryStatus, normalizeStatus, reasonLabel, statusForDecision } from "./reports";
import type { Report, ReportDecision, ReportTargetType } from "./types";

/**
 * Приводит старые записи (только книги, статусы open/closed, нет данных о рассмотрении) к текущему формату.
 * Ничего не теряет: у уже рассмотренных жалоб без даты берём updatedAt/createdAt, имя — из handledBy.
 */
export function normalizeReport<T extends Report>(r: T): T {
  const status = normalizeStatus(r.status);
  const out: T = {
    ...r,
    targetType: r.targetType ?? "book",
    targetId: r.targetId || r.bookId || "",
    status,
  };
  if (isHistoryStatus(status) && !out.handledAt) out.handledAt = r.updatedAt ?? r.createdAt;
  return out;
}

type ActorInfo = { id?: string | null; name: string; role: "admin" | "moderator" | "user" | "system" };

/** Фиксирует решение в жалобе: статус, кто/когда/что решил и запись в журнал. Меняет объект на месте. */
export function applyDecision(r: Report, decision: ReportDecision, by: ActorInfo, note?: string, closedWith?: string) {
  const from = normalizeStatus(r.status);
  const to = statusForDecision(decision);
  const now = new Date().toISOString();
  r.status = to;
  r.decision = decision;
  r.decisionNote = note || undefined;
  r.handledBy = by.name;
  r.handledById = by.id ?? undefined;
  r.handledByRole = by.role;
  r.handledAt = now;
  r.updatedAt = now;
  if (closedWith) r.closedWithReportId = closedWith;
  (r.trail ??= []).push({
    at: now,
    byId: by.id ?? null,
    byName: by.name,
    byRole: by.role,
    from,
    to,
    decision,
    note: note || undefined,
  });
}

// ---------- уведомления ----------
const what = (r: Report) => `${TARGET_LABEL[r.targetType] ?? "объект"}`.toLowerCase();
const labelOf = (r: Report) => (r.targetLabel ? ` «${r.targetLabel}»` : "");

async function safe(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    console.error("Report notification failed:", e);
  }
}

/** Автору жалобы: её рассмотрели (с решением и комментарием администрации). */
export const notifyReporterDecided = (r: Report) =>
  safe(() => {
    if (!r.reporterId || !r.decision) return Promise.resolve();
    const text =
      `Ваша жалоба на ${what(r)}${labelOf(r)} рассмотрена: ${DECISION_LABEL[r.decision]}.` +
      (r.decisionNote ? ` Комментарий: ${r.decisionNote}` : "");
    return notify(r.reporterId, { type: "info", text, key: `report:${r.id}:${r.handledAt ?? r.updatedAt ?? ""}` });
  });

/** Автору жалобы: её взяли в работу. */
export const notifyReporterInReview = (r: Report) =>
  safe(() =>
    r.reporterId
      ? notify(r.reporterId, {
          type: "info",
          text: `Ваша жалоба на ${what(r)}${labelOf(r)} взята на рассмотрение.`,
          key: `report-review:${r.id}:${r.inReviewAt ?? r.updatedAt ?? ""}`,
        })
      : Promise.resolve(),
  );

/** Администраторам и модераторам: пришла новая жалоба. */
export const notifyStaffNewReport = (r: Report) =>
  safe(async () => {
    const staff = (await listUsers()).filter((u) => (u.role === "admin" || u.role === "moderator") && !u.blocked);
    const why = r.reasonCode ? (reasonLabel(r.reasonCode) ?? r.reason) : r.reason;
    await Promise.all(
      staff.map((u) =>
        notify(u.id, {
          type: "info",
          text: `Новая жалоба на ${what(r)}${labelOf(r)}. Причина: ${why}.`,
          href: u.role === "admin" ? "/admin/reports" : "/moderation/reports",
          key: `report-new:${r.id}`,
        }),
      ),
    );
  });

/** Автору отзыва: его отзыв удалён по жалобе. */
export const notifyReviewRemoved = (authorId: string, r: Report) =>
  safe(() =>
    notify(authorId, {
      type: "info",
      text: `Ваш отзыв удалён администрацией по жалобе.${r.decisionNote ? ` Комментарий: ${r.decisionNote}` : ""}`,
      key: `report-review-removed:${r.id}`,
    }),
  );

/**
 * Закрывает все ещё не рассмотренные жалобы на объект (например, когда автор сам удалил книгу).
 * Жалобы НЕ удаляются: они уходят в «Историю» с решением и сведениями о том, кто и когда их закрыл.
 */
export async function closeReportsForTarget(
  targetType: ReportTargetType,
  targetId: string,
  decision: ReportDecision,
  by: ActorInfo,
  note?: string,
): Promise<number> {
  let n = 0;
  for (const stored of await listOpenForTarget(targetType, String(targetId))) {
    const r: StoredReport = normalizeReport(stored);
    if (isHistoryStatus(r.status)) continue;
    applyDecision(r, decision, by, note);
    const saved = await saveReport(r);
    if (!saved) continue; // её уже рассмотрел кто-то другой
    n++;
    await notifyReporterDecided(saved);
  }
  return n;
}
