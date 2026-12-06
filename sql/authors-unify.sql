begin;
alter table public.authors add column if not exists merged_into text references public.authors(id);
create table if not exists public.author_merge_history (
 id bigint generated always as identity primary key,
 source_id text not null, target_id text not null,
 snapshot jsonb not null, created_at timestamptz not null default now()
);
alter table public.author_merge_history enable row level security;
revoke all on public.author_merge_history from public, anon, authenticated;
grant select, insert on public.author_merge_history to service_role;
grant usage, select on sequence public.author_merge_history_id_seq to service_role;
create or replace function public.kitapta_author_tokens(p_name text) returns text[]
language sql immutable set search_path=public as $$
 select coalesce(array_agg(t order by t), array[]::text[])
 from regexp_split_to_table(regexp_replace(kitapta_author_key(coalesce(p_name,'')), '[^[:alnum:]]+', ' ', 'g'), ' +') t
 where t <> '';
$$;
create or replace function public.kitapta_author_name_match(a text,b text) returns boolean
language sql immutable set search_path=public as $$
 with names as (select kitapta_author_tokens(a) x, kitapta_author_tokens(b) y),
 pairs as (select x,y from names union all select y,x from names)
 select coalesce(bool_or(cardinality(x)>=2 and cardinality(y)>=2 and (
 x=y or (cardinality(x)=2 and cardinality(y)=3 and x <@ y and not exists(select 1 from unnest(x) t where length(t)<3))
 or (cardinality(x)=3 and cardinality(y)=3 and exists (
 select 1 from generate_subscripts(x,1) i cross join generate_subscripts(y,1) j
 where length(x[i])>=4 and x[i]=y[j]
 and exists(select 1 from generate_subscripts(x,1) k cross join generate_subscripts(y,1) l
 where k<>i and l<>j and (x[k]=y[l] or (least(length(x[k]),length(y[l]))=1 and left(x[k],1)=left(y[l],1)))
 and (x[6-i-k]=y[6-j-l] or (least(length(x[6-i-k]),length(y[6-j-l]))=1 and left(x[6-i-k],1)=left(y[6-j-l],1))))
 )))),false) from pairs;
$$;
create or replace function public.kitapta_author_qid(p_id text) returns text
language sql stable set search_path=public as $$
 select case when count(distinct q)=1 then min(q) end from (
 select substring(c.info->>'wikidataUrl' from '^https://www\.wikidata\.org/wiki/(Q[0-9]+)$') q
 from author_cache c join authors a on a.id=p_id
 where c.key=a.id or (c.key=kitapta_author_key(a.name) and not exists(select 1 from authors other where other.id<>a.id and other.merged_into is null and kitapta_author_key(other.name)=c.key))
 union all select substring(source_url from '^https://www\.wikidata\.org/wiki/(Q[0-9]+)$') from authors where id=p_id
 ) q;
$$;
create or replace function public.kitapta_resolve_author(p_name text, p_create boolean default true) returns text
language plpgsql security invoker set search_path = public as $$
declare
  k text := kitapta_author_key(p_name);
  v_id text;
begin
  if k = '' then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended('author:' || k, 719204));

  select id into v_id from authors where id = p_name or id = k order by (id=p_name) desc limit 1;
  if v_id is null then
    select case when count(distinct coalesce(a.merged_into,a.id))=1 then min(coalesce(a.merged_into,a.id)) end into v_id from author_aliases al join authors a on a.id=al.author_id where kitapta_author_key(al.alias)=k;
  end if;
  if v_id is null then
    select case when count(*)=1 then min(id) end into v_id from authors where merged_into is null and kitapta_author_key(name)=k;
  end if;
  if v_id is null then
    select case when count(*)=1 then min(id) end into v_id
    from authors where merged_into is null and kitapta_author_name_match(name,p_name);
  end if;
  if v_id is null and p_create then
    insert into authors (id, name, updated_at) values (k, btrim(p_name), now()) on conflict (id) do nothing;
    insert into author_aliases (author_id, alias) values (k, k) on conflict do nothing;
    v_id := k;
  end if;
  select coalesce(merged_into,id) into v_id from authors where id = v_id;
  if p_create and v_id is not null and k <> kitapta_author_key(v_id)
     and not exists(select 1 from author_aliases where author_id=v_id and kitapta_author_key(alias)=k)
     and not exists(select 1 from authors where merged_into is null and id<>v_id and (kitapta_author_key(name)=k or kitapta_author_key(id)=k))
     and not exists(select 1 from author_aliases al join authors a on a.id=al.author_id where a.merged_into is null and a.id<>v_id and kitapta_author_key(al.alias)=k) then
    insert into author_aliases(author_id,alias) values(v_id,btrim(p_name)) on conflict do nothing;
  end if;
  return v_id;
end;
$$;
create or replace function public.kitapta_author_apply(p_author_id text, p_key text) returns void
language plpgsql security invoker set search_path = public as $$
declare m jsonb; i jsonb;
begin
  select kitapta_author_manual(legacy_data) into m from authors where id = p_author_id;
  if not found then return; end if;
  select info into i from author_cache where key = p_key;
  i := coalesce(i, '{}'::jsonb);
  update authors set
    name        = coalesce(nullif(i ->> 'name', ''), name),
    description = coalesce(nullif(m ->> 'description', ''), nullif(i ->> 'description', ''), description),
    biography   = coalesce(nullif(m ->> 'extract', ''),     nullif(i ->> 'extract', ''), biography),
    photo_url   = coalesce(nullif(m ->> 'photo', ''),       nullif(i ->> 'photo', ''), photo_url),
    born        = coalesce(nullif(m ->> 'born', ''),        nullif(i ->> 'born', ''), born),
    died        = coalesce(nullif(m ->> 'died', ''),        nullif(i ->> 'died', ''), died),
    birthplace  = coalesce(nullif(m ->> 'birthPlace', ''),  nullif(i ->> 'birthPlace', ''), birthplace),
    source_url  = coalesce(nullif(m ->> 'url', ''),         nullif(i ->> 'url', ''), source_url),
    updated_at  = now()
  where id = p_author_id;
end;
$$;
create or replace function public.kitapta_author_get(p_name text) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare
  k text := kitapta_author_key(p_name);
  v_id text;
  a authors%rowtype;
  c author_cache%rowtype;
begin
  v_id := kitapta_resolve_author(p_name, false);
  if v_id is not null then select * into a from authors where id = v_id; end if;
  select * into c from author_cache where key in (k, v_id) or key in (select kitapta_author_key(alias) from author_aliases where author_id=v_id) order by (status='ok') desc, (key = v_id) desc, fetched_at desc nulls last limit 1;
  return jsonb_build_object(
    'key', k,
    'authorId', v_id,
    'manual', jsonb_strip_nulls(jsonb_build_object('description',a.description,'extract',a.biography,'photo',a.photo_url,'born',a.born,'died',a.died,'birthPlace',a.birthplace,'url',a.source_url)) || kitapta_author_manual(a.legacy_data),
    'cache', case when c.key is null then null else jsonb_build_object(
        'status', c.status, 'info', c.info, 'version', c.version, 'fetchedAt', c.fetched_at) end,
    'aliases', coalesce((select jsonb_agg(al.alias order by al.alias) from author_aliases al
                          where al.author_id = v_id and al.alias <> v_id), '[]'::jsonb)
  );
end;
$$;
create or replace function public.kitapta_author_cache_save(
  p_key text, p_status text, p_info jsonb, p_version int, p_fetched_at timestamptz
) returns void
language plpgsql security invoker set search_path = public as $$
declare v_id text;
begin
  insert into author_cache (key, status, info, version, fetched_at)
  values (p_key, p_status, p_info, p_version, p_fetched_at)
  on conflict (key) do update set
    status = excluded.status,
    info = coalesce(excluded.info, author_cache.info),
    version = excluded.version,
    fetched_at = excluded.fetched_at;

  v_id := kitapta_resolve_author(p_key, false);
  if v_id is not null then perform kitapta_author_apply(v_id, p_key); end if;
end;
$$;

create or replace function public.kitapta_author_save(p_name text, p_manual jsonb, p_aliases text[]) returns void
language plpgsql security invoker set search_path = public as $$
declare
  k text := p_name;
  v_id text := kitapta_resolve_author(p_name, true);
  merged jsonb;
  al text;
begin
  if v_id is null then raise exception 'Author name is empty'; end if;
  select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) into merged
  from jsonb_each(coalesce((select kitapta_author_manual(legacy_data) from authors where id = v_id), '{}'::jsonb)
                  || coalesce(p_manual, '{}'::jsonb)) e
  where btrim(coalesce(e.value #>> '{}', '')) <> '';

  update authors set legacy_data = coalesce(legacy_data, '{}'::jsonb) || jsonb_build_object('manual', merged)
   where id = v_id;


  foreach al in array coalesce(p_aliases, '{}') loop
    al := btrim(al);
    if al <> '' and kitapta_author_key(al) <> kitapta_author_key(v_id) then
      insert into author_aliases (author_id, alias) values (v_id, al) on conflict do nothing;
    end if;
  end loop;

  perform kitapta_author_apply(v_id, k);
end;
$$;


create or replace function public.check_author_alias_conflict() returns trigger
language plpgsql set search_path = public as $$
declare k text := kitapta_author_key(new.alias);
begin
 perform pg_advisory_xact_lock(hashtextextended('author:' || k, 719204));
 if exists (select 1 from author_aliases al join authors a on a.id=al.author_id where a.merged_into is null and al.author_id<>new.author_id and kitapta_author_key(al.alias)=k)
 or exists (select 1 from authors a where a.merged_into is null and a.id<>new.author_id and (kitapta_author_key(a.name)=k or kitapta_author_key(a.id)=k)) then
 raise exception 'Этот вариант имени уже принадлежит другому автору: %', new.alias;
 end if;
 return new;
end; $$;
drop trigger if exists kitapta_check_author_alias_conflict on public.author_aliases;
create trigger kitapta_check_author_alias_conflict before insert or update of alias,author_id on public.author_aliases for each row execute function public.check_author_alias_conflict();
create or replace function public.kitapta_merge_authors(p_source text,p_target text) returns void
language plpgsql security invoker set search_path=public as $$
declare src authors%rowtype; dst authors%rowtype; al text;
begin
 if p_source=p_target then raise exception 'Выберите другого автора'; end if;
 lock table authors, author_aliases, book_authors in share row exclusive mode;
 select * into src from authors where id=p_source and merged_into is null;
 if not found then raise exception 'Исходный автор не найден'; end if;
 select * into dst from authors where id=p_target and merged_into is null;
 if not found then raise exception 'Основной автор не найден'; end if;
 insert into author_merge_history(source_id,target_id,snapshot) values(p_source,p_target,jsonb_build_object('source',to_jsonb(src),'target',to_jsonb(dst),'aliases',(select jsonb_agg(to_jsonb(a)) from author_aliases a where author_id=p_source),'books',(select jsonb_agg(to_jsonb(b)) from book_authors b where author_id=p_source)));
 update authors set merged_into=p_target where id=p_source or merged_into=p_source;
 insert into book_authors(book_id,author_id) select book_id,p_target from book_authors where author_id=p_source on conflict do nothing;
 delete from book_authors where author_id=p_source;
 for al in select alias from author_aliases where author_id=p_source union select src.id union select src.name where not exists(select 1 from authors where merged_into is null and id<>p_target and kitapta_author_key(name)=kitapta_author_key(src.name)) loop
  if not exists(select 1 from author_aliases where author_id=p_target and kitapta_author_key(alias)=kitapta_author_key(al)) then
   if not exists(select 1 from authors a where a.merged_into is null and a.id<>p_target and (kitapta_author_key(a.name)=kitapta_author_key(al) or kitapta_author_key(a.id)=kitapta_author_key(al))) and not exists(select 1 from author_aliases aa join authors a on a.id=aa.author_id where a.merged_into is null and a.id<>p_target and kitapta_author_key(aa.alias)=kitapta_author_key(al)) then
   insert into author_aliases(author_id,alias) values(p_target,al) on conflict do nothing;
   end if;
  end if;
 end loop;
 update authors set description=coalesce(nullif(dst.description,''),src.description), biography=coalesce(nullif(dst.biography,''),src.biography), photo_url=coalesce(nullif(dst.photo_url,''),src.photo_url), born=coalesce(nullif(dst.born,''),src.born), died=coalesce(nullif(dst.died,''),src.died), birthplace=coalesce(nullif(dst.birthplace,''),src.birthplace), source_url=coalesce(nullif(dst.source_url,''),src.source_url), legacy_data=coalesce(dst.legacy_data,'{}') || jsonb_build_object('manual',kitapta_author_manual(src.legacy_data)||kitapta_author_manual(dst.legacy_data)) where id=p_target;
end; $$;
revoke all on function public.kitapta_merge_authors(text,text) from public,anon,authenticated;
grant execute on function public.kitapta_merge_authors(text,text) to service_role;
create or replace function public.kitapta_author_candidates() returns table(left_id text,right_id text,score integer)
language sql stable set search_path=public as $$
 with active as (
 select a.*, kitapta_author_tokens(a.name) tokens, kitapta_author_qid(a.id) qid,
 (select count(*) from book_authors b where b.author_id=a.id) n
 from authors a where merged_into is null
 ), pairs as (
 select a.id l,b.id r,case
 when a.qid is not null and a.qid=b.qid then 4
 when a.tokens=b.tokens and cardinality(a.tokens)>=2 and (
 exists(select 1 from book_authors x join book_authors y on x.book_id=y.book_id where x.author_id=a.id and y.author_id=b.id)
 or exists(select 1 from author_aliases x join author_aliases y on kitapta_author_key(x.alias)=kitapta_author_key(y.alias) where x.author_id=a.id and y.author_id=b.id)
 or (nullif(a.born,'') is not null and a.born=b.born)
 or (nullif(a.source_url,'') is not null and a.source_url=b.source_url)
 ) then 3
 when a.tokens=b.tokens and cardinality(a.tokens)>=3 and (a.n=0 or b.n=0) then 2
 when a.tokens<>b.tokens and kitapta_author_name_match(a.name,b.name) then 1
 else 0 end strength
 from active a join active b on a.id<b.id
 where (a.qid is null or b.qid is null or a.qid=b.qid)
 and (nullif(btrim(a.born),'') is null or nullif(btrim(b.born),'') is null or btrim(a.born)=btrim(b.born))
 and (nullif(btrim(a.died),'') is null or nullif(btrim(b.died),'') is null or btrim(a.died)=btrim(b.died))
 ) select l,r,strength from pairs where strength>0;
$$;
create or replace function public.kitapta_reconcile_authors() returns integer
language plpgsql security invoker set search_path=public as $$
declare pair record; target text; source text; total integer:=0; changed boolean; rejected text[]:=array[]::text[];
begin
 lock table authors,author_aliases,book_authors in share row exclusive mode;
 loop
 changed:=false;
 for pair in
 with candidates as (select * from kitapta_author_candidates()), degrees as (
 select id,count(*) n from (select left_id id from candidates union all select right_id from candidates) x group by id
 ) select c.* from candidates c join degrees l on l.id=c.left_id join degrees r on r.id=c.right_id
 where (c.score>=3 or (l.n=1 and r.n=1) or (
 c.score in (1,2) and exists (
 select 1 from authors anchor where anchor.id in (c.left_id,c.right_id)
 and cardinality(kitapta_author_tokens(anchor.name))=3
 and not exists(select 1 from unnest(kitapta_author_tokens(anchor.name)) t where length(t)<2)
 and not exists(select 1 from candidates other join authors rival on rival.id=case when other.left_id=anchor.id then other.right_id else other.left_id end
 where anchor.id in (other.left_id,other.right_id) and cardinality(kitapta_author_tokens(rival.name))=3
 and not exists(select 1 from unnest(kitapta_author_tokens(rival.name)) t where length(t)<2)
 and kitapta_author_tokens(rival.name)<>kitapta_author_tokens(anchor.name))
 and not exists(select 1 from candidates other join authors rival on rival.id=case when other.left_id=case when anchor.id=c.left_id then c.right_id else c.left_id end then other.right_id else other.left_id end
 where (case when anchor.id=c.left_id then c.right_id else c.left_id end) in (other.left_id,other.right_id)
 and cardinality(kitapta_author_tokens(rival.name))=3 and not exists(select 1 from unnest(kitapta_author_tokens(rival.name)) t where length(t)<2)
 and kitapta_author_tokens(rival.name)<>kitapta_author_tokens(anchor.name))
 ))) and not ((c.left_id||chr(31)||c.right_id)=any(rejected))
 order by c.score desc,c.left_id,c.right_id
 loop
 select a.id into target from authors a where a.id in (pair.left_id,pair.right_id) order by
 (cardinality(kitapta_author_tokens(a.name))=3 and not exists(select 1 from unnest(kitapta_author_tokens(a.name)) t where length(t)<2)) desc,
 (nullif(a.biography,'') is not null) desc,
 (select count(*) from book_authors b where b.author_id=a.id) desc,
 (a.id like 'runtime-%'), cardinality(kitapta_author_tokens(a.name)) desc, a.id limit 1;
 source:=case when target=pair.left_id then pair.right_id else pair.left_id end;
 begin
 perform kitapta_merge_authors(source,target);
 total:=total+1; changed:=true;
 exception when raise_exception or unique_violation then
 rejected:=array_append(rejected,pair.left_id||chr(31)||pair.right_id);
 raise notice 'Skipped conflicting authors % / %: %',source,target,SQLERRM;
 end;
 if changed then exit; end if;
 end loop;
 exit when not changed;
 end loop;
 return total;
end;
$$;
revoke all on function public.kitapta_author_qid(text), public.kitapta_author_candidates(), public.kitapta_reconcile_authors() from public,anon,authenticated;
grant execute on function public.kitapta_author_qid(text), public.kitapta_author_candidates(), public.kitapta_reconcile_authors() to service_role;
select public.kitapta_reconcile_authors() as merged_count;
commit;
