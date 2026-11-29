-- Чаты: conversations / conversation_members / messages.
-- Файл идемпотентный: таблицы создаются, только если их ещё нет; недостающие колонки добавляются
-- как необязательные; ничего не удаляется и не переименовывается. Запускать в Supabase SQL Editor.
--
-- Модель: один диалог = одна пара пользователей. conversations.pair_key = "<меньший id>|<больший id>"
-- (то же самое, что pairId() в lib/chatCore.ts), поэтому второй диалог для той же пары создать нельзя.
--   conversation_members.cleared_at  — «удалить у меня»: сообщения не позже этого момента скрыты у участника
--   conversation_members.last_read_at — когда участник последний раз открывал диалог
--   messages.read_at                 — когда получатель прочитал сообщение (null = не прочитано)
--   messages.legacy_id               — id, который сгенерировал клиент (uuid из localStorage / браузера);
--                                      по нему импорт идемпотентен, а повторная отправка не создаёт дубль
begin;

-- 1. Таблицы (создаются, только если отсутствуют)
create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  pair_key text,
  created_at timestamptz not null default now(),
  updated_at timestamptz,
  last_message_at timestamptz
);

create table if not exists public.conversation_members (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id text not null,
  joined_at timestamptz not null default now(),
  last_read_at timestamptz,
  cleared_at timestamptz,
  primary key (conversation_id, user_id)
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  sender_id text not null,
  type text not null default 'text',
  body text,
  book_id text,
  book_snapshot jsonb,
  legacy_id text,
  created_at timestamptz not null default now(),
  read_at timestamptz
);

-- 2. Если таблицы уже были созданы раньше — добираем недостающие колонки
alter table public.conversations add column if not exists pair_key text;
alter table public.conversations add column if not exists created_at timestamptz default now();
alter table public.conversations add column if not exists updated_at timestamptz;
alter table public.conversations add column if not exists last_message_at timestamptz;

alter table public.conversation_members add column if not exists user_id text;
alter table public.conversation_members add column if not exists joined_at timestamptz default now();
alter table public.conversation_members add column if not exists last_read_at timestamptz;
alter table public.conversation_members add column if not exists cleared_at timestamptz;

alter table public.messages add column if not exists sender_id text;
alter table public.messages add column if not exists type text default 'text';
alter table public.messages add column if not exists body text;
alter table public.messages add column if not exists book_id text;
alter table public.messages add column if not exists book_snapshot jsonb;
alter table public.messages add column if not exists legacy_id text;
alter table public.messages add column if not exists created_at timestamptz default now();
alter table public.messages add column if not exists read_at timestamptz;

-- 3. У колонки id должно быть значение по умолчанию (приложение не передаёт id диалога и сообщения)
do $$
declare t text; dt text;
begin
  foreach t in array array['conversations', 'conversation_members', 'messages'] loop
    select data_type into dt from information_schema.columns
      where table_schema = 'public' and table_name = t and column_name = 'id'
        and column_default is null and is_identity = 'NO';
    if dt = 'uuid' then
      execute format('alter table public.%I alter column id set default gen_random_uuid()', t);
    elsif dt in ('text', 'character varying') then
      execute format('alter table public.%I alter column id set default gen_random_uuid()::text', t);
    end if;
  end loop;
end $$;

-- 4. Проверка: в уже существующих таблицах нет «чужих» обязательных колонок, которые приложение не заполняет.
--    Если есть — скрипт остановится и назовёт их (тогда нужно сообщить имена колонок, и код будет подстроен).
do $$
declare r record; bad text := '';
begin
  for r in
    select c.table_name, c.column_name
    from information_schema.columns c
    where c.table_schema = 'public'
      and c.table_name in ('conversations', 'conversation_members', 'messages')
      and c.is_nullable = 'NO' and c.column_default is null
      and c.is_identity = 'NO' and coalesce(c.is_generated, 'NEVER') = 'NEVER'
      and c.column_name <> all (case c.table_name
            when 'conversations' then array['id', 'pair_key']
            when 'conversation_members' then array['conversation_id', 'user_id']
            else array['id', 'conversation_id', 'sender_id']
          end)
  loop
    bad := bad || r.table_name || '.' || r.column_name || ' ';
  end loop;
  if bad <> '' then
    raise exception 'Обязательные колонки, которые приложение не заполняет: %', bad;
  end if;
end $$;

-- 5. Уникальность и индексы
create unique index if not exists conversations_pair_key_uq on public.conversations (pair_key);
create unique index if not exists conversation_members_uq on public.conversation_members (conversation_id, user_id);
create index if not exists conversation_members_user_idx on public.conversation_members (user_id);
create unique index if not exists messages_conv_legacy_uq on public.messages (conversation_id, legacy_id);
create index if not exists messages_conv_created_idx on public.messages (conversation_id, created_at desc);
create index if not exists messages_unread_idx on public.messages (conversation_id, sender_id) where read_at is null;

-- 6. Ограничения (NOT VALID: уже имеющиеся строки не проверяются, новые — проверяются)
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'messages_type_check' and conrelid = 'public.messages'::regclass) then
    alter table public.messages add constraint messages_type_check check (type in ('text', 'book_reference')) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'messages_body_check' and conrelid = 'public.messages'::regclass) then
    alter table public.messages add constraint messages_body_check check (
      (type = 'text' and body is not null and btrim(body) <> '' and char_length(body) <= 2000)
      or (type = 'book_reference' and book_id is not null)
    ) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'conversations_pair_key_check' and conrelid = 'public.conversations'::regclass) then
    alter table public.conversations add constraint conversations_pair_key_check
      check (pair_key is not null and split_part(pair_key, '|', 1) <> split_part(pair_key, '|', 2)) not valid;
  end if;
end $$;

-- 7. Защита на уровне БД: писать в диалог может только его участник; участников ровно двое
create or replace function public.kitapta_chat_check_sender() returns trigger
language plpgsql set search_path = public as $$
begin
  if not exists (
    select 1 from conversation_members m
    where m.conversation_id = new.conversation_id and m.user_id::text = new.sender_id::text
  ) then
    raise exception 'Отправитель не состоит в диалоге' using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger if exists kitapta_chat_check_sender on public.messages;
create trigger kitapta_chat_check_sender before insert on public.messages
  for each row execute function public.kitapta_chat_check_sender();

create or replace function public.kitapta_chat_check_members() returns trigger
language plpgsql set search_path = public as $$
begin
  -- повторная вставка существующего участника (upsert) пропускается: конфликт обработает ON CONFLICT
  if exists (select 1 from conversation_members m where m.conversation_id = new.conversation_id and m.user_id::text = new.user_id::text) then
    return new;
  end if;
  if (select count(*) from conversation_members m where m.conversation_id = new.conversation_id) >= 2 then
    raise exception 'В личном диалоге не может быть больше двух участников' using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger if exists kitapta_chat_check_members on public.conversation_members;
create trigger kitapta_chat_check_members before insert on public.conversation_members
  for each row execute function public.kitapta_chat_check_members();

-- 8. Доступ только через сервер (service_role). Анонимный и «authenticated» ключи Supabase к чатам доступа не имеют.
alter table public.conversations enable row level security;
alter table public.conversation_members enable row level security;
alter table public.messages enable row level security;
revoke all on public.conversations, public.conversation_members, public.messages from anon, authenticated;
grant all on public.conversations, public.conversation_members, public.messages to service_role;

commit;
