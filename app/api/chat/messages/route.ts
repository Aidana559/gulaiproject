import { NextResponse } from "next/server";
import { chatErrorResponse, getMessages, markRead, requireChatActor, sendMessage } from "@/lib/chat-server";

const noStore = { "Cache-Control": "no-store" };

/** История одного диалога: ?chat=<id пары>&limit=300. Только для участника диалога. */
export async function GET(req: Request) {
  try {
    const me = await requireChatActor();
    const url = new URL(req.url);
    const limit = Number(url.searchParams.get("limit")) || undefined;
    return NextResponse.json({ messages: await getMessages(me, url.searchParams.get("chat"), limit) }, { headers: noStore });
  } catch (e) {
    return chatErrorResponse(e);
  }
}

/** Отправить сообщение: { chat, text, id? }. Автор — текущий пользователь; id — необязательный клиентский (защита от дублей). */
export async function POST(req: Request) {
  try {
    const me = await requireChatActor();
    const body = await req.json().catch(() => ({}));
    const message = await sendMessage(me, body?.chat, body?.text, body?.id);
    return NextResponse.json({ message }, { headers: noStore });
  } catch (e) {
    return chatErrorResponse(e);
  }
}

/** Отметить сообщения собеседника в диалоге прочитанными: { chat }. */
export async function PATCH(req: Request) {
  try {
    const me = await requireChatActor();
    const body = await req.json().catch(() => ({}));
    const marked = await markRead(me, body?.chat);
    return NextResponse.json({ ok: true, marked }, { headers: noStore });
  } catch (e) {
    return chatErrorResponse(e);
  }
}
