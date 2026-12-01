begin;
create or replace function public.kitapta_notify(p_user text, p_items jsonb) returns void language plpgsql security invoker set search_path = public as $$
declare n jsonb; actual_user text;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user, 719202));
  select id into actual_user from users where id = p_user;
  for n in select value from jsonb_array_elements(p_items) loop
    if n->>'key' is not null and exists(select 1 from notifications where (user_id = p_user or (user_id is null and legacy_user_id = p_user)) and key = n->>'key') then continue; end if;
    insert into notifications(id,user_id,legacy_user_id,type,text,href,key,moderation,read,created_at) values(n->>'id',actual_user,p_user,n->>'type',n->>'text',n->>'href',n->>'key',nullif(n->'moderation','null'::jsonb),false,now());
  end loop;
end; $$;
create or replace function public.kitapta_notification_change(p_user text,p_ids text[],p_all boolean,p_types text[],p_delete boolean) returns integer language plpgsql security invoker set search_path = public as $$
declare affected integer;
begin
  if p_delete then
    delete from notifications where user_id = p_user and (id = any(p_ids) or (p_all and read and (cardinality(p_types)=0 or type=any(p_types))));
  else
    update notifications set read=true where user_id = p_user and not read and (id=any(p_ids) or (p_all and (cardinality(p_types)=0 or type=any(p_types))));
  end if;
  get diagnostics affected = row_count;
  return affected;
end; $$;
revoke all on function public.kitapta_notify(text,jsonb), public.kitapta_notification_change(text,text[],boolean,text[],boolean) from public, anon, authenticated;
grant execute on function public.kitapta_notify(text,jsonb), public.kitapta_notification_change(text,text[],boolean,text[],boolean) to service_role;
commit;
