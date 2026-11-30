-- ============================================================================
-- 假單一核准就在群組發「新增假期」公告；每日名單加「未來假期」；取消長假預告（2026-11 使用者決定）
-- ============================================================================
--
-- 使用者決定的規則：
--   · 假單一核准（含 HR 代登記）就在請假群組（SLACK_LEAVE_CHANNEL）發一則：
--     誰、哪天（幾點）、請多久、職務代理人；不寫假別與事由。臨時的假（今天、明天）一樣發
--   · 在家工作（WFH）不發
--   · 取代原本的「今日臨時請假」補發公告，同一張假單只有一則
--   · HR 改了日期、時間 → 改寫那則公告；HR 刪除假單 → 收回（刪除）那則公告
--   · 每天 9:00 的今日名單與 13:00 的隔天名單，最下面多一段「未來假期」：
--     本月剩下的日子＋後面 3 個月內開始的已核准假（不含 WFH）
--   · 原本的「長假預告」（3 個上班日以上、開始前約兩個月發一次）不再需要 → 停掉那個排程
--
-- 這支做的事：
--   1. leave_announcements：每張假單的公告發在哪裡（頻道、訊息時間戳），之後才能改寫或收回。
--      刻意不設外鍵：假單被刪除之後，還要靠這一筆找到公告收回
--   2. 刪除 long-leave-notice 排程（假單上的 long_notice_sent_at 欄位留著，不影響任何東西）
--
-- ⚠️ 順序：先執行這支 → 再部署三支 function（send-slack-notification、daily-leave-digest、
--    slack-interactions）→ 再合併網站。沒有這張表的話，新版 function 發公告時會失敗。
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

-- 1. 公告記錄
create table if not exists public.leave_announcements (
  request_id uuid primary key,       -- 假單 id（不設外鍵，見上面說明）
  channel text,
  ts text,                           -- Slack 訊息的時間戳；空的＝正在發送中（先占位避免重複發）
  content text,                      -- 上次發出去的內容，用來判斷要不要改寫
  created_at timestamptz not null default now()
);

comment on table public.leave_announcements is
  '假單核准時在請假群組發的「新增假期」公告（2026-11）。HR 修改假單時改寫、刪除假單時收回，靠這裡找到那則訊息。只有後台程式讀寫。';

alter table public.leave_announcements enable row level security;   -- 不開任何規則＝網頁讀不到也寫不了
revoke all on public.leave_announcements from anon, authenticated;
grant all on public.leave_announcements to service_role;


-- 2. 停掉長假預告排程
do $$ begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'long-leave-notice';
end $$;


-- 驗收：兩列都要是「是」
select '新增假期公告的記錄表' as 項目,
       case when to_regclass('public.leave_announcements') is not null then '是' else '否' end as 結果
union all
select '長假預告排程已停掉',
       case when not exists (select 1 from cron.job where jobname = 'long-leave-notice') then '是' else '否' end;
