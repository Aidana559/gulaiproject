import { NextResponse } from "next/server";
import { getBook } from "@/lib/books-store";
import { listReviews, removeReview, reviewSummary, saveReview } from "@/lib/reviews-store";
import {
  bad, forbidden, getActor, isOwner, isStaff, unauthorized,
} from "@/lib/server-auth";

export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const type = sp.get("targetType");
  const id = sp.get("targetId");
  if ((type !== "book" && type !== "user") || !id) return NextResponse.json({ reviews: [], average: 0, count: 0 });
  const [reviews, { average, count }] = await Promise.all([listReviews(type, id), reviewSummary(type, id)]);
  return NextResponse.json({ reviews, average, count });
}

export async function POST(req: Request) {
  const actor = await getActor(req);
  if (!actor) return unauthorized();
  const body = await req.json().catch(() => null);
  if (!body) return bad("Неверные данные");
  const { targetType, targetId, rating, text } = body;

  if (targetType !== "book" && targetType !== "user") return bad("Неверный тип");
  const r = Number(rating);
  if (!Number.isInteger(r) || r < 1 || r > 5) return bad("Оценка от 1 до 5");
  const clean = String(text ?? "").trim().slice(0, 1000);
  const tid = String(targetId);

  // targetId пользователя может быть id или именем владельца (если в книгах нет ownerId)
  if (targetType === "user" && (tid === String(actor.id) || tid === actor.name))
    return bad("Нельзя оценить себя");
  if (targetType === "book") {
    const book = await getBook(tid);
    if (!book || book.deleted) return bad("Книга не найдена");
    if (isOwner(book, actor)) return bad("Нельзя оценить свою книгу");
    if (!clean) return bad("Напишите текст отзыва");
  }

  // Повторный отзыв того же автора на тот же объект обновляет прежний (уникальный индекс + upsert в БД)
  try {
    await saveReview({
      targetType, targetId: tid, authorId: String(actor.id), authorName: actor.name, rating: r, text: clean,
    });
  } catch (e) {
    return bad(e instanceof Error ? e.message : "Не удалось сохранить отзыв");
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: Request) {
  const actor = await getActor(req);
  if (!actor) return unauthorized();
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Не найдено" }, { status: 404 });
  // удалить может автор отзыва или персонал (проверка внутри БД-функции)
  const result = await removeReview(id, String(actor.id), isStaff(actor));
  if (result === "not_found") return NextResponse.json({ error: "Не найдено" }, { status: 404 });
  if (result === "forbidden") return forbidden();
  return NextResponse.json({ ok: true });
}
