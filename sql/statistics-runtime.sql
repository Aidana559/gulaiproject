

create or replace function public.kitapta_stats_rank(
  p_from timestamptz,
  p_to timestamptz
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_categories jsonb;
  v_authors jsonb;
  v_popular jsonb;
  v_owners int;
  v_borrowers int;
  v_moderation jsonb;
begin
  select coalesce(jsonb_agg(x order by cnt desc, label), '[]'::jsonb)
  into v_categories
  from (
    select coalesce(c.label, b.category_key, 'Без категории') as label, count(*)::int as cnt
    from books b
    left join categories c on c.key = b.category_key
    where b.created_at >= p_from and b.created_at < p_to
    group by 1
    order by cnt desc, label
    limit 10
  ) x;

  select coalesce(jsonb_agg(x order by cnt desc, label), '[]'::jsonb)
  into v_authors
  from (
    select coalesce(nullif(btrim(author), ''), 'Не указан') as label, count(*)::int as cnt
    from books
    where created_at >= p_from and created_at < p_to
    group by 1
    order by cnt desc, label
    limit 10
  ) x;

  select coalesce(jsonb_agg(x order by cnt desc, label), '[]'::jsonb)
  into v_popular
  from (
    select coalesce(nullif(btrim(book_title), ''), 'Без названия') as label, count(*)::int as cnt
    from bookings
    where created_at >= p_from and created_at < p_to
    group by 1
    order by cnt desc, label
    limit 10
  ) x;

  select count(distinct owner_id)::int into v_owners
  from books
  where created_at >= p_from and created_at < p_to and owner_id is not null;

  select count(distinct user_id)::int into v_borrowers
  from bookings
  where created_at >= p_from and created_at < p_to and user_id is not null;

  select coalesce(jsonb_agg(x order by cnt desc, label), '[]'::jsonb)
  into v_moderation
  from (
    select coalesce(action, '?') as label, count(*)::int as cnt
    from moderation_logs
    where created_at >= p_from and created_at < p_to
    group by 1
    order by cnt desc, label
    limit 20
  ) x;

  return jsonb_build_object(
    'categories', v_categories,
    'authors', v_authors,
    'popular', v_popular,
    'owners', v_owners,
    'borrowers', v_borrowers,
    'moderation', v_moderation
  );
end;
$$;

create or replace function public.kitapta_stats_series(
  p_table text,
  p_from timestamptz,
  p_to timestamptz
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_days jsonb := '{}'::jsonb;
  r record;
begin
  if p_table not in ('users', 'books', 'bookings') then
    raise exception 'unsupported table';
  end if;

  for r in execute format(
    'select (created_at + interval ''5 hours'')::date as d, count(*)::int as c
     from %I
     where created_at >= $1 and created_at < $2
     group by 1
     order by 1',
    p_table
  ) using p_from, p_to
  loop
    v_days := v_days || jsonb_build_object(to_char(r.d, 'YYYY-MM-DD'), r.c);
  end loop;

  return v_days;
end;
$$;


create index if not exists books_created_at_idx on public.books (created_at desc);
create index if not exists books_category_created_idx on public.books (category_key, created_at desc);
create index if not exists bookings_created_at_idx on public.bookings (created_at desc);
create index if not exists bookings_status_created_idx on public.bookings (status, created_at desc);
create index if not exists users_created_at_idx on public.users (created_at desc);
create index if not exists moderation_logs_created_idx on public.moderation_logs (created_at desc);
create index if not exists reports_handled_at_idx on public.reports (handled_at desc) where handled_at is not null;
create index if not exists reviews_created_at_idx on public.reviews (created_at desc);
create index if not exists messages_created_at_idx on public.messages (created_at desc);
create index if not exists author_cache_fetched_idx on public.author_cache (fetched_at desc);
