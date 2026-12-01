import { randomUUID } from "node:crypto";
import { supabase } from "@/lib/supabase-server";
import { listUsers } from "@/lib/auth";
import type { ModerationEntry } from "@/lib/moderation-shared";

export type NotificationType = "booking" | "return" | "moderation" | "info";
export type Notification = { id: string; userId: string; type: NotificationType; text: string; href?: string; read: boolean; createdAt: string; key?: string; moderation?: ModerationEntry };
type Item = Pick<Notification, "type" | "text" | "href" | "key" | "moderation">;

export async function notify(userId: string | undefined | null, n: Item) {
  await notifyMany(userId, [n]);
}

export async function notifyMany(userId: string | undefined | null, items: Item[]) {
  if (!userId || !items.length) return;
  const { error } = await supabase.rpc("kitapta_notify", { p_user: String(userId), p_items: items.map(n => ({ ...n, id: randomUUID() })) });
  if (error) console.error("Notification insert failed", error.message);
}

export async function listFor(userId: string): Promise<Notification[]> {
  const result: Notification[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabase.from("notifications").select("*").eq("user_id", String(userId)).order("created_at", { ascending: false }).order("id").range(offset, offset + 499);
    if (error) throw error;
    for (const r of data ?? []) result.push({ id: r.id, userId: r.user_id, type: r.type, text: r.text, href: r.href ?? undefined, read: r.read, createdAt: new Date(r.created_at).toISOString(), key: r.key ?? undefined, moderation: r.moderation ?? undefined });
    if ((data?.length ?? 0) < 500) return result;
  }
}

export async function markRead(userId: string, opts: { id?: string; ids?: string[]; all?: boolean; types?: string[] }) {
  const { error } = await supabase.rpc("kitapta_notification_change", { p_user: String(userId), p_ids: [...(opts.ids ?? []), ...(opts.id ? [opts.id] : [])], p_all: !!opts.all, p_types: opts.types ?? [], p_delete: false });
  if (error) throw error;
}

export async function resolveUserId(o: { ownerId?: string | number | null; ownerName?: string | null }): Promise<string | undefined> {
  if (o.ownerId != null && String(o.ownerId)) return String(o.ownerId);
  if (!o.ownerName) return undefined;
  const users = await listUsers();
  return users.find(u => u.name === o.ownerName)?.id;
}

export async function deleteNotifications(userId: string, opts: { ids?: string[]; allRead?: boolean; types?: string[] }): Promise<number> {
  const { data, error } = await supabase.rpc("kitapta_notification_change", { p_user: String(userId), p_ids: opts.ids ?? [], p_all: !!opts.allRead, p_types: opts.types ?? [], p_delete: true });
  if (error) throw error;
  return Number(data);
}
