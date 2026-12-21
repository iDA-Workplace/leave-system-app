-- ============================================================================
-- 職務代理人可以選「N/A」（2026-12 使用者決定：每個人都可以選）
-- ============================================================================
--
-- 有些同仁是一人部門，沒有人可以當他的職務代理人。
--
--   1. 網站與 Minimon 的代理人選單最下面多一個「N/A」，每個人都可以選
--   2. 選 N/A：跳過「代理人確認」，送出後直接到主管審核；
--      流程沒有審核關卡的人（老闆）送出就直接核准（原本是代理人同意就核准）
--   3. 沒有代理人時，Slack 公告、每日請假名單、Outlook 行事曆都不顯示代理人那一行（原本就是這樣）
--
-- 資料庫裡「代理人是空的」就是 N/A。網站和 Minimon 還是要使用者自己選（選單沒選不能送出），不會不小心變成 N/A。
-- 已經送出的假單不受影響。
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

-- 新增假單：代理人選 N/A（空的）→ 不用代理人確認（20261122 的版本只改了「代理人是空的」那一段）
create or replace function public.leave_requests_proxy_init()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- HR 代登（維持現狀：代理人可填可不填、不用代理人審批），以及不是「審核中」的資料（例如匯入）
  if new.registered_by is not null or new.status is distinct from 'pending' then
    new.proxy_status := null;
    return new;
  end if;
  -- 代理人選 N/A：不用代理人確認，直接到主管審核；流程沒有關卡（老闆）就直接核准
  if new.proxy_user_id is null then
    new.proxy_status := null;
    new.proxy_decided_at := null;
    new.proxy_comment := null;
    if public.flow_last_step(new.flow_id) is null then
      new.status := 'approved';
    end if;
    return new;
  end if;
  if new.proxy_user_id = new.requester_id then
    raise exception 'proxy_self: 職務代理人不能是自己' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.users where id = new.proxy_user_id and coalesce(is_active, true)) then
    raise exception 'proxy_inactive: 這位職務代理人的帳號已停用，請換一位' using errcode = 'P0001';
  end if;
  new.proxy_status := 'pending';
  new.proxy_decided_at := null;
  new.proxy_comment := null;
  return new;
end;
$$;


-- 驗收：要是「是」
select '職務代理人可以選 N/A' as 項目,
       case when pg_get_functiondef('public.leave_requests_proxy_init()'::regprocedure) like '%代理人選 N/A%' then '是' else '否' end as 結果;
