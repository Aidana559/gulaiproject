-- Жалобы: таблица reports уже создана и содержит импортированную жалобу.
-- Здесь только добавляются колонки, которых не было в импорте (comment, in_review_by, in_review_at),
-- защита от повторных жалоб и индексы. Ничего не удаляется, существующие строки не меняются.
begin;

alter table public.reports add column if not exists comment text;
alter table public.reports add column if not exists in_review_by text;
alter table public.reports add column if not exists in_review_at timestamptz;
alter table public.reports add column if not exists updated_at timestamptz;
alter table public.reports add column if not exists trail jsonb default '[]'::jsonb;

-- Один пользователь — одна жалоба на один объект (раньше проверялось только в коде).
-- Если индекс не создаётся — в таблице уже есть повторные жалобы одного автора на один объект.
create unique index if not exists reports_one_per_reporter_target
  on public.reports (reporter_id, target_type, target_id);
create index if not exists reports_status_created_idx on public.reports (status, created_at desc);
create index if not exists reports_target_idx on public.reports (target_type, target_id);

-- Доступ только через сервер (service_role).
alter table public.reports enable row level security;
revoke all on public.reports from anon, authenticated;
grant all on public.reports to service_role;

commit;
