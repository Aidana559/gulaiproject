import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { listUsers } from "@/lib/auth";
import { getAllBooks, getBook, isHiddenNow } from "@/lib/books-store";
import {
  COMMENT_MAX,
  NOTE_MAX,
  OTHER_REASON,
  REPORT_REASONS,
  REPORT_STATUSES,
  decisionsForTarget,
  isDecision,
  isHistoryStatus,
  normalizeStatus,
  reasonLabel,
} from "@/lib/reports";
import {
  applyDecision,
  normalizeReport as normalize,
  notifyReporterDecided,
  notifyReporterInReview,
  notifyReviewRemoved,
  notifyStaffNewReport,
} from "@/lib/reports-server";
import { createReport, getReport, hasReport, listReports, publicReport, saveReport } from "@/lib/reports-store";
import { getReview, getReviewsByIds, removeReview } from "@/lib/reviews-store";
import { bad, forbidden, getActor, isOwner, isStaff, unauthorized } from "@/lib/server-auth";
import type { ReportDecision, ReportStatus, ReportTargetType } from "@/lib/types";

const TARGET_TYPES: ReportTargetType[] = ["book", "review", "user"];

const snippet = (s: string, n = 200) => (s.length > n ? s.slice(0, n) + "…" : s);

export async function GET(req: Request) {
  const actor = await getActor(req);
  if (!actor) return unauthorized();
  if (!isStaff(actor)) return forbidden();

  const reports = (await listReports()).map(normalize);
  const books = await getAllBooks({ includeHidden: true });
  const reviews = await getReviewsByIds(reports.filter((r) => r.targetType === "review").map((r) => r.targetId));
  const users = await listUsers();

  const perTarget = new Map<string, number>();
  for (const r of reports) {
    const k = `${r.targetType}:${r.targetId}`;
    perTarget.set(k, (perTarget.get(k) ?? 0) + 1);
  }

  const enriched = reports
    .map((stored) => {
      const r = publicReport(stored);
      const base = {
        ...r,
        reporterName: users.find((u) => String(u.id) === r.reporterId)?.name ?? "?",
        sameTargetCount: perTarget.get(`${r.targetType}:${r.targetId}`) ?? 1,
      };

      if (r.targetType === "review") {
        const rev = reviews.find((x) => x.id === r.targetId);
        const book = rev?.targetType === "book" ? books.find((b) => String(b.id) === rev.targetId) : undefined;
        return {
          ...base,
          targetExists: !!rev,
          reviewText: rev?.text ?? r.targetLabel ?? "(отзыв удалён)",
          reviewAuthor: rev?.authorName,
          bookId: rev?.targetType === "book" ? rev.targetId : undefined,
          bookTitle: rev?.targetType === "book" ? (book?.title ?? "(книга)") : undefined,
        };
      }

      if (r.targetType === "user") {
        const u = users.find((x) => String(x.id) === r.targetId) ?? users.find((x) => x.name === r.targetId);
        return {
          ...base,
          targetExists: !!u || books.some((b) => b.owner === r.targetId),
          userName: u?.name ?? r.targetLabel ?? r.targetId,
        };
      }

      const book = books.find((b) => String(b.id) === r.targetId);
      return {
        ...base,
        targetExists: !!book && !book.deleted,
        bookTitle: book?.title ?? r.targetLabel ?? "(удалено)",
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return NextResponse.json(enriched);
}

export async function POST(req: Request) {
  const actor = await getActor(req);
  if (!actor) return unauthorized();

  const body = await req.json().catch(() => ({}));

  // тип и id объекта (совместимость со старым форматом { bookId })
  let targetType = String(body.targetType ?? "") as ReportTargetType;
  let targetId = String(body.targetId ?? body.bookId ?? "").trim();
  if (!body.targetType && body.bookId) targetType = "book";
  if (!TARGET_TYPES.includes(targetType)) return bad("Неверный тип объекта жалобы");
  if (!targetId) return bad("Не указана цель жалобы");

  // причина (старый клиент присылал только свободный текст — считаем его причиной «Другое»)
  let reasonCode = String(body.reasonCode ?? "");
  let comment = String(body.comment ?? "").trim();
  if (!reasonCode && body.reason) {
    reasonCode = OTHER_REASON;
    comment = String(body.reason).trim();
  }
  if (!REPORT_REASONS.some((r) => r.code === reasonCode)) return bad("Выберите причину жалобы");
  // комментарий допустим только для «Другое»
  comment = reasonCode === OTHER_REASON ? comment.slice(0, COMMENT_MAX) : "";

  // проверяем объект, запоминаем что именно было обжаловано
  let targetLabel = "";
  if (targetType === "book") {
    const book = await getBook(targetId, { includeHidden: true });
    if (!book || book.deleted) return bad("Книга не найдена");
    if (isOwner(book, actor)) return bad("Нельзя пожаловаться на своё объявление");
    targetId = String(book.id);
    targetLabel = book.title;
  } else if (targetType === "review") {
    const rev = await getReview(targetId);
    if (!rev) return bad("Отзыв не найден");
    if (rev.authorId === String(actor.id)) return bad("Нельзя пожаловаться на свой отзыв");
    targetLabel = `${rev.authorName}: ${snippet(rev.text || `оценка ${rev.rating}/5`)}`;
  } else {
    // id пользователя или имя владельца (в старых книгах нет ownerId)
    const users = await listUsers();
    const u = users.find((x) => String(x.id) === targetId) ?? users.find((x) => x.name === targetId);
    if (u) {
      targetId = String(u.id);
      targetLabel = u.name;
    } else {
      const books = await getAllBooks({ includeHidden: true });
      const b = books.find((x) => x.owner === targetId);
      if (!b) return bad("Пользователь не найден");
      targetLabel = b.owner;
    }
    if (targetId === String(actor.id) || targetLabel === actor.name) return bad("Нельзя пожаловаться на себя");
  }

  const reporterId = String(actor.id);
  const dupMsg = "Вы уже отправили жалобу на этот объект. Мы её рассматриваем.";

  // защита от повторов: один пользователь — одна жалоба на один объект (плюс уникальный индекс в БД)
  if (await hasReport(reporterId, targetType, targetId)) return NextResponse.json({ error: dupMsg }, { status: 409 });

  const created = await createReport({
    id: randomUUID(),
    targetType,
    targetId,
    targetLabel,
    reporterId,
    reasonCode,
    reason: reasonLabel(reasonCode) ?? reasonCode,
    comment: comment || undefined,
  });
  if (created === "duplicate") return NextResponse.json({ error: dupMsg }, { status: 409 });

  await notifyStaffNewReport(created);
  return NextResponse.json({ ok: true });
}

export async function PATCH(req: Request) {
  const actor = await getActor(req);
  if (!actor) return unauthorized();
  if (!isStaff(actor)) return forbidden();

  const body = (await req.json().catch(() => ({}))) as {
    id?: string;
    action?: string;
    decision?: string;
    note?: string;
    status?: string;
    deleteReview?: boolean;
  };
  if (!body.id) return bad("Нет id жалобы");
  const id = String(body.id);

  // Совместимость со старым клиентом: { status } и { deleteReview } переводим в действия
  let action = body.action;
  let decision = body.decision;
  if (!action) {
    if (body.deleteReview) {
      action = "resolve";
      decision = "review_deleted";
    } else if (body.status !== undefined) {
      const st = normalizeStatus(body.status);
      if (body.status !== "open" && body.status !== "closed" && !(REPORT_STATUSES as string[]).includes(body.status))
        return bad("Неверный статус жалобы");
      if (st === "in_review") action = "take";
      else if (st === "new") action = "reopen";
      else {
        action = "resolve";
        decision = st === "rejected" ? "no_violation" : "violation_confirmed";
      }
    }
  }
  if (action !== "take" && action !== "resolve" && action !== "reopen") return bad("Неизвестное действие");
  const note = String(body.note ?? "").trim().slice(0, NOTE_MAX);
  const by = { id: String(actor.id), name: actor.name, role: actor.role as "admin" | "moderator" };

  // вернуть жалобу из истории в работу может только администратор
  if (action === "reopen" && actor.role !== "admin") return forbidden();

  if (action === "resolve") {
    if (!isDecision(decision)) return bad("Выберите решение по жалобе");
  }

  // Жалобу могут рассматривать несколько сотрудников одновременно: изменение сохраняется, только если жалоба
  // с момента чтения не менялась; иначе она перечитывается и решение проверяется заново.
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = await getReport(id);
    if (!stored) return NextResponse.json({ error: "Не найдено" }, { status: 404 });
    const r = normalize(stored);
    const done = isHistoryStatus(r.status);
    const now = new Date().toISOString();
    let reviewAuthorId: string | undefined;

    if (action === "take") {
      if (done) return NextResponse.json({ error: "Жалоба уже рассмотрена", report: publicReport(r) }, { status: 409 });
      if (r.status !== "new") return NextResponse.json({ ok: true, report: publicReport(r) }); // уже в работе
      r.trail = [
        ...(r.trail ?? []),
        { at: now, byId: by.id, byName: by.name, byRole: by.role, from: "new" as ReportStatus, to: "in_review" as ReportStatus },
      ];
      r.status = "in_review";
      r.inReviewBy = by.name;
      r.inReviewAt = now;
      r.updatedAt = now;
    } else if (action === "reopen") {
      if (!done) return NextResponse.json({ ok: true, report: publicReport(r) });
      r.trail = [
        ...(r.trail ?? []),
        { at: now, byId: by.id, byName: by.name, byRole: by.role, from: r.status as ReportStatus, to: "in_review" as ReportStatus, note: "Возвращена в работу" },
      ];
      r.status = "in_review";
      r.inReviewBy = by.name;
      r.inReviewAt = now;
      r.updatedAt = now;
      // сведения о прошлом рассмотрении остаются в trail; в карточке «Текущие» они не нужны
      r.decision = undefined;
      r.decisionNote = undefined;
      r.handledAt = undefined;
      r.handledById = undefined;
      r.handledByRole = undefined;
      r.handledBy = undefined;
      r.closedWithReportId = undefined;
    } else {
      const d = decision as ReportDecision;
      if (done) return NextResponse.json({ error: "Жалоба уже рассмотрена", report: publicReport(r) }, { status: 409 });
      if (!decisionsForTarget(r.targetType).includes(d)) return bad("Это решение не подходит для данной жалобы");

      if (d === "book_hidden" || d === "book_deleted") {
        // скрытие и удаление выполняются отдельным запросом (с причиной), здесь проверяем, что оно действительно сделано
        const book = await getBook(r.targetId, { includeHidden: true, includeDeleted: true });
        const ok = !book || book.deleted || (d === "book_hidden" && isHiddenNow(book));
        if (!ok) return bad(d === "book_hidden" ? "Сначала скройте книгу" : "Сначала удалите книгу");
      }
      if (d === "review_deleted") {
        // персонал удаляет отзыв по жалобе; если отзыв уже удалён — это не ошибка
        reviewAuthorId = (await getReview(r.targetId))?.authorId;
        await removeReview(r.targetId, by.id, true);
      }

      applyDecision(r, d, by, note);
    }

    const saved = await saveReport(r);
    if (!saved) continue; // жалобу успели изменить — перечитываем

    // побочные действия — только после успешного сохранения
    if (action === "take") {
      await notifyReporterInReview(saved);
    } else if (action === "resolve") {
      await notifyReporterDecided(saved);
      const d = decision as ReportDecision;
      if (d === "review_deleted" && reviewAuthorId && reviewAuthorId !== saved.reporterId) await notifyReviewRemoved(reviewAuthorId, saved);

      // действие над объектом закрывает и остальные жалобы на него — каждая со своей записью в истории
      if (d === "book_hidden" || d === "book_deleted" || d === "review_deleted") {
        for (const other of (await listReports()).map(normalize)) {
          if (other.id === saved.id || other.targetType !== saved.targetType || other.targetId !== saved.targetId) continue;
          if (isHistoryStatus(other.status)) continue;
          applyDecision(other, d, by, note, saved.id);
          const closed = await saveReport(other);
          if (closed) await notifyReporterDecided(closed);
        }
      }
    }
    return NextResponse.json({ ok: true, report: publicReport(saved) });
  }
  return NextResponse.json({ error: "Жалоба только что была изменена другим сотрудником. Обновите страницу." }, { status: 409 });
}
