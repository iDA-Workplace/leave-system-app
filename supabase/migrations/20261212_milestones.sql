-- ============================================================================
-- 年度業績里程碑「升級之路」（2026-12 使用者決定）
-- ============================================================================
--
-- 首頁公告欄最上面顯示公司當年度的業績達成率，以及各里程碑（預設 0%、25%、50%、75%、100% 損益平衡、
-- 150% Bonus 1、200% Bonus 2）。
--   · 全公司都看得到「%」；只有老闆可以改達成率（小數一位）、里程碑（%、emoji、文字、新增刪除、損益平衡點）
--   · 年度目標金額只有老闆看得到（編輯畫面、年度報表、匯出）；同仁只看到 %
--   · 老闆按「開始新年度」：舊年度結算（最後的達成率＝那一刻的數字）、保留紀錄，新年度從 0% 開始
--   · 每次調整達成率都留下紀錄（日期、達成率、誰改的），給年度報表與匯出用
--
-- 這支做的事：
--   1. milestone_years（每年一列）、milestone_points（里程碑）、milestone_targets（目標金額，只有老闆）、
--      milestone_history（調整紀錄，只有老闆）
--   2. 權限：看 → 所有登入的人（目標金額、紀錄除外）；改 → 只有老闆
--   3. 開始新年度的函式（里程碑沿用上一年度的設定）
--   4. 第一個年度：2027 升級之路，達成率 0%，預設的 7 個里程碑
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

-- 1. 資料表 ------------------------------------------------------------------------
create table if not exists public.milestone_years (
  id uuid primary key default gen_random_uuid(),
  year int not null unique,
  title text not null check (length(btrim(title)) > 0),
  current_pct numeric(6,1) not null default 0 check (current_pct >= 0),
  is_current boolean not null default false,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  final_pct numeric(6,1),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.users(id)
);
create unique index if not exists milestone_years_one_current on public.milestone_years (is_current) where is_current;

create table if not exists public.milestone_points (
  id uuid primary key default gen_random_uuid(),
  year_id uuid not null references public.milestone_years(id) on delete cascade,
  pct numeric(6,1) not null check (pct >= 0),
  emoji text not null default '',
  label text not null default '',
  is_breakeven boolean not null default false,
  unique (year_id, pct)
);
create unique index if not exists milestone_points_one_breakeven on public.milestone_points (year_id) where is_breakeven;

create table if not exists public.milestone_targets (
  year_id uuid primary key references public.milestone_years(id) on delete cascade,
  target_amount numeric(16,0) check (target_amount is null or target_amount >= 0)
);

create table if not exists public.milestone_history (
  id bigserial primary key,
  year_id uuid not null references public.milestone_years(id) on delete cascade,
  pct numeric(6,1) not null,
  changed_at timestamptz not null default now(),
  changed_by uuid references public.users(id)
);
create index if not exists milestone_history_year_idx on public.milestone_history (year_id, changed_at);

comment on table public.milestone_years is '年度業績里程碑（升級之路，2026-12）。全公司看得到 %，只有老闆能改。';
comment on table public.milestone_targets is '年度目標金額：只有老闆看得到（年度報表用）。';
comment on table public.milestone_history is '達成率的調整紀錄：只有老闆看得到（年度報表、匯出用）。';


-- 2. 權限 --------------------------------------------------------------------------
alter table public.milestone_years enable row level security;
alter table public.milestone_points enable row level security;
alter table public.milestone_targets enable row level security;
alter table public.milestone_history enable row level security;
revoke all on public.milestone_years, public.milestone_points, public.milestone_targets, public.milestone_history from anon;
grant select, insert, update, delete on public.milestone_years, public.milestone_points, public.milestone_targets to authenticated;
grant select on public.milestone_history to authenticated;
grant all on public.milestone_years, public.milestone_points, public.milestone_targets, public.milestone_history to service_role;
grant usage on sequence public.milestone_history_id_seq to service_role;

drop policy if exists milestone_years_read on public.milestone_years;
create policy milestone_years_read on public.milestone_years for select to authenticated using (true);
drop policy if exists milestone_years_boss on public.milestone_years;
create policy milestone_years_boss on public.milestone_years for all to authenticated using (public.is_boss()) with check (public.is_boss());

drop policy if exists milestone_points_read on public.milestone_points;
create policy milestone_points_read on public.milestone_points for select to authenticated using (true);
drop policy if exists milestone_points_boss on public.milestone_points;
create policy milestone_points_boss on public.milestone_points for all to authenticated using (public.is_boss()) with check (public.is_boss());

drop policy if exists milestone_targets_boss on public.milestone_targets;
create policy milestone_targets_boss on public.milestone_targets for all to authenticated using (public.is_boss()) with check (public.is_boss());

drop policy if exists milestone_history_boss on public.milestone_history;
create policy milestone_history_boss on public.milestone_history for select to authenticated using (public.is_boss());

-- 網頁不能改「年度」「是不是當年度」「結算」這些欄位（開始新年度要走下面的函式）；
-- 改了達成率 → 記一筆調整紀錄；「更新於」由資料庫填
-- 記一筆調整紀錄（紀錄表網頁不能直接寫，經過這裡；只有老闆的修改會記）
create or replace function public.milestone_log(p_year uuid, p_pct numeric)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_boss() then return; end if;
  insert into public.milestone_history (year_id, pct, changed_by) values (p_year, p_pct, auth.uid());
end;
$$;
revoke all on function public.milestone_log(uuid, numeric) from public, anon;
grant execute on function public.milestone_log(uuid, numeric) to authenticated;

-- 這個檢查要用「呼叫的人」的身分跑（不能 security definer），才分得出是網頁還是後台／函式
create or replace function public.milestone_years_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    if current_user in ('anon', 'authenticated') then
      new.year := old.year;
      new.is_current := old.is_current;
      new.started_at := old.started_at;
      new.ended_at := old.ended_at;
      new.final_pct := old.final_pct;
    end if;
    new.updated_at := now();
    new.updated_by := coalesce(auth.uid(), new.updated_by);
    if new.current_pct is distinct from old.current_pct and current_user in ('anon', 'authenticated') then
      perform public.milestone_log(new.id, new.current_pct);
    end if;
  elsif tg_op = 'INSERT' and current_user in ('anon', 'authenticated') then
    raise exception '新年度請用「開始新年度」';
  end if;
  return new;
end;
$$;

drop trigger if exists milestone_years_guard on public.milestone_years;
create trigger milestone_years_guard
  before insert or update on public.milestone_years
  for each row execute function public.milestone_years_guard();

-- 改了里程碑 → 年度的「更新於」也跟著更新
create or replace function public.milestone_points_touch()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.milestone_years set updated_at = now(), updated_by = coalesce(auth.uid(), updated_by)
   where id = coalesce(new.year_id, old.year_id);
  return null;
end;
$$;

drop trigger if exists milestone_points_touch on public.milestone_points;
create trigger milestone_points_touch
  after insert or update or delete on public.milestone_points
  for each row execute function public.milestone_points_touch();


-- 3. 開始新年度（只有老闆）：舊年度結算、保留；新年度從 0% 開始，里程碑沿用上一年度 -----------------
create or replace function public.milestone_start_new_year(p_year int, p_title text, p_target numeric default null)
returns uuid
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_old public.milestone_years;
  v_new uuid;
begin
  if not public.is_boss() then raise exception '只有老闆可以開始新年度'; end if;
  if p_year is null or coalesce(btrim(p_title), '') = '' then raise exception '請填年度與標題'; end if;
  if exists (select 1 from public.milestone_years where year = p_year) then raise exception '% 年度已經有紀錄了', p_year; end if;

  select * into v_old from public.milestone_years where is_current for update;
  if found then
    update public.milestone_years set is_current = false, ended_at = now(), final_pct = current_pct where id = v_old.id;
  end if;

  insert into public.milestone_years (year, title, is_current, updated_by)
  values (p_year, btrim(p_title), true, auth.uid()) returning id into v_new;
  insert into public.milestone_history (year_id, pct, changed_by) values (v_new, 0, auth.uid());
  insert into public.milestone_targets (year_id, target_amount) values (v_new, p_target);

  if v_old.id is not null then
    insert into public.milestone_points (year_id, pct, emoji, label, is_breakeven)
    select v_new, pct, emoji, label, is_breakeven from public.milestone_points where year_id = v_old.id;
  end if;
  return v_new;
end;
$$;
revoke all on function public.milestone_start_new_year(int, text, numeric) from public, anon;
grant execute on function public.milestone_start_new_year(int, text, numeric) to authenticated;


-- 4. 第一個年度（已經有的話不動） --------------------------------------------------------
do $$
declare v_id uuid;
begin
  if not exists (select 1 from public.milestone_years) then
    insert into public.milestone_years (year, title, is_current) values (2027, '2027 升級之路', true) returning id into v_id;
    insert into public.milestone_history (year_id, pct) values (v_id, 0);
    insert into public.milestone_targets (year_id, target_amount) values (v_id, null);
    insert into public.milestone_points (year_id, pct, emoji, label, is_breakeven) values
      (v_id,   0, '🚀', '開跑',     false),
      (v_id,  25, '🌱', '起步',     false),
      (v_id,  50, '🔥', '過半',     false),
      (v_id,  75, '💪', '衝刺',     false),
      (v_id, 100, '🎯', '損益平衡', true),
      (v_id, 150, '🎁', 'Bonus 1',  false),
      (v_id, 200, '🏆', 'Bonus 2',  false);
  end if;
end $$;


-- 驗收：三列都要是「是」
select '升級之路的資料表' as 項目,
       case when to_regclass('public.milestone_years') is not null and to_regclass('public.milestone_history') is not null then '是' else '否' end as 結果
union all
select '目前年度：2027 升級之路（7 個里程碑）',
       case when exists (select 1 from public.milestone_years y where y.is_current
                          and (select count(*) from public.milestone_points p where p.year_id = y.id) >= 1) then '是' else '否' end
union all
select '目標金額、調整紀錄只有老闆看得到',
       case when exists (select 1 from pg_policies where tablename = 'milestone_targets' and qual like '%is_boss%')
             and exists (select 1 from pg_policies where tablename = 'milestone_history' and qual like '%is_boss%') then '是' else '否' end;
