-- migrations/20261209_rich_media.sql 的測試（文字裡放 GIF：意見箱、考核）。00 → 10 → 95 → 96 → 97。
-- 人物（10_tests 建的）：1 emp1、2 sup1、3 boss、4 sup2、5 hr、6 admin

-- 儲存空間的替身（同 90_bulletin_tests.sql，多 allowed_mime_types 與 storage.foldername）
create schema if not exists storage;
create table if not exists storage.buckets (id text primary key, name text, public boolean default true);
alter table storage.buckets add column if not exists file_size_limit bigint;
alter table storage.buckets add column if not exists allowed_mime_types text[];
create table if not exists storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid);
alter table storage.objects enable row level security;
grant usage on schema storage to authenticated;
grant select, insert, delete on storage.objects to authenticated;
create or replace function storage.foldername(name text) returns text[] language sql immutable as $$
  select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1]
$$;

-- 考核參與者的替身：正式資料庫的規則是「看得到自己的、主管與管理員看得到負責的」，
-- 這裡簡化成「只看得到自己的」，用來確認 GIF 的權限有跟著那一列走
create table if not exists public.annual_review_participants (id uuid primary key default gen_random_uuid(), user_id uuid);
alter table public.annual_review_participants enable row level security;
drop policy if exists own on public.annual_review_participants;
create policy own on public.annual_review_participants for select to authenticated using (user_id = auth.uid());
grant select on public.annual_review_participants to authenticated;
insert into public.annual_review_participants (id, user_id) values
  ('aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001'),
  ('aaaaaaaa-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000002');

\i supabase/migrations/20261209_rich_media.sql
\i supabase/migrations/20261209_rich_media.sql

-- 1. 意見箱的 GIF：網站碰不到，只給後台 ------------------------------------------------
select t.ok('G1 意見箱的 GIF 空間不公開、沒有開任何網站權限',
  exists (select 1 from storage.buckets where id = 'suggestion-media' and not public)
  and not exists (select 1 from pg_policies where schemaname = 'storage' and qual like '%suggestion-media%'));

set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000001');
insert into t.kv select 'gtk' || i, x from unnest(public.issue_suggestion_tickets(1)) with ordinality as u(x, i);
select t.ok('G2 網站不能直接上傳到意見箱的 GIF 空間',
  t.run($$insert into storage.objects (bucket_id, name) values ('suggestion-media', 'x.bin')$$) like 'err:%');
select t.ok('G3 網站不能直接檢查投稿券、新增或清 GIF 紀錄',
  t.run(format($$select public.suggestion_ticket_valid(%L)$$, (select v from t.kv where k = 'gtk1'))) like 'err:%'
  and t.run($$select public.suggestion_media_create(10)$$) like 'err:%'
  and t.run($$select public.suggestion_media_cleanup()$$) like 'err:%');
select t.as_user('00000000-0000-0000-0000-000000000003');
select t.ok('G4 老闆也讀不到 GIF 紀錄的資料表', t.run($$select * from public.suggestion_media$$) like 'err:%');
reset role;

set role service_role;
select t.ok('G5 檢查投稿券不會把券用掉', public.suggestion_ticket_valid((select v from t.kv where k = 'gtk1'))
  and public.suggestion_ticket_valid((select v from t.kv where k = 'gtk1'))
  and not public.suggestion_ticket_valid('亂寫的券'));
insert into t.kv values ('m1', public.suggestion_media_create(3)::text), ('m2', public.suggestion_media_create(3)::text), ('m3', public.suggestion_media_create(3)::text);
select t.ok('G6 一天的上傳張數有上限', public.suggestion_media_create(3) is null);
select t.ok('G7 GIF 紀錄只有日期，沒有時間、也沒有任何人的帳號',
  not exists (select 1 from information_schema.columns where table_name = 'suggestion_media'
                and (data_type like 'timestamp%' or column_name like '%user%')));
update public.suggestion_media set attached = true where id = (select v::uuid from t.kv where k = 'm1');
update public.suggestion_media set created_on = created_on - 2;
insert into t.kv values ('cleaned', array_length(public.suggestion_media_cleanup(), 1)::text);
select t.ok('G8 前幾天上傳卻沒送出的才清掉；有送出的留著',
  (select v from t.kv where k = 'cleaned') = '2'
  and (select count(*) from public.suggestion_media) = 1
  and exists (select 1 from public.suggestion_media where id = (select v::uuid from t.kv where k = 'm1')));
reset role;
select t.ok('G9 意見箱投稿本身照常（券沒被上傳用掉）',
  public.suggestion_submit((select v from t.kv where k = 'gtk1'), 'enc1:abc') ->> 'ok' = 'true');

-- 2. 考核的 GIF：看得到那份考核的人才能上傳、讀取 -----------------------------------------
insert into storage.objects (bucket_id, name) values ('review-media', 'aaaaaaaa-0000-0000-0000-000000000002/1-x.gif');
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000001');
select t.ok('G10 可以在自己的考核放 GIF',
  t.run($$insert into storage.objects (bucket_id, name) values ('review-media', 'aaaaaaaa-0000-0000-0000-000000000001/1-a.gif')$$) = 'rows=1');
select t.ok('G11 不能放到看不到的考核', t.run($$insert into storage.objects (bucket_id, name)
  values ('review-media', 'aaaaaaaa-0000-0000-0000-000000000002/1-b.gif')$$) like 'err:%');
select t.ok('G12 不能放在考核以外的資料夾', t.run($$insert into storage.objects (bucket_id, name)
  values ('review-media', 'whatever/1-c.gif')$$) like 'err:%');
select t.ok('G13 只讀得到看得到的考核裡的 GIF',
  (select count(*) from storage.objects where bucket_id = 'review-media') = 1);
select t.as_user('00000000-0000-0000-0000-000000000002');
select t.ok('G14 那份考核的人讀得到', (select count(*) from storage.objects where bucket_id = 'review-media'
  and name like 'aaaaaaaa-0000-0000-0000-000000000002/%') = 1);
reset role;
select t.ok('G15 考核的 GIF 空間不公開、只收 GIF',
  exists (select 1 from storage.buckets where id = 'review-media' and not public and allowed_mime_types = array['image/gif']));

select n, case when pass then 'PASS' else 'FAIL' end as result, name, detail from t.results where name like 'G%' order by n;
select count(*) filter (where pass) as passed, count(*) filter (where not pass) as failed from t.results;
do $$ begin
  if exists (select 1 from t.results where not pass) then raise exception '有測試沒過'; end if;
end $$;
