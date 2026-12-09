-- migrations/20261214_release_drafts.sql 的測試（系統更新草稿：網站上勾選、修改、發布）。00 → 10 → 90 → a0。
-- 人物（10_tests 建的）：1 emp1、2 sup1、3 boss、4 sup2、5 hr（is_finance）、6 admin（is_admin）

\i supabase/migrations/20261214_release_drafts.sql
\i supabase/migrations/20261214_release_drafts.sql

-- 只有 6（管理員）是發布人
insert into public.release_publishers (user_id) values ('00000000-0000-0000-0000-000000000006');
insert into public.bulletin_posts (seed_key, category, title, body) values ('old-sql-release', 'update', '以前用 SQL 發的', '');

set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000003');
select t.ok('D1 不是發布人（連老闆也是）：看不到草稿、不能發布或略過',
  not public.is_release_publisher()
  and public.handled_release_notes(array['r1', 'r2']) = array['r1', 'r2']
  and t.run($$select public.publish_release_note('r1', 't', null, '', null, '[{"zh":"x"}]')$$) like 'err:%'
  and t.run($$select public.skip_release_note('r1')$$) like 'err:%');
select t.ok('D2 網頁不能直接讀寫發布人、紀錄',
  t.run($$select * from public.release_publishers$$) like 'err:%' and t.run($$insert into public.release_note_log values ('r1', 'skipped')$$) like 'err:%');

select t.as_user('00000000-0000-0000-0000-000000000006');
select t.ok('D3 發布人：以前用 SQL 發過的算已處理，新的草稿還沒處理',
  public.is_release_publisher() and public.handled_release_notes(array['r1', 'old-sql-release']) = array['old-sql-release']);
select t.ok('D4 內容不對不能發：沒標題、項目沒有中文、對象寫錯、什麼都沒有',
  t.run($$select public.publish_release_note('r1', ' ', null, '', null, '[{"zh":"x"}]')$$) like 'err:%'
  and t.run($$select public.publish_release_note('r1', 't', null, '', null, '[{"zh":" "}]')$$) like 'err:%'
  and t.run($$select public.publish_release_note('r1', 't', null, '', null, '[{"zh":"x","audience":"ceo"}]')$$) like 'err:%'
  and t.run($$select public.publish_release_note('r1', 't', null, '', null, '[]')$$) like 'err:%');
select t.ok('D5 發布：新增一則系統更新公告（還沒發到群組，等網站請後台發）',
  t.run($$select public.publish_release_note('r1', '✨ What''s New in the iDA App：測試', 'EN', '', null,
    '[{"kind":"new","audience":"employee","zh":"改過的說明","en":"Edited"}]')$$) = 'rows=1');
reset role;
select t.ok('D6 公告內容是發布人改過的版本、類別是系統更新、seed_key 留著',
  exists (select 1 from public.bulletin_posts where seed_key = 'r1' and category = 'update' and slack_ts is null
            and items->0->>'zh' = '改過的說明' and title_en = 'EN'));
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000006');
select t.ok('D7 同一份草稿不能發兩次', t.run($$select public.publish_release_note('r1', 't', null, 'x', null, '[]')$$) like 'err:%');
select public.skip_release_note('r2');
select t.ok('D8 這次不發：之後不再出現', public.handled_release_notes(array['r1', 'r2', 'r3']) = array['r1', 'r2']);
select t.ok('D9 只寫說明、沒有條列也可以發', t.run($$select public.publish_release_note('r3', 't', null, '只有一段說明', null, null)$$) = 'rows=1');
reset role;

select n, case when pass then 'PASS' else 'FAIL' end as result, name, detail from t.results where name like 'D%' order by n;
select count(*) filter (where pass) as passed, count(*) filter (where not pass) as failed from t.results;
do $$ begin
  if exists (select 1 from t.results where not pass) then raise exception '有測試沒過'; end if;
end $$;
