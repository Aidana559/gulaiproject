import { NextResponse } from "next/server";
import { chatErrorResponse, importLocalChats, requireChatActor } from "@/lib/chat-server";

/**
 * Разовый перенос переписки из localStorage браузера в Supabase: { chats: [...] }.
 * Принимаются только диалоги текущего пользователя и только его собственные сообщения.
 */
export async function POST(req: Request) {
  try {
    const me = await requireChatActor();
    const body = await req.json().catch(() => ({}));
    const r = await importLocalChats(me, body?.chats);
    return NextResponse.json({ ok: true, ...r }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return chatErrorResponse(e);
  }
}
