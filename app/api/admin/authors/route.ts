import { NextResponse } from "next/server";
import { getActor, unauthorized, forbidden, bad } from "@/lib/server-auth";
import { authorCatalog } from "@/lib/author-catalog";
import { getAuthorInfo, saveAuthorRecord, type AuthorInfo } from "@/lib/author-info";
export async function GET(req:Request) {
 try {
 const actor=await getActor(req); if(!actor)return unauthorized(); if(actor.role!=="admin")return forbidden();
 const rows=await authorCatalog();
 const id=new URL(req.url).searchParams.get("id");
 if(id===null)return NextResponse.json({authors:rows});
 const row=rows.find(r=>r.id===id); if(!row)return bad("Автор не найден");
 const info={...row.info,...await getAuthorInfo(row.name, false, row.id)};
 return NextResponse.json({info,aliases:row.aliases});
 } catch(error) { console.error(error); return NextResponse.json({error:"Не удалось загрузить авторов"},{status:500}); }
}
export async function POST(req: Request) {
  const actor = await getActor(req);
  if (!actor) return unauthorized();
  if (actor.role !== "admin") return forbidden();
  const body = await req.json().catch(() => null);
  if (!body || typeof body.id !== "string" || !(await authorCatalog()).some(r=>r.id===body.id)) return bad("Автор не найден");
  if (body.action !== "save" || !body.manual || !Array.isArray(body.aliases)) return bad("Некорректные данные");
  const manual: Partial<AuthorInfo> = {};
  for (const field of ["description", "extract", "born", "died", "birthPlace", "photo", "url"] as const) {
    const value = body.manual[field];
    if (typeof value !== "string" || value.length > 10000) return bad("Некорректное поле");
    if ((field === "photo" || field === "url") && value && !/^https:\/\//i.test(value)) return bad("Нужна HTTPS-ссылка");
    manual[field] = value.trim();
  }
  if (body.aliases.length > 100 || body.aliases.some((a: unknown) => typeof a !== "string" || a.length > 200)) return bad("Некорректные варианты имени");
  try {
    await saveAuthorRecord(body.id, manual, body.aliases.map((a: string) => a.trim()).filter(Boolean));
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Author save failed", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Не удалось сохранить автора" }, { status: 500 });
  }
}
