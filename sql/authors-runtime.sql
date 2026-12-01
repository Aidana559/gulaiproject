-- Авторы: поиск/создание, привязка к книгам, кэш, ручное редактирование, варианты имён.
-- Схема данных (по scripts/migrate-authors.mjs):
--   authors(id = нормализованный ключ имени, name, description, biography, photo_url, born, died,
--           birthplace, source_url, updated_at, legacy_data)
--   author_cache(key, status, info, version, fetched_at)     — то, что нашли в Wikipedia/OpenLibrary
--   author_aliases(id, author_id, alias)                     — варианты имени
--   book_authors(book_id, author_id)
-- Ручные правки администратора хранятся в authors.legacy_data->'manual' и всегда сильнее кэша;
-- итоговый профиль (кэш + ручные правки) дублируется в колонки authors.*.
begin;

create or replace function public.kitapta_author_key(p text) returns text
language sql immutable as $$
  select regexp_replace(replace(lower(btrim(coalesce(p, ''))), 'ё', 'е'), '\s+', ' ', 'g')
$$;

-- legacy_data->'manual' бывает JSON null (так записала миграция) — приводим к объекту.
create or replace function public.kitapta_author_manual(p_legacy jsonb) returns jsonb
language sql immutable as $$
  select case when jsonb_typeof(p_legacy -> 'manual') = 'object' then p_legacy -> 'manual' else '{}'::jsonb end
$$;

-- «А, Б и В» -> {А,Б,В}; «Фамилия, Имя» (две части по одному слову) остаётся одним автором.
-- Повторяет splitAuthors() из lib/author-info.ts.
create or replace function public.kitapta_split_authors(p text) returns text[]
language plpgsql immutable as $$
declare parts text[];
begin
  select coalesce(array_agg(x), '{}') into parts
  from (
    select btrim(x) as x
    from unnest(regexp_split_to_array(coalesce(p, ''), '\s*(?:[,;&]|\s+и\s+|\s+and\s+)\s*', 'i')) as x
  ) s
  where char_length(x) > 1;
  if cardinality(parts) = 2 and not parts[1] ~ '\s' and not parts[2] ~ '\s' then
    return array[btrim(p)];
  end if;
  if cardinality(parts) = 0 then
    return case when btrim(coalesce(p, '')) = '' then '{}'::text[] else array[btrim(p)] end;
  end if;
  return parts;
end;
$$;

-- Находит автора по имени: id = ключ → вариант имени → имя в карточке → прежний runtime-id.
-- p_create = true: если не нашли — создаёт запись (id = ключ) и вариант имени.
create or replace function public.kitapta_resolve_author(p_name text, p_create boolean default true) returns text
language plpgsql security invoker set search_path = public as $$
declare
  k text := kitapta_author_key(p_name);
  v_id text;
begin
  if k = '' then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended('author:' || k, 719204));

  select id into v_id from authors where id = k;
  if v_id is null then
    select author_id into v_id from author_aliases where kitapta_author_key(alias) = k order by author_id limit 1;
  end if;
  if v_id is null then
    select id into v_id from authors where kitapta_author_key(name) = k order by (id like 'runtime-%'), id limit 1;
  end if;
  if v_id is null and p_create then
    insert into authors (id, name, updated_at) values (k, btrim(p_name), now()) on conflict (id) do nothing;
    insert into author_aliases (author_id, alias) values (k, k) on conflict do nothing;
    v_id := k;
  end if;
  return v_id;
end;
$$;

-- Привязка книги к авторам (поле books.author может содержать нескольких).
create or replace function public.kitapta_link_book_authors(p_book_id text, p_author text) returns void
language plpgsql security invoker set search_path = public as $$
declare n text; aid text;
begin
  delete from book_authors where book_id = p_book_id;
  foreach n in array kitapta_split_authors(p_author) loop
    aid := kitapta_resolve_author(n, true);
    if aid is not null then
      insert into book_authors (book_id, author_id) values (p_book_id, aid) on conflict do nothing;
    end if;
  end loop;
end;
$$;

-- Разовое восстановление связей для книг, у которых их нет. Ничего не удаляет.
-- Запуск вручную:  select public.kitapta_backfill_book_authors();
create or replace function public.kitapta_backfill_book_authors() returns integer
language plpgsql security invoker set search_path = public as $$
declare b record; n integer := 0;
begin
  for b in
    select id, author from books
    where btrim(coalesce(author, '')) <> '' and not exists (select 1 from book_authors ba where ba.book_id = books.id)
  loop
    perform kitapta_link_book_authors(b.id, b.author);
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- Итоговый профиль = ручные правки поверх кэша.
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
    description = coalesce(nullif(m ->> 'description', ''), nullif(i ->> 'description', '')),
    biography   = coalesce(nullif(m ->> 'extract', ''),     nullif(i ->> 'extract', '')),
    photo_url   = coalesce(nullif(m ->> 'photo', ''),       nullif(i ->> 'photo', '')),
    born        = coalesce(nullif(m ->> 'born', ''),        nullif(i ->> 'born', '')),
    died        = coalesce(nullif(m ->> 'died', ''),        nullif(i ->> 'died', '')),
    birthplace  = coalesce(nullif(m ->> 'birthPlace', ''),  nullif(i ->> 'birthPlace', '')),
    source_url  = coalesce(nullif(m ->> 'url', ''),         nullif(i ->> 'url', '')),
    updated_at  = now()
  where id = p_author_id;
end;
$$;

-- Всё об авторе одним вызовом: карточка, ручные правки, кэш, варианты имён.
create or replace function public.kitapta_author_get(p_name text) returns jsonb
language plpgsql stable security invoker set search_path = public as $$
declare
  k text := kitapta_author_key(p_name);
  v_id text;
  a authors%rowtype;
  c author_cache%rowtype;
begin
  select id into v_id from authors where id = k;
  if v_id is null then
    select author_id into v_id from author_aliases where kitapta_author_key(alias) = k order by author_id limit 1;
  end if;
  if v_id is null then
    select id into v_id from authors where kitapta_author_key(name) = k order by (id like 'runtime-%'), id limit 1;
  end if;
  if v_id is not null then select * into a from authors where id = v_id; end if;
  select * into c from author_cache where key = k;
  return jsonb_build_object(
    'key', k,
    'authorId', v_id,
    'manual', kitapta_author_manual(a.legacy_data),
    'cache', case when c.key is null then null else jsonb_build_object(
        'status', c.status, 'info', c.info, 'version', c.version, 'fetchedAt', c.fetched_at) end,
    'aliases', coalesce((select jsonb_agg(al.alias order by al.alias) from author_aliases al
                          where al.author_id = v_id and al.alias <> v_id), '[]'::jsonb)
  );
end;
$$;

-- Все авторы для админ-панели: карточка + ручные правки + кэш + варианты имён.
create or replace function public.kitapta_author_records() returns jsonb
language sql stable security invoker set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'key', case when a.id like 'runtime-%' then kitapta_author_key(a.name) else a.id end,
    'authorId', a.id,
    'manual', kitapta_author_manual(a.legacy_data),
    'cache', (select jsonb_build_object('status', c.status, 'info', c.info, 'version', c.version, 'fetchedAt', c.fetched_at)
                from author_cache c
               where c.key = case when a.id like 'runtime-%' then kitapta_author_key(a.name) else a.id end),
    'aliases', coalesce((select jsonb_agg(al.alias order by al.alias) from author_aliases al
                          where al.author_id = a.id and al.alias <> a.id), '[]'::jsonb)
  )), '[]'::jsonb)
  from authors a
$$;

-- Запись результата поиска во внешних источниках (кэш). Старый info не затирается, если новый пустой.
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

  select id into v_id from authors where id = p_key;
  if v_id is null then
    select author_id into v_id from author_aliases where kitapta_author_key(alias) = p_key order by author_id limit 1;
  end if;
  if v_id is null then
    select id into v_id from authors where kitapta_author_key(name) = p_key order by (id like 'runtime-%'), id limit 1;
  end if;
  if v_id is not null then perform kitapta_author_apply(v_id, p_key); end if;
end;
$$;

-- Ручное редактирование (только админ — проверяется в API). Пустое значение очищает поле.
create or replace function public.kitapta_author_save(p_name text, p_manual jsonb, p_aliases text[]) returns void
language plpgsql security invoker set search_path = public as $$
declare
  k text := kitapta_author_key(p_name);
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

  delete from author_aliases where author_id = v_id and alias <> v_id;
  foreach al in array coalesce(p_aliases, '{}') loop
    al := btrim(al);
    if al <> '' and kitapta_author_key(al) <> kitapta_author_key(v_id) then
      insert into author_aliases (author_id, alias) values (v_id, al) on conflict do nothing;
    end if;
  end loop;

  perform kitapta_author_apply(v_id, k);
end;
$$;

-- kitapta_save_book: та же функция, что в sql/catalog-runtime.sql, но привязка авторов
-- теперь разбирает «А, Б и В» на отдельных авторов и находит существующих по ключу/варианту имени,
-- а не создаёт дубликат runtime-<md5> для каждого написания.
create or replace function public.kitapta_save_book(p_id text, p_values jsonb, p_create boolean, p_genres text[])
returns text language plpgsql security invoker set search_path = public as $$
declare
  k text;
  cols text;
  vals text;
  assignments text;
  gid text;
  g text;
  allowed constant text[] := array['title','author','category_key','owner_id','owner_name','description','isbn','google_id','cover_url','gradient','city','campus','year','pages','condition','status','views','reviewed','hidden','deleted','owner_hidden','owner_hidden_at','hidden_until','hidden_reason','hidden_at','hidden_by','deleted_at','deleted_reason','deleted_by','moderation_note','created_at','updated_at'];
begin
  for k in select jsonb_object_keys(p_values) loop
    if not k = any(allowed) then raise exception 'Invalid field: %', k; end if;
  end loop;
  if p_create then
    perform pg_advisory_xact_lock(719201);
    select greatest(p_id::bigint, coalesce(max(n)+1,1001))::text into p_id from (
      select id::bigint n from books where id ~ '^[0-9]{1,15}$'
      union all select legacy_book_id::bigint from bookings where legacy_book_id ~ '^[0-9]{1,15}$'
      union all select legacy_book_id::bigint from transactions where legacy_book_id ~ '^[0-9]{1,15}$'
      union all select book_id::bigint from moderation_logs where book_id ~ '^[0-9]{1,15}$'
      union all select legacy_book_id::bigint from reports where legacy_book_id ~ '^[0-9]{1,15}$'
      union all select target_id::bigint from reviews where target_type='book' and target_id ~ '^[0-9]{1,15}$'
    ) refs;
    p_values := p_values || jsonb_build_object('id',p_id);
    select string_agg(format('%I',x),','), string_agg(format('r.%I',x),',') into cols,vals from jsonb_object_keys(p_values) x;
    execute format('insert into public.books (%s) select %s from jsonb_populate_record(null::public.books,$1) r',cols,vals) using p_values;
  else
    perform 1 from books where id=p_id for update;
    if not found then raise exception 'Book not found'; end if;
    if p_values ? 'owner_id' then raise exception 'Owner changes not supported'; end if;
    select string_agg(format('%I = r.%I',x,x),',') into assignments from jsonb_object_keys(p_values) x;
    if assignments is not null then
      execute format('update public.books b set %s from jsonb_populate_record(null::public.books,$1) r where b.id=$2',assignments) using p_values,p_id;
    end if;
  end if;
  if p_genres is not null then
    delete from book_genres where book_id=p_id;
    foreach g in array p_genres loop
      select id into gid from genres where lower(name)=lower(g) limit 1;
      if gid is null then raise exception 'Unknown genre: %',g; end if;
      insert into book_genres(book_id,genre_id) values(p_id,gid) on conflict do nothing;
    end loop;
    update books set legacy_data=coalesce(legacy_data,'{}'::jsonb)||jsonb_build_object('runtime_genres',to_jsonb(p_genres)) where id=p_id;
  end if;
  if p_values ? 'author' then
    perform kitapta_link_book_authors(p_id, p_values->>'author');
  end if;
  return p_id;
end;
$$;

revoke all on function public.kitapta_author_manual(jsonb) from public, anon, authenticated;
grant execute on function public.kitapta_author_manual(jsonb) to service_role;
revoke all on function public.kitapta_resolve_author(text, boolean) from public, anon, authenticated;
revoke all on function public.kitapta_link_book_authors(text, text) from public, anon, authenticated;
revoke all on function public.kitapta_backfill_book_authors() from public, anon, authenticated;
revoke all on function public.kitapta_author_apply(text, text) from public, anon, authenticated;
revoke all on function public.kitapta_author_get(text) from public, anon, authenticated;
revoke all on function public.kitapta_author_records() from public, anon, authenticated;
revoke all on function public.kitapta_author_cache_save(text, text, jsonb, int, timestamptz) from public, anon, authenticated;
revoke all on function public.kitapta_author_save(text, jsonb, text[]) from public, anon, authenticated;
revoke all on function public.kitapta_save_book(text, jsonb, boolean, text[]) from public, anon, authenticated;
grant execute on function public.kitapta_resolve_author(text, boolean) to service_role;
grant execute on function public.kitapta_link_book_authors(text, text) to service_role;
grant execute on function public.kitapta_backfill_book_authors() to service_role;
grant execute on function public.kitapta_author_apply(text, text) to service_role;
grant execute on function public.kitapta_author_get(text) to service_role;
grant execute on function public.kitapta_author_records() to service_role;
grant execute on function public.kitapta_author_cache_save(text, text, jsonb, int, timestamptz) to service_role;
grant execute on function public.kitapta_author_save(text, jsonb, text[]) to service_role;
grant execute on function public.kitapta_save_book(text, jsonb, boolean, text[]) to service_role;

commit;
