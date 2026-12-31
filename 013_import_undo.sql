-- まとめて登録の取り消し
-- 何度実行しても大丈夫です。012_import.sql のあとに実行してください。

-- まとめて登録で「更新」した支払いの、更新前の「誰の分」を残しておく場所（アプリからは直接読めない）
create table if not exists public.import_backups (
  batch uuid not null,
  group_id uuid not null,
  expense_id uuid not null,
  shares jsonb not null,
  created_at timestamptz not null default now(),
  primary key (batch, expense_id)
);
alter table public.import_backups enable row level security;

-- 更新の前に「誰の分」を残す（自分のグループの支払いだけ）
create or replace function public.import_backup_shares(p_batch uuid, p_expense uuid) returns void
language plpgsql security definer set search_path = public as $$
declare g uuid := public.req_group();
begin
  if g is null or public.auth_member() is null then raise exception 'not_logged_in'; end if;
  if not exists (select 1 from public.expenses where id = p_expense and group_id = g) then return; end if;
  insert into public.import_backups (batch, group_id, expense_id, shares)
  select p_batch, g, p_expense, coalesce(jsonb_agg(jsonb_build_object(
    'member_id', s.member_id, 'settled', s.settled, 'fixed_amount', s.fixed_amount)), '[]'::jsonb)
  from public.expense_shares s where s.expense_id = p_expense
  on conflict do nothing;
end $$;

-- まとめて登録（012 と同じ。更新の前に「誰の分」を残す1行だけ増えています）
create or replace function public.import_expenses(p_batch uuid, p_new_members text[], p_rows jsonb) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare
  g uuid := public.req_group();
  me uuid := public.auth_member();
  newmap jsonb := '{}'::jsonb;
  nm text;
  mid uuid;
  r jsonb;
  eid uuid;
  payer uuid;
  t text;
  added int := 0;
  updated int := 0;
begin
  if g is null or me is null then raise exception 'not_logged_in'; end if;

  foreach nm in array coalesce(p_new_members, '{}'::text[]) loop
    insert into public.members (group_id, name) values (g, nm) returning id into mid;
    newmap := newmap || jsonb_build_object(nm, mid);
  end loop;

  for r in select value from jsonb_array_elements(p_rows) loop
    t := r ->> 'payer';
    payer := case when t like 'new:%' then (newmap ->> substr(t, 5))::uuid else t::uuid end;
    if payer is null then raise exception 'member_not_found'; end if;

    if r ->> 'op' = 'update' then
      perform public.import_backup_shares(p_batch, (r ->> 'id')::uuid);
      update public.expenses set
        payer_id = payer,
        title = r ->> 'title',
        amount = (r ->> 'amount')::numeric,
        jpy_amount = (r ->> 'amount')::numeric,
        paid_at = (r ->> 'paid_at')::date,
        shares_text = r ->> 'shares_text',
        import_batch = p_batch
      where group_id = g and id = (r ->> 'id')::uuid and import_id = r ->> 'import_id'
      returning id into eid;
      if eid is null then raise exception 'import_target_missing'; end if;
      delete from public.expense_shares where expense_id = eid;
      updated := updated + 1;
    else
      insert into public.expenses (group_id, payer_id, title, amount, currency, rate, jpy_amount, jpy_confirmed,
        paid_at, category, import_id, import_batch, shares_text)
      values (g, payer, r ->> 'title', (r ->> 'amount')::numeric, 'JPY', 1, (r ->> 'amount')::numeric, true,
        (r ->> 'paid_at')::date, nullif(r ->> 'category', ''), r ->> 'import_id', p_batch, r ->> 'shares_text')
      returning id into eid;
      added := added + 1;
    end if;

    for t in select value from jsonb_array_elements_text(r -> 'targets') loop
      mid := case when t like 'new:%' then (newmap ->> substr(t, 5))::uuid else t::uuid end;
      if mid is null then raise exception 'member_not_found'; end if;
      insert into public.expense_shares (expense_id, member_id, group_id) values (eid, mid, g)
      on conflict do nothing;
    end loop;
    eid := null;
  end loop;

  return jsonb_build_object('added', added, 'updated', updated, 'new_members', newmap);
end $$;

-- まとめて登録を1回分取り消す。全部できるか、何もしないかのどちらか
-- ・追加した支払い → 削除する
-- ・更新した支払い → 更新前の内容に戻す（「誰の分」は残しておいたものがあれば戻す）
-- ・あとで別の登録やアプリの中で変えた支払いは、触らずに数だけ返す
create or replace function public.import_undo(p_batch uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  g uuid := public.req_group();
  l record;
  eid uuid;
  o jsonb;
  b jsonb;
  removed int := 0;
  restored int := 0;
  skipped int := 0;
begin
  if g is null or public.auth_member() is null then raise exception 'not_logged_in'; end if;
  for l in
    select * from public.logs
    where group_id = g and table_name = 'expenses'
      and detail ->> 'import_batch' = p_batch::text
      and (action = 'INSERT' or (action = 'UPDATE' and coalesce(old_detail ->> 'import_batch', '') <> p_batch::text))
    order by created_at desc
  loop
    eid := (l.detail ->> 'id')::uuid;
    if not exists (select 1 from public.expenses where id = eid and group_id = g and import_batch = p_batch) then
      skipped := skipped + 1;
      continue;
    end if;
    if l.action = 'INSERT' then
      delete from public.expenses where id = eid and group_id = g;
      removed := removed + 1;
    else
      o := l.old_detail;
      -- 戻したあとは「アプリで直した」扱いにする（次に貼り直したとき、勝手に上書きしないため）
      update public.expenses set
        payer_id = (o ->> 'payer_id')::uuid,
        title = o ->> 'title',
        amount = (o ->> 'amount')::numeric,
        jpy_amount = (o ->> 'jpy_amount')::numeric,
        paid_at = (o ->> 'paid_at')::date,
        shares_text = o ->> 'shares_text',
        import_batch = null
      where id = eid and group_id = g;
      select shares into b from public.import_backups where batch = p_batch and expense_id = eid;
      if b is not null then
        delete from public.expense_shares where expense_id = eid;
        insert into public.expense_shares (expense_id, member_id, group_id, settled, fixed_amount)
        select eid, (x ->> 'member_id')::uuid, g, coalesce((x ->> 'settled')::boolean, false), (x ->> 'fixed_amount')::numeric
        from jsonb_array_elements(b) x;
      end if;
      restored := restored + 1;
    end if;
  end loop;
  delete from public.import_backups where batch = p_batch and group_id = g;
  return jsonb_build_object('removed', removed, 'restored', restored, 'skipped', skipped);
end $$;

revoke all on function public.import_backup_shares(uuid, uuid) from public;
grant execute on function public.import_backup_shares(uuid, uuid) to anon;
grant execute on function public.import_expenses(uuid, text[], jsonb) to anon;
grant execute on function public.import_undo(uuid) to anon;

notify pgrst, 'reload schema';
