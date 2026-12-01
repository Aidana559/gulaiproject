import { NextResponse } from "next/server";
import { chatErrorResponse, hideConversations, listConversations, openConversation, requireChatActor } from "@/lib/chat-server";

const noStore = { "Cache-Control": "no-store" };

/** Список диалогов текущего пользователя (с историей). Чужие диалоги сюда не попадают. */
export async function GET() {
  try {
    const me = await requireChatActor();
    return NextResponse.json({ chats: await listConversations(me) }, { headers: noStore });
  } catch (e) {
    return chatErrorResponse(e);
  }
}

/** Создать диалог с пользователем (или найти существующий): { peerId, book? }. Один диалог на пару. */
export async function POST(req: Request) {
  try {
    const me = await requireChatActor();
    const body = await req.json().catch(() => ({}));
    const r = await openConversation(me, String(body?.peerId ?? ""), body?.book);
    return NextResponse.json(r, { headers: noStore });
  } catch (e) {
    return chatErrorResponse(e);
  }
}

/** «Удалить у меня»: { ids: string[] }. История у собеседника остаётся. */
export async function DELETE(req: Request) {
  try {
    const me = await requireChatActor();
    const body = await req.json().catch(() => ({}));
    const n = await hideConversations(me, body?.ids);
    return NextResponse.json({ ok: true, hidden: n }, { headers: noStore });
  } catch (e) {
    return chatErrorResponse(e);
  }
}
