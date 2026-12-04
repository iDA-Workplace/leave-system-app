-- ============================================================================
-- 匿名意見箱：內容加密（2026-12 使用者選 A「系統加密」）
-- ============================================================================
--
-- 內容由 suggestion-box 這支 Edge Function 加密後才存進資料庫（金鑰在 Edge Function 的
-- SUGGESTION_SECRET），直接打開資料表或用 SQL 撈，只會看到「enc1:…」的亂碼。
-- 讀內容只能透過那支（老闆的收件匣、投稿人用代碼）。舊的明文會在老闆打開收件匣時順便加密。
--
-- 這支做的事：
--   1. 內容欄位的長度檢查放寬（加密後比原文長；5,000 字的上限改由 suggestion-box 檢查原文）
--   2. 投稿、查看、補充、回覆的資料庫函式只給後台程式用（網站一律經過 suggestion-box）
--      → 網站上沒辦法再直接存明文、或直接讀到內容
--   老闆「標記已處理／封存」不碰內容，維持原本的方式。
--
-- ⚠️ 順序：先執行這支 → 設定 SUGGESTION_SECRET、部署 suggestion-box → 再合併網站。
--    執行這支到合併網站之間，舊版網站的意見箱會暫時送不出去（幾分鐘）。
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

-- 1. 長度檢查：原本 1～5,000 字（明文），改成加密後的長度上限
do $$
declare c text;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.suggestion_messages'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) like '%length%' and conname <> 'suggestion_messages_body_len'
  loop
    execute format('alter table public.suggestion_messages drop constraint %I', c);
  end loop;
  if not exists (select 1 from pg_constraint where conname = 'suggestion_messages_body_len') then
    alter table public.suggestion_messages add constraint suggestion_messages_body_len
      check (length(btrim(body)) between 1 and 40000);
  end if;
end $$;

-- 2. 建立意見：只檢查不是空的（原文 5,000 字的上限由 suggestion-box 檢查）
create or replace function public.suggestion_create(p_body text)
returns text
language plpgsql volatile security definer set search_path = public as $$
declare
  body text := btrim(coalesce(p_body, ''));
  code text;
  sid uuid;
begin
  if length(body) = 0 then raise exception 'empty' using errcode = '22023'; end if;
  loop
    code := public.suggestion_random(12, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
    code := substr(code, 1, 4) || '-' || substr(code, 5, 4) || '-' || substr(code, 9, 4);
    begin
      insert into public.suggestions (code_hash) values (public.suggestion_hash(code)) returning id into sid;
      exit;
    exception when unique_violation then
    end;
  end loop;
  insert into public.suggestion_messages (suggestion_id, sender, body) values (sid, 'employee', body);
  return code;
end;
$$;
revoke all on function public.suggestion_create(text) from public, anon, authenticated;

create or replace function public.suggestion_submit(p_ticket text, p_body text)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  ok boolean;
begin
  if length(btrim(coalesce(p_body, ''))) = 0 then return jsonb_build_object('ok', false, 'code', 'empty'); end if;
  delete from public.suggestion_tickets where hash = public.suggestion_hash(p_ticket) returning true into ok;
  if ok is null then return jsonb_build_object('ok', false, 'code', 'invalid_ticket'); end if;
  return jsonb_build_object('ok', true, 'suggestion_code', public.suggestion_create(p_body));
end;
$$;

create or replace function public.suggestion_submit_trusted(p_body text)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
begin
  if length(btrim(coalesce(p_body, ''))) = 0 then return jsonb_build_object('ok', false, 'code', 'empty'); end if;
  return jsonb_build_object('ok', true, 'suggestion_code', public.suggestion_create(p_body));
end;
$$;

create or replace function public.suggestion_followup(p_code text, p_body text)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  sid uuid;
  body text := btrim(coalesce(p_body, ''));
begin
  if length(body) = 0 then return jsonb_build_object('ok', false, 'code', 'empty'); end if;
  select id into sid from public.suggestions where code_hash = public.suggestion_hash(p_code);
  if sid is null then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  insert into public.suggestion_messages (suggestion_id, sender, body) values (sid, 'employee', body);
  return jsonb_build_object('ok', true);
end;
$$;

-- 3. 只給後台程式（suggestion-box）用
revoke all on function public.suggestion_submit(text, text) from public, anon, authenticated;
revoke all on function public.suggestion_submit_trusted(text) from public, anon, authenticated;
revoke all on function public.suggestion_view(text) from public, anon, authenticated;
revoke all on function public.suggestion_followup(text, text) from public, anon, authenticated;
revoke all on function public.suggestion_reply(uuid, text) from public, anon, authenticated;
grant execute on function public.suggestion_submit(text, text) to service_role;
grant execute on function public.suggestion_submit_trusted(text) to service_role;
grant execute on function public.suggestion_view(text) to service_role;
grant execute on function public.suggestion_followup(text, text) to service_role;
grant execute on function public.suggestion_reply(uuid, text) to service_role;

-- 網站不再直接讀資料表（收件匣經過 suggestion-box 解密）
revoke select on public.suggestions, public.suggestion_messages from authenticated;


-- 驗收：兩列都要是「是」
select '網站不能直接投稿或讀內容（要經過加密的那支）' as 項目,
       case when not has_function_privilege('anon', 'public.suggestion_submit(text, text)', 'execute')
             and not has_function_privilege('authenticated', 'public.suggestion_view(text)', 'execute')
             and not has_table_privilege('authenticated', 'public.suggestion_messages', 'select')
            then '是' else '否' end as 結果
union all
select '內容欄位可以存加密後的文字',
       case when exists (select 1 from pg_constraint where conname = 'suggestion_messages_body_len') then '是' else '否' end;
