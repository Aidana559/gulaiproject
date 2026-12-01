import "server-only";
import { supabase } from "./supabase-server";
import type { Review } from "./types";

type Row = Record<string, any>;

const toReview = (r: Row): Review => ({
  id: String(r.id),
  targetType: r.target_type,
  targetId: String(r.target_id),
  authorId: String(r.author_id),
  authorName: r.author_name ?? "",
  rating: Number(r.rating),
  text: r.text ?? "",
  createdAt: new Date(r.created_at).toISOString(),
});

export type ReviewSummary = { count: number; average: number };

/** Рейтинг объекта (книги или пользователя): считается в БД одним запросом. */
export async function reviewSummary(targetType: "book" | "user", targetId: string): Promise<ReviewSummary> {
  const { data, error } = await supabase.rpc("kitapta_review_summary", { p_type: targetType, p_target_id: targetId });
  if (error) throw new Error(error.message);
  return { count: Number(data?.count ?? 0), average: Number(data?.average ?? 0) };
}

export async function listReviews(targetType: string, targetId: string): Promise<Review[]> {
  const { data, error } = await supabase
    .from("reviews").select("*")
    .eq("target_type", targetType).eq("target_id", targetId)
    .order("created_at", { ascending: false }).order("id");
  if (error) throw new Error(error.message);
  return (data ?? []).map(toReview);
}

export async function getReview(id: string): Promise<Review | null> {
  const { data, error } = await supabase.from("reviews").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toReview(data) : null;
}

export async function getReviewsByIds(ids: string[]): Promise<Review[]> {
  const unique = [...new Set(ids)];
  const out: Review[] = [];
  for (let i = 0; i < unique.length; i += 200) {
    const { data, error } = await supabase.from("reviews").select("*").in("id", unique.slice(i, i + 200));
    if (error) throw new Error(error.message);
    out.push(...(data ?? []).map(toReview));
  }
  return out;
}

/** Добавить отзыв или изменить свой прежний (один отзыв автора на объект — уникальный индекс в БД). */
export async function saveReview(input: {
  targetType: "book" | "user"; targetId: string; authorId: string; authorName: string; rating: number; text: string;
}): Promise<Review> {
  const { data, error } = await supabase.rpc("kitapta_review_upsert", {
    p_type: input.targetType, p_target_id: input.targetId, p_author_id: input.authorId,
    p_author_name: input.authorName, p_rating: input.rating, p_text: input.text,
  });
  if (error) throw new Error(error.message);
  return toReview(data as Row);
}

/** Удаляет отзыв, если актёр — его автор или персонал. */
export async function removeReview(id: string, actorId: string, isStaff: boolean): Promise<"deleted" | "not_found" | "forbidden"> {
  const { data, error } = await supabase.rpc("kitapta_review_delete", { p_id: id, p_actor_id: actorId, p_is_staff: isStaff });
  if (error) throw new Error(error.message);
  return data as "deleted" | "not_found" | "forbidden";
}

/** Отзывы удалённой автором книги. */
export async function deleteBookReviews(bookId: string): Promise<void> {
  const { error } = await supabase.from("reviews").delete().eq("target_type", "book").eq("target_id", bookId);
  if (error) throw new Error(error.message);
}
