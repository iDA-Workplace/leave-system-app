-- ============================================================================
-- 系統更新公告：合併後在網站上勾選、修改、發布（2026-12 使用者決定）
-- ============================================================================
--
-- 以前：開發者把公告寫成 SQL → 使用者執行 → 網站發到群組。
-- 現在：開發者把這次所有新功能／修正寫成「草稿」，跟著程式一起合併（src/data/releaseDrafts.js）。
--       合併後，指定的人（release_publishers，目前只有使用者本人）打開公告欄會看到草稿：
--       可以改標題、開頭說明、每一項的中英文，勾選要發哪幾項 → 發布（發到請假群組＋App 推播），
--       或「這次不發」。不用再跑 SQL。
--
-- 這支做的事：
--   1. release_publishers：誰可以發系統更新草稿（看得到草稿的人）
--   2. release_note_log：哪些草稿已經發布或決定不發（不會再出現）
--   3. publish_release_note()、skip_release_note()：只有 release_publishers 的人能用
--
-- ⚠️ 執行完這支，還要另外執行一行，把自己加進 release_publishers（email 換成你登入系統的 email）：
--      insert into public.release_publishers (user_id) select id from public.users where email = '你的登入 email';
--    （這行不放進程式裡，避免個人資料出現在程式碼中）
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

create table if not exists public.release_publishers (
  user_id uuid primary key references public.users(id) on delete cascade
);
alter table public.release_publishers enable row level security;
revoke all on public.release_publishers from anon, authenticated;
grant all on public.release_publishers to service_role;

create table if not exists public.release_note_log (
  seed_key text primary key,
  action text not null check (action in ('published', 'skipped')),
  done_at timestamptz not null default now(),
  done_by uuid references public.users(id)
);
alter table public.release_note_log enable row level security;
revoke all on public.release_note_log from anon, authenticated;
grant all on public.release_note_log to service_role;

-- 我是不是可以發系統更新草稿
create or replace function public.is_release_publisher()
returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.release_publishers r join public.users u on u.id = r.user_id
                  where r.user_id = auth.uid() and coalesce(u.is_active, true));
$$;
revoke all on function public.is_release_publisher() from public, anon;
grant execute on function public.is_release_publisher() to authenticated;

-- 這些草稿裡，哪些已經處理過了（發布、不發，或以前就用 SQL 發過了）
create or replace function public.handled_release_notes(p_keys text[])
returns text[]
language sql stable security definer set search_path = public as $$
  select case when not public.is_release_publisher() then p_keys else
    coalesce(array_agg(k), '{}') end
    from unnest(p_keys) k
   where exists (select 1 from public.release_note_log l where l.seed_key = k)
      or exists (select 1 from public.bulletin_posts p where p.seed_key = k);
$$;
revoke all on function public.handled_release_notes(text[]) from public, anon;
grant execute on function public.handled_release_notes(text[]) to authenticated;

-- 發布：新增一則「系統更新」公告（之後由網站請後台發到群組＋推播，跟以前一樣只發一次）
create or replace function public.publish_release_note(
  p_seed_key text, p_title text, p_title_en text, p_body text, p_body_en text, p_items jsonb
)
returns uuid
language plpgsql volatile security definer set search_path = public as $$
declare
  v_id uuid;
  it jsonb;
begin
  if not public.is_release_publisher() then raise exception '只有指定的人可以發布系統更新'; end if;
  if coalesce(btrim(p_seed_key), '') = '' or coalesce(btrim(p_title), '') = '' then raise exception '請填標題'; end if;
  if exists (select 1 from public.release_note_log where seed_key = p_seed_key)
     or exists (select 1 from public.bulletin_posts where seed_key = p_seed_key) then
    raise exception '這份草稿已經處理過了';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then p_items := '[]'::jsonb; end if;
  for it in select * from jsonb_array_elements(p_items) loop
    if coalesce(btrim(it->>'zh'), '') = ''
       or coalesce(it->>'kind', 'new') not in ('new', 'fix')
       or coalesce(it->>'audience', 'employee') not in ('employee', 'admin', 'boss') then
      raise exception '每一項都要有中文內容，類型與對象要正確';
    end if;
  end loop;
  if jsonb_array_length(p_items) = 0 and coalesce(btrim(p_body), '') = '' then
    raise exception '至少要有一項，或寫一段說明';
  end if;

  insert into public.bulletin_posts (seed_key, category, title, title_en, body, body_en, items)
  values (p_seed_key, 'update', btrim(p_title), nullif(btrim(coalesce(p_title_en, '')), ''),
          coalesce(btrim(p_body), ''), nullif(btrim(coalesce(p_body_en, '')), ''),
          case when jsonb_array_length(p_items) = 0 then null else p_items end)
  returning id into v_id;
  insert into public.release_note_log (seed_key, action, done_by) values (p_seed_key, 'published', auth.uid());
  return v_id;
end;
$$;
revoke all on function public.publish_release_note(text, text, text, text, text, jsonb) from public, anon;
grant execute on function public.publish_release_note(text, text, text, text, text, jsonb) to authenticated;

-- 這次不發
create or replace function public.skip_release_note(p_seed_key text)
returns void
language plpgsql volatile security definer set search_path = public as $$
begin
  if not public.is_release_publisher() then raise exception '只有指定的人可以處理系統更新草稿'; end if;
  insert into public.release_note_log (seed_key, action, done_by) values (p_seed_key, 'skipped', auth.uid())
  on conflict (seed_key) do nothing;
end;
$$;
revoke all on function public.skip_release_note(text) from public, anon;
grant execute on function public.skip_release_note(text) to authenticated;


-- 驗收：要是「是」
select '系統更新草稿（網站上勾選發布）' as 項目,
       case when to_regclass('public.release_note_log') is not null
             and exists (select 1 from pg_proc where proname = 'publish_release_note') then '是' else '否' end as 結果;
