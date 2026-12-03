-- migrations/20261204_suggestion_box.sql 的測試（匿名意見箱）。00 → 10 → 95。
-- 人物（10_tests 建的）：1 emp1、2 sup1、3 boss、4 sup2、5 hr、6 admin

\i supabase/migrations/20261204_suggestion_box.sql
\i supabase/migrations/20261204_suggestion_box.sql

create table t.kv (k text primary key, v text);
grant all on t.kv to anon, authenticated;

-- 1. 拿投稿券（要登入；不記錄哪張給誰）
set role anon;
select t.as_user(null);
select t.ok('S1 沒登入拿不到投稿券', t.run($$select public.issue_suggestion_tickets(3)$$) like 'err:%');
reset role;
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000001');
insert into t.kv select 'tk' || i, x from unnest(public.issue_suggestion_tickets(3)) with ordinality as u(x, i);
select t.ok('S2 登入的同仁拿到 3 張券', (select count(*) from t.kv where k like 'tk%') = 3);
select t.ok('S3 網頁讀不到券、意見（一般同仁）',
  t.run($$select * from public.suggestion_tickets$$) like 'err:%'
  and (select count(*) from public.suggestions) = 0);
reset role;
select t.ok('S4 資料庫裡的券只有雜湊值，沒有任何人的帳號',
  not exists (select 1 from public.suggestion_tickets where hash in (select v from t.kv))
  and not exists (select 1 from information_schema.columns where table_name = 'suggestion_tickets' and column_name like '%user%'));

-- 2. 投稿（不帶登入身分）
set role anon;
select t.as_user(null);
select t.ok('S5 沒有券不能投', public.suggestion_submit('亂寫的券', '你好') ->> 'code' = 'invalid_ticket');
select t.ok('S6 超過 5000 字不能投', public.suggestion_submit((select v from t.kv where k = 'tk1'), repeat('字', 5001)) ->> 'code' = 'too_long');
insert into t.kv values ('code1', public.suggestion_submit((select v from t.kv where k = 'tk1'), '會議太多了') ->> 'suggestion_code');
select t.ok('S7 交一張券投稿 → 拿到匿名代碼', (select v from t.kv where k = 'code1') ~ '^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$');
select t.ok('S8 同一張券不能用兩次', public.suggestion_submit((select v from t.kv where k = 'tk1'), '再投一次') ->> 'code' = 'invalid_ticket');
select t.ok('S9 用另一張券可以再投（張數不限）', public.suggestion_submit((select v from t.kv where k = 'tk2'), '第二則') ->> 'ok' = 'true');
select t.ok('S10 用代碼看得到自己的意見（大小寫、空白、橫線都可以）',
  (public.suggestion_view(lower(replace((select v from t.kv where k = 'code1'), '-', ' '))) -> 'messages' -> 0 ->> 'body') = '會議太多了');
select t.ok('S11 亂猜的代碼看不到任何東西', public.suggestion_view('AAAA-BBBB-CCCC') is null);
reset role;
select t.ok('S12 意見裡沒有存任何人的帳號、也沒有存時間（只有日期）',
  not exists (select 1 from information_schema.columns
               where table_name in ('suggestions', 'suggestion_messages')
                 and (column_name like '%user%' or column_name like '%by%' or data_type like 'timestamp%')));

-- 3. 只有老闆看得到
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000006');
select t.ok('S13 管理員看不到意見', (select count(*) from public.suggestions) = 0 and (select count(*) from public.suggestion_messages) = 0);
select t.as_user('00000000-0000-0000-0000-000000000005');
select t.ok('S14 HR 看不到意見', (select count(*) from public.suggestions) = 0);
select t.as_user('00000000-0000-0000-0000-000000000003');
select t.ok('S16 老闆看得到兩則意見', (select count(*) from public.suggestions) = 2);
insert into t.kv values ('sid', (select s.id::text from public.suggestions s join public.suggestion_messages m on m.suggestion_id = s.id where m.body = '會議太多了'));
select t.ok('S17 老闆以 Minimon 的名義回覆', public.suggestion_reply((select v::uuid from t.kv where k = 'sid'), '謝謝，下週開始減少例會') ->> 'ok' = 'true');
select t.ok('S18 老闆標記已處理', public.suggestion_set_status((select v::uuid from t.kv where k = 'sid'), 'handled') ->> 'ok' = 'true');
select t.ok('S19 老闆不能直接改資料表', t.run($$update public.suggestions set status = 'open'$$) like 'err:%');

select t.as_user('00000000-0000-0000-0000-000000000005');
select t.ok('S20 HR 不能回覆、不能改狀態',
  public.suggestion_reply((select v::uuid from t.kv where k = 'sid'), 'x') ->> 'code' = 'not_allowed'
  and public.suggestion_set_status((select v::uuid from t.kv where k = 'sid'), 'open') ->> 'code' = 'not_allowed');

-- 4. 投稿人用代碼看到回覆、補充
reset role;
set role anon;
select t.as_user(null);
select t.ok('S21 投稿人看得到 Minimon 的回覆與狀態',
  (public.suggestion_view((select v from t.kv where k = 'code1')) -> 'messages' -> 1 ->> 'sender') = 'minimon'
  and (public.suggestion_view((select v from t.kv where k = 'code1')) ->> 'status') = 'handled');
select t.ok('S22 用代碼補充', public.suggestion_followup((select v from t.kv where k = 'code1'), '補充：週五也是') ->> 'ok' = 'true');
select t.ok('S23 亂猜的代碼不能補充', public.suggestion_followup('AAAA-BBBB-CCCC', 'x') ->> 'code' = 'not_found');
select t.ok('S24 網頁不能呼叫 Slack 專用的投稿、通知函式',
  t.run($$select public.suggestion_submit_trusted('x')$$) like 'err:%'
  and t.run($$select * from public.suggestion_claim_notifications()$$) like 'err:%');
reset role;

-- 5. 通知老闆（後台）：新意見 2 則；補充算在第一則（不是新的）
set role service_role;
select t.ok('S25 後台拿到待通知：兩則新意見（第一則的補充不另算新的）',
  (select count(*) from public.suggestion_claim_notifications()) = 2);
select t.ok('S26 通知過就不會再通知', (select count(*) from public.suggestion_claim_notifications()) = 0);
select t.ok('S27 Slack 投稿（不傳是誰）', public.suggestion_submit_trusted('從 Slack 投的') ->> 'ok' = 'true');
select t.ok('S28 補充的通知標成「不是新意見」',
  (select bool_and(is_new) from public.suggestion_claim_notifications()) = true);
reset role;
set role anon;
select t.ok('S29 補充：已處理的意見收到補充', public.suggestion_followup((select v from t.kv where k = 'code1'), '再補充') ->> 'ok' = 'true');
reset role;
set role service_role;
select t.ok('S30 補充的通知 is_new = false', (select bool_and(not is_new) from public.suggestion_claim_notifications()) = true);
reset role;

select n, case when pass then 'PASS' else 'FAIL' end as result, name, detail from t.results where name like 'S%' order by n;
select count(*) filter (where pass) as passed, count(*) filter (where not pass) as failed from t.results;
do $$ begin
  if exists (select 1 from t.results where not pass) then raise exception '有測試沒過'; end if;
end $$;
