-- migrations/20261207_suggestion_encryption.sql 的測試（意見箱內容加密後，網站不能直接碰內容）。
-- 00 → 10 → 95 → 96（95 建好意見箱與測試資料）。
\i supabase/migrations/20261207_suggestion_encryption.sql
\i supabase/migrations/20261207_suggestion_encryption.sql
grant all on t.kv to service_role;

set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000001');
insert into t.kv select 'etk' || i, x from unnest(public.issue_suggestion_tickets(2)) with ordinality as u(x, i);
reset role;

set role anon;
select t.as_user(null);
select t.ok('E1 網站（未登入）不能再直接投稿（要經過加密的那支）',
  t.run(format($$select public.suggestion_submit(%L, 'x')$$, (select v from t.kv where k = 'etk1'))) like 'err:%');
select t.ok('E2 網站不能直接用代碼讀內容', t.run(format($$select public.suggestion_view(%L)$$, (select v from t.kv where k = 'code1'))) like 'err:%');
select t.ok('E3 網站不能直接補充', t.run(format($$select public.suggestion_followup(%L, 'x')$$, (select v from t.kv where k = 'code1'))) like 'err:%');
reset role;

set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000003');
select t.ok('E4 老闆也不能直接讀資料表（收件匣經過加密的那支解開）', t.run($$select * from public.suggestion_messages$$) like 'err:%');
select t.ok('E5 老闆不能直接回覆（要經過加密的那支）',
  t.run(format($$select public.suggestion_reply(%L, 'x')$$, (select v from t.kv where k = 'sid'))) like 'err:%');
select t.ok('E6 老闆照常可以標記已處理／封存',
  public.suggestion_set_status((select v::uuid from t.kv where k = 'sid'), 'archived') ->> 'ok' = 'true');
reset role;

set role service_role;
select t.ok('E7 後台（加密的那支）可以投稿：存的是加密後的長字串',
  public.suggestion_submit((select v from t.kv where k = 'etk1'), 'enc1:' || repeat('A', 30000)) ->> 'ok' = 'true');
select t.ok('E8 後台可以用代碼讀、補充', public.suggestion_view((select v from t.kv where k = 'code1')) is not null
  and public.suggestion_followup((select v from t.kv where k = 'code1'), 'enc1:xyz') ->> 'ok' = 'true');
select t.ok('E9 空的還是擋', public.suggestion_submit((select v from t.kv where k = 'etk2'), '   ') ->> 'code' = 'empty');
reset role;

select n, case when pass then 'PASS' else 'FAIL' end as result, name, detail from t.results where name like 'E%' order by n;
select count(*) filter (where pass) as passed, count(*) filter (where not pass) as failed from t.results;
do $$ begin
  if exists (select 1 from t.results where not pass) then raise exception '有測試沒過'; end if;
end $$;
