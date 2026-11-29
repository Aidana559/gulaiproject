-- Бронирования, выдача/возврат, продление, демо-транзакции.
-- Запускать в Supabase SQL Editor после миграции данных (scripts/migrate-bookings.mjs --apply).
-- Скрипт идемпотентен: его можно запускать повторно.
begin;

-- ───────────────────────── 1. Журнал операций ─────────────────────────
-- Дописывается только в RPC-функциях ниже. Внешнего ключа на bookings нет намеренно:
-- история должна жить, даже если бронь или книга исчезнут.
create table if not exists public.booking_events (
  id bigint generated always as identity primary key,
  booking_id text not null,
  book_id text,
  actor_id text,
  actor_name text,
  actor_role text,
  action text not null,           -- create | cancel | issue | return | extend | hide
  from_status text,
  to_status text,
  due_date date,
  created_at timestamptz not null default now()
);
create index if not exists booking_events_booking_idx on public.booking_events (booking_id, created_at);
create index if not exists booking_events_book_idx on public.booking_events (book_id, created_at);
revoke all on public.booking_events from public, anon, authenticated;

-- ───────────────────── 2. Защита от двойного бронирования ─────────────────────
-- На уровне БД: у одной книги не может быть двух активных броней (reserved / borrowed).
-- Если индекс не создаётся — в bookings уже есть дубликаты активных броней одной книги.
create unique index if not exists bookings_one_active_per_book
  on public.bookings ((coalesce(legacy_book_id, book_id)))
  where status in ('reserved', 'borrowed');

-- ───────────── 3. Исторические брони без книги удалять нельзя ─────────────
create or replace function public.kitapta_protect_orphan_bookings() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.book_id is null then
    raise exception 'Historical booking % has no linked book and cannot be deleted', old.id;
  end if;
  return old;
end;
$$;
drop trigger if exists kitapta_protect_orphan_bookings on public.bookings;
create trigger kitapta_protect_orphan_bookings before delete on public.bookings
  for each row execute function public.kitapta_protect_orphan_bookings();

-- ───────────── 4. Статус книги = функция от броней и демо-транзакций ─────────────
create or replace function public.kitapta_sync_book_status(p_book_id text) returns text
language plpgsql security invoker set search_path = public as $$
declare v text;
begin
  if p_book_id is null then return null; end if;
  if exists (select 1 from bookings where coalesce(legacy_book_id, book_id) = p_book_id and status = 'borrowed')
     or exists (select 1 from transactions where coalesce(legacy_book_id, book_id) = p_book_id and status in ('borrowed', 'overdue')) then
    v := 'given';
  elsif exists (select 1 from bookings where coalesce(legacy_book_id, book_id) = p_book_id and status = 'reserved')
     or exists (select 1 from transactions where coalesce(legacy_book_id, book_id) = p_book_id and status = 'reserved') then
    v := 'reserved';
  else
    v := 'available';
  end if;
  -- литерал, а не переменная: работает и для text, и для enum-колонки
  execute format('update public.books set status = %L where id = %L and status is distinct from %L', v, p_book_id, v);
  return v;
end;
$$;

-- ───────────────────────── 5. Создание брони ─────────────────────────
create or replace function public.kitapta_booking_create(
  p_user_id text, p_user_name text, p_book_id text, p_title text, p_author text, p_loan_days int default 14
) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare
  v_today date := (now() at time zone 'utc')::date;
  v_book record;
  v_id text := gen_random_uuid()::text;
  r record;
begin
  -- сериализуем все операции с одной книгой
  perform pg_advisory_xact_lock(hashtextextended('book:' || p_book_id, 719203));

  select id, owner_id, legacy_owner_id, deleted into v_book from books where id = p_book_id;
  if not found or v_book.deleted then raise exception 'BOOK_NOT_FOUND'; end if;
  if coalesce(v_book.owner_id, v_book.legacy_owner_id) = p_user_id then raise exception 'OWN_BOOK'; end if;

  if exists (select 1 from bookings where coalesce(legacy_book_id, book_id) = p_book_id and status in ('reserved', 'borrowed'))
     or exists (select 1 from transactions where coalesce(legacy_book_id, book_id) = p_book_id and status in ('reserved', 'borrowed', 'overdue')) then
    raise exception 'BOOK_TAKEN';
  end if;

  begin
    insert into bookings (id, user_id, legacy_user_id, book_id, legacy_book_id, user_name, book_title, book_author,
                          status, created_at, start_date, due_date, hidden_by_borrower)
    values (v_id, p_user_id, p_user_id, p_book_id, p_book_id, p_user_name, p_title, p_author,
            'reserved', now(), v_today, v_today + p_loan_days, false)
    returning * into r;
  exception when unique_violation then
    raise exception 'BOOK_TAKEN';
  end;

  insert into booking_events (booking_id, book_id, actor_id, actor_name, actor_role, action, from_status, to_status, due_date)
  values (v_id, p_book_id, p_user_id, p_user_name, 'user', 'create', null, 'reserved', v_today + p_loan_days);

  perform kitapta_sync_book_status(p_book_id);
  return to_jsonb(r);
end;
$$;

-- ───────────── 6. Отмена / выдача / возврат / продление ─────────────
-- Права (кто владелец книги) проверяет приложение и передаёт p_is_manager.
-- Допустимость перехода из текущего статуса проверяется здесь, под блокировкой строки.
-- Возвращает обновлённую бронь или null, если действие недопустимо / брони нет.
create or replace function public.kitapta_booking_apply(
  p_id text, p_action text, p_actor_id text, p_actor_name text, p_actor_role text,
  p_is_manager boolean, p_loan_days int default 14, p_extend_days int default 7
) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare
  v_today date := (now() at time zone 'utc')::date;
  v_book text;
  b record;
  r record;
  v_borrower boolean;
  v_from text;
begin
  select coalesce(legacy_book_id, book_id) into v_book from bookings where id = p_id;
  if not found then return null; end if;

  perform pg_advisory_xact_lock(hashtextextended('book:' || coalesce(v_book, ''), 719203));
  select * into b from bookings where id = p_id for update;
  if not found then return null; end if;

  v_from := b.status::text;
  v_borrower := coalesce(b.user_id, b.legacy_user_id) = p_actor_id;

  if p_action = 'cancel' and v_from = 'reserved' and (v_borrower or p_is_manager) then
    update bookings set status = 'cancelled' where id = p_id returning * into r;
  elsif p_action = 'issue' and v_from = 'reserved' and p_is_manager then
    update bookings set status = 'borrowed', start_date = v_today, due_date = v_today + p_loan_days
      where id = p_id returning * into r;
  elsif p_action = 'return' and v_from = 'borrowed' and p_is_manager then
    update bookings set status = 'returned', returned_at = v_today where id = p_id returning * into r;
  elsif p_action = 'extend' and v_from = 'borrowed' and p_is_manager then
    update bookings set due_date = greatest(b.due_date::date, v_today) + p_extend_days
      where id = p_id returning * into r;
  else
    return null;
  end if;

  insert into booking_events (booking_id, book_id, actor_id, actor_name, actor_role, action, from_status, to_status, due_date)
  values (p_id, v_book, p_actor_id, p_actor_name, p_actor_role, p_action, v_from, r.status::text, r.due_date::date);

  perform kitapta_sync_book_status(v_book);
  return to_jsonb(r);
end;
$$;

-- ───────────── 7. «Удаление» отменённой брони читателем ─────────────
-- Бронь физически не удаляется (история): ставится флаг hidden_by_borrower.
create or replace function public.kitapta_booking_hide(p_id text, p_user_id text) returns boolean
language plpgsql security invoker set search_path = public as $$
declare b record;
begin
  update bookings set hidden_by_borrower = true
    where id = p_id and coalesce(user_id, legacy_user_id) = p_user_id and status = 'cancelled'
    returning * into b;
  if not found then return false; end if;
  insert into booking_events (booking_id, book_id, actor_id, action, from_status, to_status)
  values (p_id, coalesce(b.legacy_book_id, b.book_id), p_user_id, 'hide', 'cancelled', 'cancelled');
  return true;
end;
$$;

-- ───────────── 8. Демо-транзакции (страница «Транзакции») ─────────────
-- p_items — полный список клиента, p_removed — id, которые клиент удалил.
-- Записи не удаляются: удалённые получают status='cancelled' и legacy_data.removed=true.
create or replace function public.kitapta_transactions_sync(p_items jsonb, p_removed text[] default '{}')
returns jsonb
language plpgsql security invoker set search_path = public as $$
declare
  it jsonb;
  v_id text;
  v_book text;
  v_status text;
  saved int := 0;
  skipped int := 0;
begin
  perform pg_advisory_xact_lock(719205);
  for it in select value from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) loop
    v_id := it->>'id';
    v_book := it->>'bookId';
    v_status := case it->>'status' when 'confirmed' then 'reserved' else it->>'status' end;
    -- без книги в каталоге строку не сохраняем: её всё равно нельзя показать
    if v_id is null or not exists (select 1 from books where id = v_book) then
      skipped := skipped + 1;
      continue;
    end if;
    insert into transactions
      select (jsonb_populate_record(null::public.transactions, jsonb_build_object(
        'id', v_id, 'book_id', v_book, 'legacy_book_id', v_book, 'person', it->>'person',
        'status', v_status, 'start_date', it->>'startDate', 'due_date', it->>'dueDate'))).*
    on conflict (id) do update set
      person = excluded.person, status = excluded.status,
      start_date = excluded.start_date, due_date = excluded.due_date,
      legacy_data = coalesce(transactions.legacy_data, '{}'::jsonb) - 'removed';
    saved := saved + 1;
  end loop;

  update transactions
     set status = 'cancelled', legacy_data = coalesce(legacy_data, '{}'::jsonb) || '{"removed": true}'::jsonb
   where id = any(p_removed) and booking_id is null;

  for v_book in
    select coalesce(legacy_book_id, book_id) from transactions where id = any(p_removed)
    union
    select e.value ->> 'bookId' from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) as e(value)
  loop
    perform kitapta_sync_book_status(v_book);
  end loop;
  return jsonb_build_object('saved', saved, 'skipped', skipped);
end;
$$;

revoke all on function public.kitapta_sync_book_status(text) from public, anon, authenticated;
revoke all on function public.kitapta_booking_create(text, text, text, text, text, int) from public, anon, authenticated;
revoke all on function public.kitapta_booking_apply(text, text, text, text, text, boolean, int, int) from public, anon, authenticated;
revoke all on function public.kitapta_booking_hide(text, text) from public, anon, authenticated;
revoke all on function public.kitapta_transactions_sync(jsonb, text[]) from public, anon, authenticated;
grant execute on function public.kitapta_sync_book_status(text) to service_role;
grant execute on function public.kitapta_booking_create(text, text, text, text, text, int) to service_role;
grant execute on function public.kitapta_booking_apply(text, text, text, text, text, boolean, int, int) to service_role;
grant execute on function public.kitapta_booking_hide(text, text) to service_role;
grant execute on function public.kitapta_transactions_sync(jsonb, text[]) to service_role;

commit;
