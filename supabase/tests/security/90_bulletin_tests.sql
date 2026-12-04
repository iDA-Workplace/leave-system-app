-- migrations/20261203_bulletin_board.sql 的測試（首頁公告欄）。00 → 10 → 90。
-- 人物（10_tests 建的）：1 emp1、2 sup1、3 boss、4 sup2、5 hr（is_finance）、6 admin（is_admin）

-- 儲存空間的替身（同 30_privacy_tests.sql，多一個 file_size_limit 欄位）
create schema if not exists storage;
create table if not exists storage.buckets (id text primary key, name text, public boolean default true);
alter table storage.buckets add column if not exists file_size_limit bigint;
create table if not exists storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid);
alter table storage.objects enable row level security;
grant usage on schema storage to authenticated;
grant select, insert, delete on storage.objects to authenticated;

\i supabase/migrations/20261203_bulletin_board.sql
\i supabase/migrations/20261203_bulletin_board.sql
\i supabase/migrations/20261206_bulletin_slack_channels.sql
\i supabase/migrations/20261206_bulletin_slack_channels.sql

create function t.post(p_title text) returns public.bulletin_posts language sql security definer as $$
  select * from public.bulletin_posts where title = p_title
$$;
grant execute on function t.post(text) to authenticated, anon;

select t.ok('B1 第一則系統更新公告只新增一次（重複執行不會多一則）',
  (select count(*) from public.bulletin_posts where seed_key = 'release-2026-12') = 1);

set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000001');
select t.ok('B2 一般同仁看得到公告', (select count(*) from public.bulletin_posts) = 1);
select t.ok('B3 一般同仁不能發公告',
  t.run($$insert into public.bulletin_posts (title, body, created_by) values ('x', 'x', '00000000-0000-0000-0000-000000000001')$$) like 'err:%');
select t.ok('B4 一般同仁不能改公告',
  t.run($$update public.bulletin_posts set title = '改掉' where seed_key = 'release-2026-12'$$) = 'rows=0');
select t.ok('B5 一般同仁不能刪公告',
  t.run($$delete from public.bulletin_posts$$) = 'rows=0');
select t.ok('B6 一般同仁不能上傳公告檔案',
  t.run($$insert into storage.objects (bucket_id, name) values ('bulletin', 'x/a.png')$$) like 'err:%');

select t.as_user('00000000-0000-0000-0000-000000000006');
select t.ok('B7 管理員可以發公告（Slack 位置、seed_key 自己帶不進去）',
  t.run($$insert into public.bulletin_posts (title, body, category, created_by, slack_ts, seed_key, published_at)
          values ('尾牙', '12/26', 'event', '00000000-0000-0000-0000-000000000006', '123.456', 'hack', '2020-01-01')$$) = 'rows=1'
  and (t.post('尾牙')).slack_ts is null and (t.post('尾牙')).seed_key is null
  and (t.post('尾牙')).published_at > now() - interval '1 minute');
select t.ok('B8 管理員不能用別人的名義發',
  t.run($$insert into public.bulletin_posts (title, body, created_by) values ('冒名', 'x', '00000000-0000-0000-0000-000000000001')$$) like 'err:%');
select t.ok('B9 管理員可以上傳公告檔案',
  t.run($$insert into storage.objects (bucket_id, name) values ('bulletin', 'x/a.png')$$) = 'rows=1');

select t.as_user('00000000-0000-0000-0000-000000000005');
select t.ok('B10 HR 可以改任何一則；發布者、Slack 位置改不動，記下誰改的',
  t.run($$update public.bulletin_posts set title = '尾牙報名', created_by = '00000000-0000-0000-0000-000000000005', slack_ts = 'x' where title = '尾牙'$$) = 'rows=1'
  and (t.post('尾牙報名')).created_by = '00000000-0000-0000-0000-000000000006'
  and (t.post('尾牙報名')).slack_ts is null
  and (t.post('尾牙報名')).updated_by = '00000000-0000-0000-0000-000000000005');

select t.ok('B10b 可以選「其他」類要發到哪個群組，但改不到 Slack 的紀錄',
  t.run($$update public.bulletin_posts set category = 'other', slack_target = 'both', slack_refs = '[{"channel":"C1","ts":"1"}]' where title = '尾牙報名'$$) = 'rows=1'
  and (t.post('尾牙報名')).slack_target = 'both'
  and (t.post('尾牙報名')).slack_refs = '[]'::jsonb);
select t.ok('B10c 群組只能是 leave／event／both／none',
  t.run($$update public.bulletin_posts set slack_target = 'everyone' where title = '尾牙報名'$$) like 'err:%');

select t.as_user('00000000-0000-0000-0000-000000000001');
select t.ok('B11 未讀數字：兩則都還沒讀 → 2', public.my_unread_bulletin_count() = 2);
select t.ok('B12a 可以記自己讀過',
  t.run(format($$insert into public.bulletin_reads (post_id, user_id) values (%L, '00000000-0000-0000-0000-000000000001')$$, (t.post('尾牙報名')).id)) = 'rows=1');
select t.ok('B12 讀過一則 → 1', public.my_unread_bulletin_count() = 1);
select t.ok('B13 不能替別人記「已讀」',
  t.run(format($$insert into public.bulletin_reads (post_id, user_id) values (%L, '00000000-0000-0000-0000-000000000002')$$, (t.post('尾牙報名')).id)) like 'err:%');

select t.as_user('00000000-0000-0000-0000-000000000003');
select t.ok('B14 老闆可以發公告',
  t.run($$insert into public.bulletin_posts (title, body, expires_at, created_by) values ('過期的', 'x', now() - interval '1 day', '00000000-0000-0000-0000-000000000003')$$) = 'rows=1');
select t.as_user('00000000-0000-0000-0000-000000000001');
select t.ok('B15 已到期的公告不算未讀', public.my_unread_bulletin_count() = 1);

select t.as_user('00000000-0000-0000-0000-000000000003');
select t.ok('B16 老闆可以刪任何一則（已讀紀錄一起刪）',
  t.run($$delete from public.bulletin_posts where title = '尾牙報名'$$) = 'rows=1'
  and (select count(*) from public.bulletin_reads) = 0);

reset role;
update public.users set is_active = false where id = '00000000-0000-0000-0000-000000000002';
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000002');
select t.ok('B17 停用的帳號看不到公告', (select count(*) from public.bulletin_posts) = 0);
reset role;
update public.users set is_active = true where id = '00000000-0000-0000-0000-000000000002';

set role anon;
select t.ok('B18 沒登入看不到公告', t.run($$select * from public.bulletin_posts$$) like 'err:%');
reset role;

select n, case when pass then 'PASS' else 'FAIL' end as result, name, detail from t.results where name like 'B%' order by n;
select count(*) filter (where pass) as passed, count(*) filter (where not pass) as failed from t.results;
do $$ begin
  if exists (select 1 from t.results where not pass) then raise exception '有測試沒過'; end if;
end $$;
