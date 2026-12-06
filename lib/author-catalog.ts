import "server-only";
import { supabase } from "@/lib/supabase-server";
import { getAllBooks } from "@/lib/books-store";

export async function authorCatalog() {
  const books = await getAllBooks({includeHidden:true});
  const authors = [];
  for (let offset=0;;offset+=500) {
    const result = await supabase.from("authors").select("id,name,description,biography,photo_url,born,died,birthplace,source_url,merged_into").order("id").range(offset,offset+499);
    if (result.error) throw new Error(result.error.message);
    authors.push(...(result.data ?? []));
    if (!result.data || result.data.length<500) break;
  }
  const ids = new Set(books.map(b => String(b.id)));
  const links = new Map<string, Set<string>>();
  for (let offset=0;;offset+=500) {
    const {data,error} = await supabase.from("book_authors").select("book_id,author_id").order("book_id").order("author_id").range(offset,offset+499);
    if(error) throw new Error(error.message);
    for(const link of data ?? []) {
      if(!ids.has(link.book_id)) continue;
      const set=links.get(link.author_id) ?? new Set<string>(); set.add(link.book_id); links.set(link.author_id,set);
    }
    if(!data || data.length<500) break;
  }
  const aliases = new Map<string,string[]>();
  for(let offset=0;;offset+=500) {
    const {data,error}=await supabase.from("author_aliases").select("id,author_id,alias").order("id").range(offset,offset+499);
    if(error) throw new Error(error.message);
    for(const a of data ?? []) { const list=aliases.get(a.author_id) ?? []; if(a.alias!==a.author_id && !/^runtime-[a-f0-9]+$/i.test(a.alias)) list.push(a.alias); aliases.set(a.author_id,list); }
    if(!data || data.length<500) break;
  }
  return authors.filter(a=>!a.merged_into).map(a=>({id:a.id,name:a.name,count:links.get(a.id)?.size??0,aliases:aliases.get(a.id)??[],info:{description:a.description??"",extract:a.biography??"",photo:a.photo_url??"",born:a.born??"",died:a.died??"",birthPlace:a.birthplace??"",url:a.source_url??""}}));
}
export async function resolveAuthor(name:string) {
  const {data,error}=await supabase.rpc("kitapta_resolve_author",{p_name:name,p_create:false});
  if(error) throw new Error(error.message);
  if(!data) return null;
  const result=await supabase.from("authors").select("id,name").eq("id",data).single();
  if(result.error) throw new Error(result.error.message);
  return result.data;
}
export async function authorBookIds(id:string) {
  const ids:string[]=[];
  for(let offset=0;;offset+=500) {
    const {data,error}=await supabase.from("book_authors").select("book_id").eq("author_id",id).order("book_id").range(offset,offset+499);
    if(error) throw new Error(error.message);
    ids.push(...(data??[]).map(r=>r.book_id));
    if(!data||data.length<500) return ids;
  }
}
