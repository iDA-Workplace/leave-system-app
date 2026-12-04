-- ============================================================================
-- 文字裡可以放 GIF（2026-12 使用者決定）
-- ============================================================================
--
-- 公告的內文、匿名意見箱、考核的自評與主管評語，都可以在文字中間插 GIF。
-- 存法：GIF 自成一行寫成 `![](<來源>)`，原本的文字欄位不用改，舊資料照常顯示。
--   公告       → 放在原本的 bulletin 儲存空間（這支不用動）
--   意見箱     → 新的 suggestion-media 儲存空間；GIF 用意見箱同一把金鑰加密後才存，
--                只有 suggestion-box 這支 Edge Function 讀得到（網站、SQL 都只看到亂碼）
--   考核       → 新的 review-media 儲存空間；看得到那份考核的人才看得到裡面的 GIF
--
-- 這支做的事：
--   1. 建立 suggestion-media 儲存空間（不公開、沒有任何網站權限，只給後台）
--   2. suggestion_media 記錄每張 GIF「有沒有真的送出」，上傳了卻沒送出的隔天清掉
--      （為了匿名，只記日期，不記幾點幾分）
--   3. 建立 review-media 儲存空間與權限
--
-- ⚠️ 順序：先執行這支 → 部署 suggestion-box、send-slack-notification、slack-interactions → 再合併網站。
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

-- 1. 意見箱的 GIF 儲存空間（只給後台：不建立任何 authenticated／anon 的權限） ----------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('suggestion-media', 'suggestion-media', false, 6291456)
on conflict (id) do update set public = false, file_size_limit = 6291456;


-- 2. 意見箱 GIF 的紀錄 ---------------------------------------------------------------
create table if not exists public.suggestion_media (
  id uuid primary key default gen_random_uuid(),
  created_on date not null default public.taipei_today(),
  attached boolean not null default false
);
alter table public.suggestion_media enable row level security;
revoke all on public.suggestion_media from anon, authenticated;
grant all on public.suggestion_media to service_role;

-- 還沒用掉的投稿券是否有效（不會用掉它）：寫新意見時上傳 GIF 用
create or replace function public.suggestion_ticket_valid(p_ticket text)
returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.suggestion_tickets where hash = public.suggestion_hash(p_ticket));
$$;
revoke all on function public.suggestion_ticket_valid(text) from public, anon, authenticated;
grant execute on function public.suggestion_ticket_valid(text) to service_role;

-- 新增一筆 GIF 紀錄；今天上傳的張數超過上限就回傳 null
create or replace function public.suggestion_media_create(p_limit int)
returns uuid
language plpgsql volatile security definer set search_path = public as $$
declare
  v_id uuid;
begin
  -- 同時有很多人上傳時，一個一個來，張數才算得準
  perform pg_advisory_xact_lock(hashtext('suggestion_media_create'));
  if (select count(*) from public.suggestion_media where created_on = public.taipei_today()) >= p_limit then
    return null;
  end if;
  insert into public.suggestion_media default values returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.suggestion_media_create(int) from public, anon, authenticated;
grant execute on function public.suggestion_media_create(int) to service_role;

-- 清掉「前天以前上傳、卻一直沒送出」的 GIF 紀錄，回傳它們的編號（檔案由 suggestion-box 刪）
create or replace function public.suggestion_media_cleanup()
returns uuid[]
language sql volatile security definer set search_path = public as $$
  with gone as (
    delete from public.suggestion_media
     where not attached and created_on < public.taipei_today() - 1
    returning id
  )
  select coalesce(array_agg(id), '{}') from gone;
$$;
revoke all on function public.suggestion_media_cleanup() from public, anon, authenticated;
grant execute on function public.suggestion_media_cleanup() to service_role;


-- 3. 考核的 GIF 儲存空間 ---------------------------------------------------------------
--   路徑：<參與者編號>/<時間>-<亂數>.gif
--   看得到那份考核（annual_review_participants 那一列）的人，才能上傳與讀取裡面的 GIF
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('review-media', 'review-media', false, 5242880, array['image/gif'])
on conflict (id) do update set public = false, file_size_limit = 5242880, allowed_mime_types = array['image/gif'];

drop policy if exists "review media read" on storage.objects;
create policy "review media read" on storage.objects
  for select to authenticated using (
    bucket_id = 'review-media'
    and exists (select 1 from public.annual_review_participants p where p.id::text = (storage.foldername(name))[1])
  );

drop policy if exists "review media upload" on storage.objects;
create policy "review media upload" on storage.objects
  for insert to authenticated with check (
    bucket_id = 'review-media'
    and exists (select 1 from public.annual_review_participants p where p.id::text = (storage.foldername(name))[1])
  );


-- 驗收：三列都要是「是」
select '意見箱的 GIF 空間（不公開）' as 項目,
       case when exists (select 1 from storage.buckets where id = 'suggestion-media' and not public) then '是' else '否' end as 結果
union all
select '意見箱 GIF 只有後台讀得到',
       case when to_regclass('public.suggestion_media') is not null
             and not has_function_privilege('anon', 'public.suggestion_ticket_valid(text)', 'execute')
             and not has_function_privilege('authenticated', 'public.suggestion_media_create(int)', 'execute')
            then '是' else '否' end
union all
select '考核的 GIF 空間（不公開）',
       case when exists (select 1 from storage.buckets where id = 'review-media' and not public) then '是' else '否' end;
