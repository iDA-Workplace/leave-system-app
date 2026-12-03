-- ============================================================================
-- 首頁「公告欄」（2026-12 使用者決定）
-- ============================================================================
--
-- 首頁分成兩頁：「公告欄」（預設）與「總覽」（原本的特休、考核、行事曆…）。
-- 公告欄放新制度、系統更新、活動等公告；版面用「雜誌版」。
--
-- 使用者決定的規則：
--   · 管理員、HR、老闆可以發公告，也可以修改／刪除任何一則
--   · 分類：制度（policy）、系統更新（update）、活動（event）、其他（other）
--   · 可以附封面圖、附件（每個檔案 10MB 以內）、連結、活動日期；可以置頂、設到期日
--     （到期後從公告欄收起來，「查看全部」裡還找得到）
--   · 中文必填，英文標題／內容選填（英文介面的人看英文，沒填就看中文）
--   · 發布時在請假群組發一則、App 推播給所有人；「公告欄」分頁旁邊顯示未讀數字
--   · 系統更新公告由開發者寫好，跟著改版的 migration 一起新增（每一項後面標 for 員工／for 管理員）
--
-- 這支做的事：
--   1. bulletin_posts（公告）、bulletin_reads（誰讀過哪一則）
--   2. 權限：在職同仁都看得到；管理員／HR／老闆可以新增、修改、刪除
--   3. my_unread_bulletin_count()：我還沒讀的公告數（不含已到期的）
--   4. bulletin 儲存空間（不公開；登入的人才拿得到 5 分鐘有效的連結）
--   5. 第一則系統更新公告
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行（第一則公告只會新增一次）。
-- ============================================================================

-- 1. 資料表 ------------------------------------------------------------------------
create table if not exists public.bulletin_posts (
  id uuid primary key default gen_random_uuid(),
  category text not null default 'other' check (category in ('policy', 'update', 'event', 'other')),
  title text not null check (length(btrim(title)) > 0),
  title_en text,
  body text not null default '',
  body_en text,
  -- 系統更新的條列：[{ "zh": "…", "en": "…", "audience": "employee" | "admin" }]
  items jsonb,
  cover_path text,                                  -- bulletin 儲存空間裡的封面圖
  attachments jsonb not null default '[]'::jsonb,   -- [{ "path", "name", "size", "type" }]
  link_url text,                                    -- 例如活動報名連結
  event_at timestamptz,                             -- 活動日期（「近期活動」用）
  pinned boolean not null default false,
  expires_at timestamptz,                           -- 到期後從公告欄收起來
  published_at timestamptz not null default now(),
  created_by uuid references public.users(id),
  updated_at timestamptz,
  updated_by uuid references public.users(id),
  slack_channel text,                               -- 發到群組的那則訊息（修改時改寫、刪除時收回）
  slack_ts text,
  seed_key text unique                              -- 開發者新增的系統更新公告用，避免重複新增
);

create index if not exists bulletin_posts_published_idx on public.bulletin_posts (published_at desc);

create table if not exists public.bulletin_reads (
  post_id uuid not null references public.bulletin_posts(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (post_id, user_id)
);

comment on table public.bulletin_posts is '首頁公告欄的公告（2026-12）。管理員、HR、老闆可以發布、修改、刪除。';
comment on table public.bulletin_reads is '誰讀過哪一則公告（公告欄分頁旁的未讀數字用）。';


-- 2. 權限 --------------------------------------------------------------------------
create or replace function public.is_bulletin_editor()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.users u
     where u.id = auth.uid() and coalesce(u.is_active, true)
       and (u.is_admin or u.is_finance or u.role = 'boss'));
$$;
revoke all on function public.is_bulletin_editor() from public, anon;
grant execute on function public.is_bulletin_editor() to authenticated;

alter table public.bulletin_posts enable row level security;
alter table public.bulletin_reads enable row level security;

drop policy if exists bulletin_posts_read on public.bulletin_posts;
create policy bulletin_posts_read on public.bulletin_posts
  for select to authenticated
  using (exists (select 1 from public.users u where u.id = auth.uid() and coalesce(u.is_active, true)));

drop policy if exists bulletin_posts_insert on public.bulletin_posts;
create policy bulletin_posts_insert on public.bulletin_posts
  for insert to authenticated with check (public.is_bulletin_editor() and created_by = auth.uid());

drop policy if exists bulletin_posts_update on public.bulletin_posts;
create policy bulletin_posts_update on public.bulletin_posts
  for update to authenticated using (public.is_bulletin_editor()) with check (public.is_bulletin_editor());

drop policy if exists bulletin_posts_delete on public.bulletin_posts;
create policy bulletin_posts_delete on public.bulletin_posts
  for delete to authenticated using (public.is_bulletin_editor());

drop policy if exists bulletin_reads_own on public.bulletin_reads;
create policy bulletin_reads_own on public.bulletin_reads
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

revoke all on public.bulletin_posts, public.bulletin_reads from anon;
grant select, insert, update, delete on public.bulletin_posts to authenticated;
grant select, insert, delete on public.bulletin_reads to authenticated;
grant all on public.bulletin_posts, public.bulletin_reads to service_role;

-- 網頁不能改「發在 Slack 哪裡」、seed_key、發布者（只有後台程式寫）
create or replace function public.bulletin_posts_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('anon', 'authenticated') then return new; end if;
  if tg_op = 'INSERT' then
    new.slack_channel := null;
    new.slack_ts := null;
    new.seed_key := null;
    new.published_at := now();
    return new;
  end if;
  new.slack_channel := old.slack_channel;
  new.slack_ts := old.slack_ts;
  new.seed_key := old.seed_key;
  new.created_by := old.created_by;
  new.published_at := old.published_at;
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end;
$$;

drop trigger if exists bulletin_posts_guard on public.bulletin_posts;
create trigger bulletin_posts_guard
  before insert or update on public.bulletin_posts
  for each row execute function public.bulletin_posts_guard();


-- 3. 未讀數字 ----------------------------------------------------------------------
create or replace function public.my_unread_bulletin_count()
returns int
language sql
stable
security definer
set search_path = public
as $$
  select case when auth.uid() is null then 0 else (
    select count(*)::int from public.bulletin_posts p
     where (p.expires_at is null or p.expires_at > now())
       and not exists (select 1 from public.bulletin_reads r where r.post_id = p.id and r.user_id = auth.uid())
  ) end;
$$;
revoke all on function public.my_unread_bulletin_count() from public, anon;
grant execute on function public.my_unread_bulletin_count() to authenticated;


-- 4. 儲存空間（封面圖、附件） ---------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('bulletin', 'bulletin', false, 10485760)
on conflict (id) do update set public = false, file_size_limit = 10485760;

drop policy if exists "bulletin read" on storage.objects;
create policy "bulletin read" on storage.objects
  for select to authenticated using (bucket_id = 'bulletin');

drop policy if exists "bulletin upload" on storage.objects;
create policy "bulletin upload" on storage.objects
  for insert to authenticated with check (bucket_id = 'bulletin' and public.is_bulletin_editor());

drop policy if exists "bulletin delete" on storage.objects;
create policy "bulletin delete" on storage.objects
  for delete to authenticated using (bucket_id = 'bulletin' and public.is_bulletin_editor());


-- 5. 第一則系統更新公告 ---------------------------------------------------------------
insert into public.bulletin_posts (seed_key, category, title, title_en, body, body_en, items, published_at)
values (
  'release-2026-12', 'update',
  '系統更新：近期新增的功能', 'System update: what''s new',
  '這幾個月系統陸續新增了下面這些功能。之後每次更新，也都會在公告欄的「系統更新」告訴大家。',
  'Here is what we added over the past few months. Every future update will be posted under "System update" on the bulletin board.',
  '[
    {"zh": "首頁新增「公告欄」：制度、系統更新、活動都會公告在這裡", "en": "New bulletin board on the home page for policies, system updates and events", "audience": "employee"},
    {"zh": "請假要填職務代理人，並由代理人先同意，假單才會送給主管簽核（在家工作也要）", "en": "Every leave request (including WFH) needs a proxy, who must agree before it goes to your approvers", "audience": "employee"},
    {"zh": "假單一核准就會在 Slack 請假群組發「新增假期」；每天的請假名單多了「未來假期」", "en": "Approved leave is announced in the Slack leave channel right away; the daily lists now include upcoming leave", "audience": "employee"},
    {"zh": "App 通知：在「設定」開啟後，手機或電腦會收到推播，App 圖示會顯示待處理數字", "en": "App notifications: turn them on in Settings to get push notifications and a badge with your to-dos", "audience": "employee"},
    {"zh": "2027/1/1 起才能請假（2026 年的日期不能送出）", "en": "Leave can only be requested for dates from 2027-01-01", "audience": "employee"},
    {"zh": "新同仁加入 Slack 後，可以直接跟 Minimon 申請開通系統帳號", "en": "New colleagues can ask Minimon in Slack to set up their account", "audience": "employee"},
    {"zh": "按摩名額想讓給特定同仁時，可以請管理員在後台「換人」", "en": "To give your massage spot to a specific colleague, ask an admin to reassign it", "audience": "admin"}
  ]'::jsonb,
  '2026-12-03 09:00+08'
)
on conflict (seed_key) do nothing;


-- 驗收：三列都要是「是」
select '公告欄的資料表' as 項目,
       case when to_regclass('public.bulletin_posts') is not null and to_regclass('public.bulletin_reads') is not null then '是' else '否' end as 結果
union all
select '公告欄的檔案空間（不公開）',
       case when exists (select 1 from storage.buckets where id = 'bulletin' and not public) then '是' else '否' end
union all
select '第一則系統更新公告',
       case when exists (select 1 from public.bulletin_posts where seed_key = 'release-2026-12') then '是' else '否' end;
