-- Отзывы и рейтинги (target_type = 'book' | 'user').
-- Колонки, которых не хватает таблице reviews, добавляются как необязательные (ничего не удаляется и не меняется).
begin;

alter table public.reviews add column if not exists target_type text;
alter table public.reviews add column if not exists target_id text;
alter table public.reviews add column if not exists author_id text;
alter table public.reviews add column if not exists author_name text;
alter table public.reviews add column if not exists rating integer;
alter table public.reviews add column if not exists text text;
alter table public.reviews add column if not exists created_at timestamptz default now();
alter table public.reviews add column if not exists updated_at timestamptz;

-- Оценка 1..5
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'reviews_rating_range' and conrelid = 'public.reviews'::regclass) then
    alter table public.reviews add constraint reviews_rating_range check (rating between 1 and 5) not valid;
  end if;
end $$;

-- Один отзыв автора на один объект (книгу / пользователя). Повторная отправка = редактирование.
-- Если индекс не создаётся — в таблице уже есть дубликаты (автор, объект).
create unique index if not exists reviews_one_per_author_target
  on public.reviews (target_type, target_id, author_id);
create index if not exists reviews_target_idx on public.reviews (target_type, target_id, created_at desc);

-- Добавить или изменить свой отзыв. Возвращает строку отзыва.
create or replace function public.kitapta_review_upsert(
  p_type text, p_target_id text, p_author_id text, p_author_name text, p_rating int, p_text text
) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare r record;
begin
  if p_type not in ('book', 'user') then raise exception 'Invalid target type'; end if;
  if p_rating is null or p_rating < 1 or p_rating > 5 then raise exception 'Invalid rating'; end if;
  insert into reviews (id, target_type, target_id, author_id, author_name, rating, text, created_at, updated_at)
  values (gen_random_uuid(), p_type, p_target_id, p_author_id, p_author_name, p_rating, p_text, now(), now())
  on conflict (target_type, target_id, author_id) do update set
    author_name = excluded.author_name,
    rating = excluded.rating,
    text = excluded.text,
    created_at = now(),
    updated_at = now()
  returning * into r;
  return to_jsonb(r);
end;
$$;

-- Удаление: автор отзыва или персонал. Возвращает 'deleted' | 'not_found' | 'forbidden'.
create or replace function public.kitapta_review_delete(p_id text, p_actor_id text, p_is_staff boolean) returns text
language plpgsql security invoker set search_path = public as $$
declare r record;
begin
  select id, author_id into r from reviews where id::text = p_id for update;
  if not found then return 'not_found'; end if;
  if r.author_id is distinct from p_actor_id and not p_is_staff then return 'forbidden'; end if;
  delete from reviews where id::text = p_id;
  return 'deleted';
end;
$$;

-- Рейтинг объекта: число отзывов и среднее.
create or replace function public.kitapta_review_summary(p_type text, p_target_id text) returns jsonb
language sql stable security invoker set search_path = public as $$
  select jsonb_build_object('count', count(*), 'average', coalesce(avg(rating)::float8, 0))
  from reviews where target_type = p_type and target_id = p_target_id
$$;

revoke all on function public.kitapta_review_upsert(text, text, text, text, int, text) from public, anon, authenticated;
revoke all on function public.kitapta_review_delete(text, text, boolean) from public, anon, authenticated;
revoke all on function public.kitapta_review_summary(text, text) from public, anon, authenticated;
grant execute on function public.kitapta_review_upsert(text, text, text, text, int, text) to service_role;
grant execute on function public.kitapta_review_delete(text, text, boolean) to service_role;
grant execute on function public.kitapta_review_summary(text, text) to service_role;

commit;
