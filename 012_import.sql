-- まとめて貼り付けて登録（コミケアプリなどから）
-- 何度実行しても大丈夫です。

-- 貼り付けた行のID（同じIDの二重登録を防ぐ）と、一度の一括登録ごとの印
alter table public.expenses add column if not exists import_id text;
alter table public.expenses add column if not exists import_batch uuid;
create unique index if not exists expenses_import_id_uniq
  on public.expenses (group_id, import_id) where import_id is not null;

-- 前に一括登録して、そのあと削除したID（今は残っていないもの）を返す
create or replace function public.import_deleted_ids(p_ids text[]) returns text[]
language sql stable security invoker set search_path = public as $$
  select coalesce(array_agg(distinct l.detail ->> 'import_id'), '{}')
  from public.logs l
  where l.group_id = public.req_group()
    and l.table_name = 'expenses' and l.action = 'DELETE'
    and l.detail ->> 'import_id' = any(p_ids)
    and not exists (
      select 1 from public.expenses e
      where e.group_id = public.req_group() and e.import_id = l.detail ->> 'import_id');
$$;

-- まとめて登録・更新する。全部が成功するか、1件も登録しないかのどちらか（途中で失敗しても中途半端に残らない）
-- p_new_members：新しく追加するメンバーの名前
-- p_rows：[{ op: 'insert' | 'update', id（更新のとき）, import_id, payer, targets: [...], title, amount, paid_at, category, shares_text }]
--   payer・targets は メンバーID か 'new:名前'（このとき追加したメンバー）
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

grant execute on function public.import_deleted_ids(text[]) to anon;
grant execute on function public.import_expenses(uuid, text[], jsonb) to anon;

-- アプリ側に新しい列と仕組みをすぐ知らせる
notify pgrst, 'reload schema';
