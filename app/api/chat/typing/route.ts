import { NextResponse } from "next/server";
import { chatErrorResponse, requireChatActor, readTyping, writeTyping } from "@/lib/chat-server";

const headers = { "Cache-Control": "no-store" };

export async function GET(req: Request) {
  try {
    const me = await requireChatActor();
    const typing = await readTyping(me, new URL(req.url).searchParams.get("chat"));
    return NextResponse.json({ typing }, { headers });
  } catch (e) {
    return chatErrorResponse(e);
  }
}

export async function POST(req: Request) {
  try {
    const me = await requireChatActor();
    const body = await req.json();
    if (typeof body?.typing !== "boolean") return NextResponse.json({ error: "Invalid status" }, { status: 400 });
    await writeTyping(me, body.chat, body.typing);
    return NextResponse.json({ ok: true }, { headers });
  } catch (e) {
    return chatErrorResponse(e);
  }
}
