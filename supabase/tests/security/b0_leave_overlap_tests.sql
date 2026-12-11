-- migrations/20261216_leave_overlap_slack_forms.sql 的測試（不能有時間重疊的假單、Slack 表單只算一次、叫醒排程）。00 → 10 → b0。
-- 人物（10_tests 建的）：1 emp1、2 sup1、5 hr

-- pg_cron 的替身（同 98）
create schema if not exists cron;
create table if not exists cron.job (jobid bigserial primary key, jobname text, schedule text, command text, active boolean default true);
create or replace function cron.schedule(p_name text, p_schedule text, p_command text) returns bigint language sql as $$
  insert into cron.job (jobname, schedule, command) values (p_name, p_schedule, p_command) returning jobid
$$;
create or replace function cron.unschedule(p_jobid bigint) returns boolean language sql as $$
  delete from cron.job where jobid = p_jobid returning true
$$;
insert into cron.job (jobname, schedule, command) values ('daily-leave-digest', '0 1 * * 1-5',
  $c$select net.http_post(url:='https://abc.supabase.co/functions/v1/clever-responder', headers:='{"Content-Type": "application/json", "Authorization": "Bearer KEY"}'::jsonb, body:='{"name": "Functions"}'::jsonb) as request_id;$c$);
-- 正式資料庫有（20261204 意見箱建的）
create or replace function public.taipei_today() returns date language sql stable as $$ select (now() at time zone 'Asia/Taipei')::date $$;

-- 套用前就已經存在的重複假單（Shin 的情況）：套用後不受影響
truncate t.ids;
insert into public.leave_requests (requester_id, leave_type_id, flow_id, start_date, end_date, start_time, end_time, reason, status, current_step)
values ('00000000-0000-0000-0000-000000000002', 'bbbbbbbb-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001', '2027-02-01', '2027-02-03', '09:00', '18:00', '舊的', 'approved', 1),
       ('00000000-0000-0000-0000-000000000002', 'bbbbbbbb-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001', '2027-02-01', '2027-02-03', '09:00', '18:00', '舊的重複', 'pending', 1);
insert into t.ids select 'DUP', id from public.leave_requests where reason = '舊的重複';

-- 特休餘額的 view（正式資料庫的版本：20260911 年底級距 → 20261118 只給本人／主管／HR 看）
\i supabase/migrations/20260911_annual_leave_year_end_bracket.sql
\i supabase/migrations/20261118_balance_privacy.sql
-- 特休假別＋emp1 的到職日
-- 用 2022/6/1：2026/12/31 滿 4 年 → 14 天；2027/12/31 滿 5 年 → 15 天
update public.users set hire_date = '2022-06-01' where id = '00000000-0000-0000-0000-000000000001';
insert into public.leave_types (id, name, is_annual) values ('bbbbbbbb-0000-0000-0000-0000000000aa', '特休', true) on conflict (id) do update set is_annual = true;
insert into public.leave_requests (requester_id, leave_type_id, flow_id, start_date, end_date, hours, reason, status, current_step) values
  ('00000000-0000-0000-0000-000000000001', 'bbbbbbbb-0000-0000-0000-0000000000aa', 'aaaaaaaa-0000-0000-0000-000000000001', '2026-11-02', '2026-11-02', 8, '2026 的特休', 'approved', 1),
  ('00000000-0000-0000-0000-000000000001', 'bbbbbbbb-0000-0000-0000-0000000000aa', 'aaaaaaaa-0000-0000-0000-000000000001', '2027-03-01', '2027-03-01', 4, '2027 的特休', 'approved', 1);

\i supabase/migrations/20261216_leave_overlap_slack_forms.sql
\i supabase/migrations/20261216_leave_overlap_slack_forms.sql

-- 跟 t.run 一樣，但錯誤時回錯誤訊息（要看到 leave_overlap:日期）
create or replace function t.runm(p_sql text) returns text language plpgsql as $$
declare n integer;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return 'rows=' || n;
exception when others then
  return 'err:' || sqlerrm;
end $$;
grant execute on function t.runm(text) to authenticated, service_role;

create or replace function t.ins(p_who uuid, p_start date, p_end date, p_st time, p_et time, p_status text default 'pending', p_reg uuid default null) returns text language sql as $$
  select t.runm(format($q$insert into public.leave_requests (requester_id, leave_type_id, flow_id, start_date, end_date, start_time, end_time, reason, status, current_step, registered_by)
                        values (%L, 'bbbbbbbb-0000-0000-0000-000000000001', %L, %L, %L, %L, %L, 'x', %L, %L, %L)$q$,
                        p_who, case when p_reg is null then 'aaaaaaaa-0000-0000-0000-000000000001' end, p_start, p_end, p_st, p_et, p_status,
                        case when p_reg is null then 1 end, p_reg))
$$;
grant execute on function t.ins(uuid, date, date, time, time, text, uuid) to authenticated, service_role;

set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000001');
select t.ok('B1 請 1/4～1/6：可以', t.ins('00000000-0000-0000-0000-000000000001', '2027-01-04', '2027-01-06', '09:00', '18:00') = 'rows=1');
select t.ok('B2 同一段再送一次（Slack 按兩次）：擋下，訊息有日期',
  t.ins('00000000-0000-0000-0000-000000000001', '2027-01-04', '2027-01-06', '09:00', '18:00') like 'err:%leave_overlap:2027/01/04~2027/01/06%');
select t.ok('B3 1/5 下午 3 小時（落在 1/4～1/6 裡）：擋下',
  t.ins('00000000-0000-0000-0000-000000000001', '2027-01-05', '2027-01-05', '13:00', '16:00') like 'err:%leave_overlap%');
select t.ok('B4 緊接著的 1/7：可以', t.ins('00000000-0000-0000-0000-000000000001', '2027-01-07', '2027-01-07', '09:00', '18:00') = 'rows=1');
select t.ok('B5 1/11 上午 09:00～12:00：可以', t.ins('00000000-0000-0000-0000-000000000001', '2027-01-11', '2027-01-11', '09:00', '12:00') = 'rows=1');
select t.ok('B6 1/11 下午 13:00～18:00（同一天、時間沒重疊）：可以', t.ins('00000000-0000-0000-0000-000000000001', '2027-01-11', '2027-01-11', '13:00', '18:00') = 'rows=1');
select t.ok('B7 1/11 11:00～14:00（跟上午、下午都重疊）：擋下',
  t.ins('00000000-0000-0000-0000-000000000001', '2027-01-11', '2027-01-11', '11:00', '14:00') like 'err:%leave_overlap%');
select t.ok('B8 1/12 12:00～13:00 接在上一張 12:00 結束之後（頭尾相接不算重疊）：可以',
  t.ins('00000000-0000-0000-0000-000000000001', '2027-01-12', '2027-01-12', '12:00', '13:00') = 'rows=1');
select t.as_user('00000000-0000-0000-0000-000000000002');
select t.ok('B9 別人（sup1）請 1/4：不受影響', t.ins('00000000-0000-0000-0000-000000000002', '2027-01-04', '2027-01-04', '09:00', '18:00') = 'rows=1');
select t.as_user('00000000-0000-0000-0000-000000000005');
select t.ok('B10 HR 代登 emp1 的 1/5（已經有假）：也擋下',
  t.ins('00000000-0000-0000-0000-000000000001', '2027-01-05', '2027-01-05', '09:00', '18:00', 'approved', '00000000-0000-0000-0000-000000000005') like 'err:%leave_overlap%');
select t.ok('B11 HR 把 1/7 那張改到 1/6（跟 1/4～1/6 重疊）：擋下',
  t.runm($$update public.leave_requests set start_date = '2027-01-06', end_date = '2027-01-06'
          where requester_id = '00000000-0000-0000-0000-000000000001' and start_date = '2027-01-07'$$) like 'err:%leave_overlap%');
select t.ok('B12 HR 把 1/7 那張改到 1/8（沒重疊；不會跟自己比）：可以',
  t.run($$update public.leave_requests set start_date = '2027-01-08', end_date = '2027-01-08'
          where requester_id = '00000000-0000-0000-0000-000000000001' and start_date = '2027-01-07'$$) = 'rows=1');
reset role;
-- 撤回／駁回的不算
update public.leave_requests set status = 'withdrawn' where requester_id = '00000000-0000-0000-0000-000000000001' and start_date = '2027-01-08';
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000001');
select t.ok('B13 撤回後同一天再請：可以', t.ins('00000000-0000-0000-0000-000000000001', '2027-01-08', '2027-01-08', '09:00', '18:00') = 'rows=1');
reset role;
set role service_role;
select t.ok('B14 後台程式（Slack 請假）送重疊的：也擋下',
  t.ins('00000000-0000-0000-0000-000000000001', '2027-01-04', '2027-01-04', '09:00', '18:00') like 'err:%leave_overlap%');
reset role;

-- 套用前就有的重複假單：核准、改事由照常可以；改時間才會檢查
select v as dup from t.ids where k = 'DUP' \gset
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000005');
select t.ok('B15 舊的重複假單：改事由照常可以',
  t.run(format($$update public.leave_requests set reason = '改事由' where id = %L$$, :'dup')) = 'rows=1');
reset role;
set role service_role;
select t.ok('B16 舊的重複假單：審核中 → 核准（時間沒動）照常可以',
  t.run(format($$update public.leave_requests set status = 'approved' where id = %L$$, :'dup')) = 'rows=1');
reset role;
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000005');
select t.ok('B17 舊的重複假單：改時間（還是重疊）擋下',
  t.runm(format($$update public.leave_requests set end_date = '2027-02-02' where id = %L$$, :'dup')) like 'err:%leave_overlap%');

-- Slack 表單紀錄：網站碰不到
select t.ok('B18 網站讀不到 Slack 表單紀錄', t.run($$select * from public.slack_form_submissions$$) like 'err:%');
select t.ok('B19 網站讀不到匿名意見的表單紀錄', t.run($$select * from public.suggestion_submit_keys$$) like 'err:%');
reset role;
set role service_role;
select t.ok('B20 後台：同一個表單只能記一次',
  t.run($$insert into public.slack_form_submissions (view_id, kind) values ('V1', 'leave')$$) = 'rows=1'
  and t.run($$insert into public.slack_form_submissions (view_id, kind) values ('V1', 'leave')$$) like 'err:%');
reset role;

select t.ok('B21 叫醒排程：兩支、每 3 分鐘、網址帶 ?warmup=1、金鑰照抄（重複執行也只有兩支）',
  (select count(*) from cron.job where jobname like 'warmup-%') = 2
  and exists (select 1 from cron.job where jobname = 'warmup-smart-action' and schedule = '*/3 * * * *'
              and command like '%/functions/v1/smart-action?warmup=1''%' and command like '%Bearer KEY%')
  and exists (select 1 from cron.job where jobname = 'warmup-suggestion-box' and command like '%/functions/v1/suggestion-box?warmup=1''%')
  and exists (select 1 from cron.job where jobname = 'daily-leave-digest' and command like '%clever-responder%'));

select t.ok('B22 特休餘額：2027 年以前看 2027 年（年度 2027、額度看 2027/12/31 年資 15 天、已用只算 2027 的 0.5 天）',
  (select year = 2027 and entitled_days = 15 and used_days = 0.5 from public.annual_leave_summary where user_id = '00000000-0000-0000-0000-000000000001'),
  (select row_to_json(s)::text from public.annual_leave_summary s where user_id = '00000000-0000-0000-0000-000000000001'));
select t.ok('B23 2027 年起就是今年（leave_balance_date 不會比今天早）', public.leave_balance_date() >= current_date and public.leave_balance_date() >= date '2027-01-01');

select n, case when pass then 'PASS' else 'FAIL' end as result, name, detail from t.results where name like 'B%' order by n;
select count(*) filter (where pass) as passed, count(*) filter (where not pass) as failed from t.results;
do $$ begin
  if exists (select 1 from t.results where not pass) then raise exception '有測試沒過'; end if;
end $$;
