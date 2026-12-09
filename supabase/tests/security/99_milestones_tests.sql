-- migrations/20261212_milestones.sql 的測試（年度業績里程碑「升級之路」）。00 → 10 → 99。
-- 人物（10_tests 建的）：1 emp1、2 sup1、3 boss、4 sup2、5 hr（is_finance）、6 admin（is_admin）

\i supabase/migrations/20261204_suggestion_box.sql
\i supabase/migrations/20261212_milestones.sql
\i supabase/migrations/20261212_milestones.sql

create table if not exists t.kv (k text primary key, v text);
grant all on t.kv to anon, authenticated, service_role;

select t.ok('M1 第一個年度：2027 升級之路、0%、7 個里程碑、100% 是損益平衡（重複執行不會多一份）',
  (select count(*) from public.milestone_years) = 1
  and exists (select 1 from public.milestone_years where year = 2027 and title = '2027 升級之路' and is_current and current_pct = 0)
  and (select count(*) from public.milestone_points) = 7
  and (select pct from public.milestone_points where is_breakeven) = 100);

-- 同仁：看得到 %，看不到目標金額、調整紀錄，不能改
set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000001');
select t.ok('M2 同仁看得到達成率與里程碑', (select count(*) from public.milestone_years) = 1 and (select count(*) from public.milestone_points) = 7);
select t.ok('M3 同仁看不到目標金額、調整紀錄',
  (select count(*) from public.milestone_targets) = 0 and (select count(*) from public.milestone_history) = 0);
select t.ok('M4 同仁不能改達成率、里程碑',
  t.run($$update public.milestone_years set current_pct = 99$$) = 'rows=0'
  and t.run($$update public.milestone_points set label = 'x'$$) = 'rows=0'
  and t.run($$insert into public.milestone_points (year_id, pct) select id, 120 from public.milestone_years$$) like 'err:%');
select t.ok('M5 同仁不能開始新年度', t.run($$select public.milestone_start_new_year(2028, 'x')$$) like 'err:%');
select t.as_user('00000000-0000-0000-0000-000000000006');
select t.ok('M6 管理員也不能改', t.run($$update public.milestone_years set current_pct = 99$$) = 'rows=0');
select t.as_user('00000000-0000-0000-0000-000000000005');
select t.ok('M7 HR 也不能改、看不到目標金額',
  t.run($$update public.milestone_years set current_pct = 99$$) = 'rows=0' and (select count(*) from public.milestone_targets) = 0);

-- 老闆
select t.as_user('00000000-0000-0000-0000-000000000003');
update public.milestone_years set current_pct = 62.5, year = 1999, is_current = false, final_pct = 1;
select t.ok('M8 老闆可以改達成率（小數一位）；年度、是否當年度、結算不能直接改',
  (select current_pct = 62.5 and year = 2027 and is_current and final_pct is null and updated_by = '00000000-0000-0000-0000-000000000003'
     from public.milestone_years));
select t.ok('M9 改達成率會留下調整紀錄（老闆看得到）',
  (select count(*) from public.milestone_history where pct = 62.5 and changed_by = '00000000-0000-0000-0000-000000000003') = 1);
update public.milestone_years set title = '2027 升級之路！';
select t.ok('M10 只改標題不會多一筆調整紀錄', (select count(*) from public.milestone_history) = 2);
update public.milestone_years set current_pct = 70.26;
select t.ok('M11 小數第二位會四捨五入到一位', (select current_pct from public.milestone_years) = 70.3);
select t.ok('M12 可以超過最大的里程碑（例如 230%）', t.run($$update public.milestone_years set current_pct = 230$$) = 'rows=1');
select t.ok('M13 不能是負的', t.run($$update public.milestone_years set current_pct = -1$$) like 'err:%');
select t.ok('M14 老闆可以新增、修改、刪除里程碑',
  t.run($$insert into public.milestone_points (year_id, pct, emoji, label) select id, 120, '⭐', '加碼' from public.milestone_years$$) = 'rows=1'
  and t.run($$update public.milestone_points set emoji = '🔥🔥' where pct = 50$$) = 'rows=1'
  and t.run($$delete from public.milestone_points where pct = 25$$) = 'rows=1');
select t.ok('M15 同一年不能有兩個一樣的 %、兩個損益平衡點',
  t.run($$insert into public.milestone_points (year_id, pct) select id, 50 from public.milestone_years$$) like 'err:%'
  and t.run($$update public.milestone_points set is_breakeven = true where pct = 150$$) like 'err:%');
select t.ok('M16 老闆可以填目標金額', t.run($$update public.milestone_targets set target_amount = 20000000$$) = 'rows=1');
select t.ok('M17 新增年度一定要走「開始新年度」', t.run($$insert into public.milestone_years (year, title) values (2030, 'x')$$) like 'err:%');

insert into t.kv values ('y28', public.milestone_start_new_year(2028, '2028 升級之路', 30000000)::text);
select t.ok('M18 開始新年度：舊年度結算（最後達成率＝那一刻）、保留；新年度 0%、里程碑沿用、目標金額',
  (select final_pct = 230 and not is_current and ended_at is not null from public.milestone_years where year = 2027)
  and (select current_pct = 0 and is_current from public.milestone_years where year = 2028)
  and (select count(*) from public.milestone_points where year_id = (select v::uuid from t.kv where k = 'y28')) = 7
  and exists (select 1 from public.milestone_points where year_id = (select v::uuid from t.kv where k = 'y28') and pct = 120 and label = '加碼')
  and (select target_amount from public.milestone_targets where year_id = (select v::uuid from t.kv where k = 'y28')) = 30000000);
select t.ok('M19 舊年度的紀錄都還在', (select count(*) from public.milestone_history where year_id = (select id from public.milestone_years where year = 2027)) = 4);
select t.ok('M20 同一個年度不能開兩次', t.run($$select public.milestone_start_new_year(2028, 'x')$$) like 'err:%');
reset role;

select n, case when pass then 'PASS' else 'FAIL' end as result, name, detail from t.results where name like 'M%' order by n;
select count(*) filter (where pass) as passed, count(*) filter (where not pass) as failed from t.results;
do $$ begin
  if exists (select 1 from t.results where not pass) then raise exception '有測試沒過'; end if;
end $$;
