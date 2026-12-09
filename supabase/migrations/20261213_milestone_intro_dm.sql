-- ============================================================================
-- Minimon 私訊老闆：升級之路的編輯方式（2026-12-09 使用者決定，只發一次）
-- ============================================================================
--
-- 執行這支 → 馬上請 send-slack-notification（?scope=milestone_intro）私訊所有在職的老闆＋App 推播，
-- 內容是「升級之路」的介紹與編輯方式。後台用 app_once 記「發過了」，重複執行不會再發。
--
-- ⚠️ 順序：先部署新版的 send-slack-notification，再執行這支（不然後台還不認得這個請求，私訊發不出去；
--    這時重新部署後再執行一次就好，不會重複發）。
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。
-- ============================================================================

-- 「只做一次」的事情記在這裡（只有後台程式讀寫）
create table if not exists public.app_once (
  key text primary key,
  done_at timestamptz not null default now()
);
alter table public.app_once enable row level security;
revoke all on public.app_once from anon, authenticated;
grant all on public.app_once to service_role;

-- 照抄 daily-leave-digest 排程的呼叫方式（帶著原本的金鑰），網址換成 send-slack-notification?scope=milestone_intro，
-- 馬上呼叫一次（不是排程）
do $$
declare
  src text;
  cmd text;
begin
  select command into src from cron.job where jobname = 'daily-leave-digest';
  if src is null then
    raise exception '找不到 daily-leave-digest 排程，沒有發出私訊。請把這段訊息貼給開發者。';
  end if;
  if regexp_count(src, '/functions/v1/[^''?/]+''') <> 1 then
    raise exception 'daily-leave-digest 排程的網址寫法跟預期不同，沒有發出私訊。請把這段訊息貼給開發者。';
  end if;
  cmd := regexp_replace(src, '/functions/v1/[^''?/]+''', '/functions/v1/send-slack-notification?scope=milestone_intro''');
  cmd := regexp_replace(cmd, ';\s*$', '');
  execute cmd;
end $$;

-- 驗收：要是「是」（私訊幾秒內會送到；之後可以到 Slack 看老闆有沒有收到）
select '已請 Minimon 私訊老闆升級之路的編輯方式' as 項目, '是' as 結果;
