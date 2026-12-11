# 資料庫權限 — 測試

驗證 `migrations/20261110_security_lockdown.sql`：網站真的會做的操作（送假單、撤回、
一關／多關簽核、駁回、老闆不需審核、HR 代登與修改、同仁確認／異議、管理員改員工資料、
HR 改到職日、切換語言、Slack／排程等後台程式）都照常可以；偷改（把自己改成管理員、
自己核准假單、跳關、偽造審核紀錄、沒登入讀員工名單……）都被擋下來。共 49 項。

**不要在 Supabase 上跑。** 這是給本機 Postgres 16 用的：`00_stub.sql` 建立 Supabase 的替身，
資料表與權限規則照抄 2026-11 從正式資料庫匯出的內容。`10_tests.sql` 會先確認修正前的洞
真的存在，再套用 migration 跑測試。

```bash
createdb sect
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/00_stub.sql
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/10_tests.sql   # 要在 repo 根目錄執行（裡面用 \i 載入 migration）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/20_hr_admin_tests.sql   # 接著跑：20261112 HR 擁有管理員功能（共 71 項）
# 或者（另開一個資料庫，00 → 10 → 30）：20261117 假單資料權限＋附件不公開（共 73 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/30_privacy_tests.sql
# 或者（另開一個資料庫，00 → 10 → 40）：20261119 App 推播＋圖示數字（共 77 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/40_push_tests.sql
# 或者（另開一個資料庫，00 → 10 → 50）：20261120 只能請 2027/1/1 以後的假（8 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/50_leave_open_tests.sql
# 或者（另開一個資料庫，00 → 10 → 60）：20261121 新人從 Slack 申請開通（9 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/60_onboarding_tests.sql
# 或者（另開一個資料庫，00 → 10 → 40 → 70）：20261122 職務代理人必填＋先審批（25 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/40_push_tests.sql
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/70_proxy_tests.sql
# 或者（另開一個資料庫，00 → 10 → 80）：20261124 按摩預約管理員換人（18 項，會先載入按摩預約的 migration）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/80_massage_transfer_tests.sql
# 或者（另開一個資料庫，00 → 10 → 90）：20261203 首頁公告欄（19 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/90_bulletin_tests.sql
# 或者（另開一個資料庫，00 → 10 → 95）：20261204 匿名意見箱（29 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/95_suggestion_tests.sql
# 接著跑（00 → 10 → 95 → 96）：20261207 意見箱內容加密後，網站不能直接碰內容（9 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/96_suggestion_encryption_tests.sql
# 接著跑（00 → 10 → 95 → 96 → 97）：20261209 文字裡放 GIF（意見箱的 GIF 只給後台、考核的 GIF 跟著考核權限）（15 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/97_rich_media_tests.sql
# 或者（另開一個資料庫，00 → 10 → 90 → 98）：20261210 公告的提醒（17 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/98_bulletin_reminders_tests.sql
# 或者（另開一個資料庫，00 → 10 → 99）：20261212 年度業績里程碑「升級之路」（20 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/99_milestones_tests.sql
# 或者（另開一個資料庫，00 → 10 → 90 → a0）：20261214 系統更新草稿（網站上勾選、修改、發布）（9 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/a0_release_drafts_tests.sql
# 或者（另開一個資料庫，00 → 10 → b0）：20261216 不能有時間重疊的假單、Slack 表單只算一次、叫醒排程、特休餘額 2027 年以前算 2027 年（23 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/b0_leave_overlap_tests.sql
# 或者（另開一個資料庫，00 → 10 → 40 → 70 → c0）：20261217 一人部門：職務代理人可以選 N/A（9 項）
psql -d sect -v ON_ERROR_STOP=1 -f supabase/tests/security/c0_no_proxy_tests.sql
```

最後會列出每一項 PASS／FAIL；有任何 FAIL 會以錯誤結束。
