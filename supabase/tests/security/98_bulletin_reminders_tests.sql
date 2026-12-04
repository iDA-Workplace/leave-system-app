-- migrations/20261210_bulletin_reminders.sql 的測試（公告的提醒）。00 → 10 → 90 → 98。
-- 人物（10_tests 建的）：1 emp1、2 sup1、3 boss、4 sup2、5 hr（is_finance）、6 admin（is_admin）

-- pg_cron 的替身：正式資料庫的 daily-leave-digest 排程是 Supabase 主控台建立的（網址＋金鑰）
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

\i supabase/migrations/20261208_bulletin_mentions.sql
\i supabase/migrations/20261210_bulletin_reminders.sql
\i supabase/migrations/20261210_bulletin_reminders.sql

create table if not exists t.kv (k text primary key, v text);
grant all on t.kv to anon, authenticated, service_role;
create or replace function t.rem(p uuid) returns public.bulletin_reminders language sql security definer as $$
  select * from public.bulletin_reminders where id = p
$$;
grant execute on function t.rem(uuid) to authenticated, anon;

select t.ok('R1 排程：每分鐘、照抄原本的金鑰、網址換成 send-slack-notification?scope=reminders、只建一條',
  (select count(*) from cron.job where jobname = 'bulletin-reminders') = 1
  and exists (select 1 from cron.job where jobname = 'bulletin-reminders' and schedule = '* * * * *'
                and command like '%/functions/v1/send-slack-notification?scope=reminders''%' and command like '%Bearer KEY%'
                and command not like '%clever-responder%')
  and exists (select 1 from cron.job where jobname = 'daily-leave-digest' and command like '%clever-responder%'));

-- 管理員發一則活動公告（有結束時間、地點）
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000006');
insert into public.bulletin_posts (id, category, title, body, event_at, event_end_at, location, created_by)
values ('bbbbbbbb-0000-0000-0000-000000000001', 'event', '年終尾牙', '12/26 晚上', '2026-12-26 18:00+08', '2026-12-26 21:00+08', '信義區餐廳',
        '00000000-0000-0000-0000-000000000006');
select t.ok('R2 活動公告可以存結束時間、地點',
  (select location from public.bulletin_posts where id = 'bbbbbbbb-0000-0000-0000-000000000001') = '信義區餐廳');

-- 網頁新增提醒時想偷塞狀態 → 一律變成「等預覽」
insert into public.bulletin_reminders (id, post_id, send_at, note, status, version, confirmed_by, sent_at, slack_refs)
values ('cccccccc-0000-0000-0000-000000000001', 'bbbbbbbb-0000-0000-0000-000000000001', '2026-12-24 10:00+08', '17:45 報到',
        'confirmed', 9, '00000000-0000-0000-0000-000000000006', now(), '[{"channel":"C1","ts":"1"}]');
select t.ok('R3 新增的提醒一律從「等預覽」開始（不能自己標成已確認／已發送）',
  (select status = 'pending' and version = 1 and confirmed_by is null and sent_at is null and slack_refs = '[]'::jsonb
     and created_by = '00000000-0000-0000-0000-000000000006'
     from t.rem('cccccccc-0000-0000-0000-000000000001')));
select t.ok('R4 備註可以空白（只有發送時間必填）',
  t.run($$insert into public.bulletin_reminders (post_id, send_at) values ('bbbbbbbb-0000-0000-0000-000000000001', '2026-12-25 09:00+08')$$) = 'rows=1');
select t.ok('R5 沒有發送時間不行',
  t.run($$insert into public.bulletin_reminders (post_id, note) values ('bbbbbbbb-0000-0000-0000-000000000001', 'x')$$) like 'err:%');
select t.as_user('00000000-0000-0000-0000-000000000005');
select t.ok('R6 HR 看得到、改得到提醒',
  t.run($$update public.bulletin_reminders set note = '17:45 報到，帶抽獎券' where id = 'cccccccc-0000-0000-0000-000000000001'$$) = 'rows=1');
select t.as_user('00000000-0000-0000-0000-000000000003');
select t.ok('R7 老闆也可以', (select count(*) from public.bulletin_reminders) = 2);
select t.as_user('00000000-0000-0000-0000-000000000001');
select t.ok('R8 一般同仁看不到、不能新增提醒',
  (select count(*) from public.bulletin_reminders) = 0
  and t.run($$insert into public.bulletin_reminders (post_id, send_at) values ('bbbbbbbb-0000-0000-0000-000000000001', now() + interval '1 day')$$) like 'err:%');
reset role;

-- 後台：私訊預覽、確認
set role service_role;
update public.bulletin_reminders set status = 'previewed', preview_ref = '{"channel":"D1","ts":"1"}' where id = 'cccccccc-0000-0000-0000-000000000001';
update public.bulletin_reminders set status = 'confirmed', confirmed_by = '00000000-0000-0000-0000-000000000006', confirmed_at = now()
 where id = 'cccccccc-0000-0000-0000-000000000001';
reset role;
select t.ok('R9 後台可以改狀態（預覽、確認）', (select status from t.rem('cccccccc-0000-0000-0000-000000000001')) = 'confirmed');

set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000006');
update public.bulletin_reminders set status = 'sent', preview_ref = null where id = 'cccccccc-0000-0000-0000-000000000001';
select t.ok('R10 網頁不能改狀態、預覽紀錄', (select status = 'confirmed' and preview_ref is not null from t.rem('cccccccc-0000-0000-0000-000000000001')));
update public.bulletin_reminders set note = '改一下' where id = 'cccccccc-0000-0000-0000-000000000001';
select t.ok('R11 確認後又改了內容 → 回到等預覽、版本 +1（要重新確認）',
  (select status = 'pending' and version = 3 and confirmed_by is null from t.rem('cccccccc-0000-0000-0000-000000000001')));
reset role;

set role service_role;
update public.bulletin_reminders set status = 'confirmed' where id = 'cccccccc-0000-0000-0000-000000000001';
reset role;
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000006');
update public.bulletin_posts set body = '只改內文' where id = 'bbbbbbbb-0000-0000-0000-000000000001';
select t.ok('R12 只改公告內文：提醒不用重新確認', (select status from t.rem('cccccccc-0000-0000-0000-000000000001')) = 'confirmed');
update public.bulletin_posts set event_at = '2026-12-26 18:30+08' where id = 'bbbbbbbb-0000-0000-0000-000000000001';
select t.ok('R13 活動時間改了：還沒發的提醒要重新確認',
  (select status = 'pending' and version = 4 from t.rem('cccccccc-0000-0000-0000-000000000001')));
reset role;

set role service_role;
update public.bulletin_reminders set status = 'sent', sent_at = now() where id = 'cccccccc-0000-0000-0000-000000000001';
reset role;
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000006');
select t.ok('R14 已經發出的提醒不能再改',
  t.run($$update public.bulletin_reminders set note = 'x' where id = 'cccccccc-0000-0000-0000-000000000001'$$) like 'err:%');
update public.bulletin_posts set title = '年終尾牙（改名）' where id = 'bbbbbbbb-0000-0000-0000-000000000001';
select t.ok('R15 已經發出的提醒不受公告修改影響', (select status from t.rem('cccccccc-0000-0000-0000-000000000001')) = 'sent');
reset role;

select t.ok('R16 預覽時間＝發送日前一天 09:00（台北）',
  public.bulletin_reminder_preview_at('2026-12-24 10:00+08') = '2026-12-23 09:00+08'
  and public.bulletin_reminder_preview_at('2026-12-24 00:30+08') = '2026-12-23 09:00+08'
  and public.bulletin_reminder_preview_at('2026-12-24 23:30+08') = '2026-12-23 09:00+08');

delete from public.bulletin_posts where id = 'bbbbbbbb-0000-0000-0000-000000000001';
select t.ok('R17 公告刪除，提醒一起刪', (select count(*) from public.bulletin_reminders) = 0);

select n, case when pass then 'PASS' else 'FAIL' end as result, name, detail from t.results where name like 'R%' order by n;
select count(*) filter (where pass) as passed, count(*) filter (where not pass) as failed from t.results;
do $$ begin
  if exists (select 1 from t.results where not pass) then raise exception '有測試沒過'; end if;
end $$;
