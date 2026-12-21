-- migrations/20261217_no_proxy.sql 的測試（職務代理人可以選 N/A，每個人都可以）。00 → 10 → 40 → 70 → c0。
-- 人物：emp1 員工（流程 A：第 1 關 sup1、第 2 關 boss）、sup1 主管、boss 老闆（流程 N 不需審核）、hr HR

\i supabase/migrations/20261217_no_proxy.sql
\i supabase/migrations/20261217_no_proxy.sql

delete from public.leave_approvals;
delete from public.leave_requests;
truncate t.ids;

create or replace function t.submit_na(p_requester uuid, p_flow uuid, p_date date) returns text language plpgsql as $$
begin
  return t.run(format($q$insert into public.leave_requests (requester_id, leave_type_id, flow_id, start_date, end_date, reason, status, proxy_user_id)
                        values (%L, 'bbbbbbbb-0000-0000-0000-000000000001', %L, %L, %L, 'x', 'pending', null)$q$, p_requester, p_flow, p_date, p_date));
end $$;
grant execute on function t.submit_na(uuid, uuid, date) to authenticated;
create or replace function t.last_leave(p uuid) returns public.leave_requests language sql security definer as $$
  select * from public.leave_requests where requester_id = p order by created_at desc, start_date desc limit 1
$$;
grant execute on function t.last_leave(uuid) to authenticated;

set role authenticated;
select t.as_user('00000000-0000-0000-0000-000000000001');
select t.ok('NA1 任何人都可以選 N/A（代理人空的）：可以送出', t.submit_na('00000000-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001', '2027-03-02') = 'rows=1');
select t.ok('NA2 選 N/A 的假單：不用代理人確認、審核中、第 1 關',
  (select proxy_status is null and status = 'pending' and current_step = 1 and proxy_user_id is null
     from t.last_leave('00000000-0000-0000-0000-000000000001')));
select t.as_user('00000000-0000-0000-0000-000000000002');
select t.ok('NA3 主管可以直接審核（送到下一關）',
  t.run(format($$update public.leave_requests set current_step = 2 where id = %L$$, (t.last_leave('00000000-0000-0000-0000-000000000001')).id)) = 'rows=1');

select t.as_user('00000000-0000-0000-0000-000000000001');
select t.ok('NA4 選了代理人：照原本先請代理人確認',
  t.run($$insert into public.leave_requests (requester_id, leave_type_id, flow_id, start_date, end_date, reason, status, proxy_user_id)
          values ('00000000-0000-0000-0000-000000000001', 'bbbbbbbb-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001', '2027-03-09', '2027-03-09', 'x', 'pending', '00000000-0000-0000-0000-000000000002')$$) = 'rows=1'
  and (select proxy_status = 'pending' from t.last_leave('00000000-0000-0000-0000-000000000001')));
select t.ok('NA5 代理人還是不能選自己',
  t.run($$insert into public.leave_requests (requester_id, leave_type_id, flow_id, start_date, end_date, reason, status, proxy_user_id)
          values ('00000000-0000-0000-0000-000000000001', 'bbbbbbbb-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001', '2027-03-10', '2027-03-10', 'x', 'pending', '00000000-0000-0000-0000-000000000001')$$) like 'err:%');
select t.ok('NA6 選 N/A 也不能把狀態直接填成核准', t.run($$insert into public.leave_requests (requester_id, leave_type_id, flow_id, start_date, end_date, reason, status)
          values ('00000000-0000-0000-0000-000000000001', 'bbbbbbbb-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001', '2027-03-16', '2027-03-16', 'x', 'approved')$$) like 'err:%');

select t.as_user('00000000-0000-0000-0000-000000000003');
select t.ok('NA7 老闆（沒有審核關卡）選 N/A：送出就直接核准',
  t.submit_na('00000000-0000-0000-0000-000000000003', 'aaaaaaaa-0000-0000-0000-000000000002', '2027-03-03') = 'rows=1'
  and (select status = 'approved' and proxy_status is null from t.last_leave('00000000-0000-0000-0000-000000000003')));
reset role;

select n, case when pass then 'PASS' else 'FAIL' end as result, name, detail from t.results where name like 'NA%' order by n;
select count(*) filter (where pass) as passed, count(*) filter (where not pass) as failed from t.results;
do $$ begin
  if exists (select 1 from t.results where not pass) then raise exception '有測試沒過'; end if;
end $$;
