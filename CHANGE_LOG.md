# CHANGE_LOG — vsbadge（深資童軍進度及行政平台）

記錄每次發佈的日期與影響範圍。詳細技術文件見 `operations/`；部署步驟見 `DEPLOY_GUIDE_FOR_TROOPS.md`。

## 2026-12-05 — 共用 GS v9.9（待雙前端驗收）

以 Portal main `8fc772b2` 的完整 Unified v9.8 為底，保留 v9.8 的歷史資料保護及身份驗證，合併 BADGE PR #46 私隱修補；兩端版本識別統一 v9.9。Proxy 的短 token 檢查仍在網站端。

本地通過 BADGE 全套測試，並以 v9.9 候選 GS 運行 Portal Unified 合約測試（調整版本及 GET key 測試；未驗證 Portal 尚未更新的下載生成物）。**Portal repo 現仍是 v9.8，必須同步其 GS／生成物後另行測試，避免舊版覆蓋修補。** 真實 Google Sheet、BOOK 及兩個正式前端尚未驗收。

部署時使用本 repo 的完整 `apps-script/Code.gs`；現有發布狀態仍要求執行 `initializeSheets()` 更新版本標記並補缺失結構，再部署新版本。此為初始化函數，**不是執行 SHEEP**；仍需先備份並在測試旅團驗證。v9.9 保留 v9.8 初始化不刪除歷史身份列的行為。僅靠 API key 的舊式進度寫入不再接受，已簽名或有權限 session 寫入保留。

## 2026-12-05 — 私隱與權限修補（待部署）

- 加強 Proxy 登入憑證基本檢查；GAS 載入須有有效 API key 和 session。未知 GET action 維持拒絕，不回傳資料。
- 團員及未獲勾選權的執委只可讀自己的私人履歷、申報及其他獎章；領袖及已授權執委仍可審閱。全團進度開放設定不會開放其他人的私人履歷。
- 一般進度寫入必須使用有權限的登入 session；已驗證的上游簽名寫入保留。舊式只靠 API key 寫入的外部整合須改用簽名或有權限的 session，請部署前核對。
- 不改工作表結構或版本；各旅團須更新並重新部署 Apps Script，網站 Proxy 更新亦須部署後生效。現有已部署的舊版不會自動修復。

## 2026-11-20 — 完整 Unified GS 共用版（v9.7）

**版本來源**：先讀取 `playerkousas-rgb/vs_portal` 公開 `apps-script/UnifiedCode.gs`（main commit `3203b52`，9,178 行，baseline GS v9.6），以此完整 Portal + BADGE 後端為底；不是以 2,700 行輕量 BADGE GS 取代 Unified。`apps-script/Code.gs` 現為完整 9,000+ 行共用後端，單一 GS 同時服務兩個前端及同一張 Sheet。

**修正**：新增 `progressAll`，由登入 session 解析真實角色後，重用 BADGE `loadProgressData()` 直接讀取「成員名單／進度追蹤／其他獎章／待批完成／活動履歷」等 BADGE 分頁。讀全團權限沿用 Unified 角色 scope；一般 member 只在 `SystemConfig.allow_member_view_others=true` 時獲准。回應帶 `viewScope:'troop'`、各資料集、counts、GS version/revision；拒絕回 `TROOP_VIEW_DENIED`，不回 roster。現有 `load`／`loadMine` 行為不改，Portal 行政 `loadDb` envelope 路徑亦保留，未遷移或覆寫任何表。

**相容性／驗證**：保留 Unified 的 Portal 與 BADGE dispatch、初始化和功能；補回 `ecStatus` 的版本核對契約。`progressAll` 需由 Portal 使用有效 BADGE/Unified session 呼叫；Portal 前端仍需改為讀此 BADGE 投影，之後才可驗證其畫面讀全團。更新 GS 後需執行 `initializeSheets()` 並部署新版本；v9.7 是候選共用版本，未代表 0082 已部署或 Portal 已驗收。

## 2026-11-20 — 後端 revision＋`sync:check`（兩個前端、同一份後端，邊份較新機械化判斷）

**影響範圍**：`apps-script/Code.gs`（新增 `VS_GS_REVISION`，`getVsGsReleaseStatus()`／load 回報 `revision`）、新增 `scripts/compare-backends.mjs` 及 `npm run sync:check`、新增 `tests/backend-parity.test.mjs`、`docs/PORTAL_SYNC.md`（§1.1 對齊規則、架構說明、卡片路線標為舊版兼容）、`docs/PORTAL_INTEGRATION.md` 說明。**沒有**改動任何 GAS action、Proxy 白名單、Sheet 結構、Portal 參數或 role 名。

**行為改變**

- 後端多回一個 `revision`（ISO 日期），純識別用途；`gsVersion`、`channel`、初始化欄位不變，舊前端可忽略。
- `npm run sync:check -- --portal ../vs_portal` 會比對 vsbadge `apps-script/Code.gs` 同 portal `apps-script/unified-src/manifest.json` 記錄嘅 vendored baseline：hash 相同＝對齊；否則依 `revision` → 版本 → 人手，印出邊份較新同要做咩。離開碼 0／2／3 方便日後接入 CI。
- 文件寫明：兩個前端各自直接讀同一份後端，portal 唔需要卡片深連結；落後一方跟貼較新版本，唔准分叉。

**部署**：重貼 `Code.gs` 後照常 `initializeSheets()` 及「新版本」部署；`revision` 唔需要初始化、亦唔會影響現有資料。portal 側更新 vendored baseline 時，`manifest.json` 嘅 `baseline` 要同時記錄 `revision`／`commit`／`sha256`。

**驗證**：`npm run lint && npm test`（新增 `tests/backend-parity.test.mjs` 6 項：識別欄位、版本比較、hash 相同、revision 判斷、退回路徑、manifest 讀取）。

## 2026-11-20 — 後端頻道標籤（避免把試作後端誤報「已核對」）

**影響範圍**：`apps-script/Code.gs`（`getVsGsReleaseStatus()` 新增 `channel`、Script Property `RELEASE_CHANNEL`、選單「🧪 標記／取消試作頻道」）、`api/_registry.js`（可選 `TROOP_<ID>_CHANNEL`）、`api/troops.js`（additive `channel` 欄位）、`index.html`（版本公告顯示）、`tests/release-version.test.mjs`、`tests/request-review.test.mjs`、文件。**沒有**改動任何既有 GAS action、Proxy 白名單、Sheet 結構、Portal 對接參數或 role 名；API Key、帳戶、進度資料不受影響。

**行為改變**

- 公告由「只睇版本」改為「版本＋頻道」：後端若回報 `channel`（非 `release`）或有 `unifiedGsVersion`，或者管理員在 Registry 宣告 `TROOP_<ID>_CHANNEL`，公告會顯示紫色「🧪 試作後端」並說明只作測試、結果要 readback、驗收前要回滾正式 `Code.gs`；之后嘅 `load` 亦會保持 🧪，唔會跌返綠燈。
- 未宣告頻道的旅團**完全不受影響**：`/api/troops` 回應仍然係 `{ name, en }`，公告仍然係原本嘅綠色「✅ 已核對」。
- 用途：0082 已轉用 `vs_portal` 的 `UnifiedCode.gs`（`v9.6-u1-test`，isolated test）。它保留 `VS_GS_VERSION = 'v9.6'` 及同一初始化紀錄，所以只靠版本比對會誤報「已核對」；現在可以由 Registry 或 GAS 明確標示頻道。

**部署**：
1. 重貼 `Code.gs` 後，用選單「🧪 標記／取消試作頻道」＝正式開關（只寫 Script Property `RELEASE_CHANNEL`，不寫 Sheet、不改資料）。
2. 未更新 `Code.gs` 嘅旅團（或 vendor 咗舊 baseline 嘅 `UnifiedCode.gs`）可暫用 Vercel `TROOP_<ID>_CHANNEL=isolated-test-only` 過渡；GAS 回報優先。
3. 新 `Code.gs` SHA-256：`3daa4cd66a4963eb953922606d6a2690b6897b202ed7c5636c736fc3a1889cfe`；portal 嘅 vendored baseline 需同步更新。詳見 `docs/PORTAL_SYNC.md` §10.6。

**驗證**：`npm run lint && npm test`（新增 Registry 頻道、公告 🧪 及「唔會跌返綠燈」回歸；`/api/troops` 未宣告時契約不變）。

## 2026-11-12 — GS v9.6 PBKDF2 簽章及版本核對修正

修正 Apps Script PBKDF2 的 HMAC 參數類型，避免初始化及密碼操作報錯；前端和 GS 發佈識別同步更新為 v9.6，確保舊 v9.5 不再被誤認為最新。更新 Code.gs、執行 initializeSheets()，再以新版本部署，然後重新檢查。保留現有資料及 API Key。曾自行修改 PBKDF2 的雜湊可能不相容，請先備份並參考 `operations/PBKDF2_GAS_SIGNATURE_FIX.md`，不要刪除帳號或重建試算表。

## 2026-11-05 — GS v9.5 修正 PBKDF2 登入逾時＋審批／申請寫入（VSBOOK 對接）

**影響範圍**：`apps-script/Code.gs`（`VS_GS_VERSION` 升至 v9.5）、`api/proxy.js`（slow_password_kdf 日誌）、`index.html`（timeout 鏈、未更新 GS「此版本登入會逾時」提示、公告）、測試與文件。工作表欄名／結構、旅系統接入協定（sig／ALLOW_LOCAL_LOGIN）、Proxy action 白名單不變。

**行為改變**

- 登入逾時根因修復：Apps Script 每輪 PBKDF2 迭代都係一次 `Utilities.computeHmacSha256Signature()` 呼叫，120,000 迭代實測 12–20 秒，撞正 Proxy 45s 上游逾時只係時間問題。新雜湊改用 **10,000 迭代**（約 1–2 秒）；驗證接受範圍放寬做 **1,000–2,000,000** 並一律用雜湊自帶 iter。舊 64-hex 同 `pbkdf2$120000$` 帳號照用原密碼登入，成功一次後**透明改寫**做新次數（一次性額外 KDF），毋須重設密碼或清資料。
- 防枚舉／配額：dummy 雜湊改用 `CacheService` 重用 6 小時（key 帶迭代次數）；帳號不存在／鎖定中一律做**恰好一次** KDF 先回中性訊息（鎖定路徑唔再 0-KDF 提早 return）。每條登入路徑恰好 1 次驗證 KDF，由 `tests/login-kdf.test.mjs` 逐條斷言。
- 可觀測性：新增 `benchmarkPasswordKdf()`（Apps Script 原路徑實測 120,000 vs 10,000 毫秒，選單「⏱️ 密碼 KDF 速度測試」）；Proxy 密碼操作慢過 8s／逾時記 `slow_password_kdf`（只含 metadata）；登入成功回應增補 `gsVersion`。前端 `apiRequest` 預設 timeout 45s→**58s**（大過 Proxy 上限 55s、細過 Vercel 60s，唔再互相打架）；未更新 GS 旅團喺公告同登入錯誤訊息顯示「此版本登入會逾時」。
- VSBOOK 對接修正：`handleReviewRequest` 批准 `OT-*` 改寫「其他獎章」（Upsert，`handleLoad.otherBadges` 即時可見），其餘項目經 `handleSave` Upsert 唔再重覆列；`handleRequestComplete` 同一 `(ymis,itemId)` pending 冪等去重（更新申請日期／證明、回傳既有 request_id），支援批次 `body.items[]`（向下相容單筆）。`GET /api/troops` 契约不變；Proxy 繼續受理冇 Origin／Sec-Fetch-Site 嘅伺服器對伺服器請求。

**資料與部署**：冇新增工作表／欄位／action。更新 Code.gs 後照慣例執行一次 `initializeSheets()`（只做增補、記錄版本、保留所有資料及 API Key）再「新版本」部署；前端公告「重新檢查」至綠色已核對。**唔好回退舊 Code.gs**（舊驗證下限會拒絕已升級嘅 10,000 迭代雜湊）。實測方法、各路徑成本表、部署步驟詳見 `operations/PBKDF2_LOGIN_TIMEOUT.md`。

**驗證**：`npm run lint && npm run check && npm test`（新增 `tests/login-kdf.test.mjs` 7 項、`tests/request-review.test.mjs` 8 項；既有測試嘅迭代次數全部改為由 GS 常數推導，唔硬編碼）＋ `npm run build && npm run test:build`；e2e 172 項通過。

## 2026-11-02 — GS v9.4 登入安全強化（A3／A5／A17）

**影響範圍**：`apps-script/Code.gs`（`VS_GS_VERSION` 升至 v9.4）、`index.html`（前端公告、忘記密碼流程與中英字串）、測試與文件、新增 `.github/workflows/ci.yml`。`api/` Proxy 白名單、旅系統接入協定（sig／ALLOW_LOCAL_LOGIN）、深資綱要與後台查詢顯示不變。

**行為改變**

- 密碼儲存：新設密碼（開戶、批量開戶、審批初始密碼、自行改密、領袖重設、電郵重設）一律以 PBKDF2-HMAC-SHA256（120,000 迭代＋每用戶 16-byte 隨機鹽，格式 `pbkdf2$<iter>$<salt>$<dk>`）儲存；舊 64-hex 雜湊成功登入時自動升級，密碼不變。跨節點匯出／匯入（`upsertUser`／`importUsers`）同時接受雙格式，與仍使用舊格式的節點互通。
- 登入鎖定：同一帳號連續 5 次失敗鎖定 15 分鐘（Script Properties `LOGIN_FAIL:<ymis>`；正確密碼於鎖定期間同樣拒絕），成功登入清零；鎖定寫審計 `login_locked`。自行改密後撤銷其他裝置登入（保留當前登入）；領袖重設／電郵重設成功清鎖、撤銷全部登入且可即時用新密碼登入，領袖重設同時要求下次登入改密碼。
- 防探測（只限未登入公開入口）：登入失敗一律「帳號或密碼錯誤」（帳號不存在時執行假 KDF 對齊時序）；申請重設碼在帳號不存在／未登記電郵／寄件失敗／成功寄出四種情況一律回同一句中性訊息「如該帳號已登記電郵，重設碼會寄到登記電郵，請於 15 分鐘內輸入。如收唔到信，請先檢查垃圾郵件，再聯絡領袖協助。」領袖登入後的後台成員名單／電郵查詢顯示不變。
- 領袖重設授權：重設密碼的權限檢查收緊到處理函數本身（以經核實的管理員角色核查）——不可跨級或同級重設（例如副團長不可重設團長、管理員不可重設管理員），成員不可重設任何人，保留帳號不可被重設；被拒時目標帳號雜湊完全不改。
- 忘記密碼 UX：登入頁入口更顯眼；只需輸入 YMIS 或登記電郵其中一項；重設碼改為 8 位數字（可貼上、自動去空格；只存與 API Key 加鹽雜湊、15 分鐘、最多 5 次、單次使用、既有限速不變）；新增「收唔到信？」逐步指引（垃圾郵件 → 登記電郵 → 領袖／部署者）；失敗一律提示「重設碼不正確或已過期，請重新申請」，並按介面語言顯示；成功後回到登入頁以新密碼登入（新密碼至少 4 位）。
- 忘記密碼維持只有三條路：① 未登記電郵成員由領袖在「👥 用戶管理」重設；② 已登記電郵帳號自助電郵重設；③ 預設管理員帳戶按既定上報流程處理。沒有新增後門或 GAS 重設函數。

**資料與部署**

- 沒有新增工作表、欄位或 Proxy action。密碼雜湊仍存於「使用者」表既有 `password_hash` 欄（內容格式改為雙格式兼容）；登入失敗計數只存 Script Properties。
- 部署慣例更新：「毋須初始化」今後只代表該版本沒有新增必要表／欄；建議每次覆蓋 `Code.gs` 後都執行一次 `initializeSheets()`（只做增補：建表、補空白表頭、補缺失列；可安全重跑，不刪除或改寫既有資料），再以「新版本」重新部署。由 v9.3 以前跨版本升級時必須初始化一次，以補建 v9.3 的「密碼重設」工作表。本版保持前端 `initializeRequired: true`，旅團需初始化並在公告重新檢查至綠色「✅ 已核對」。
- 兼容：升級前已寄出、未過期的舊 6 位重設碼（15 分鐘窗內）仍可完成重設；前端保留舊 GS 回應的兼容分支。注意舊版 GS 無法驗證新版雜湊，如回退 Code.gs 至 v9.3，已自動升級雜湊的帳號需由領袖以舊版重設密碼一次才能登入，故建議只向前升級。

**驗證**：`npm run lint && npm run check && npm test`（含新增 `tests/auth-hardening.test.mjs` 10 項安全回歸）＋ `npm run build && npm run test:build`；CI `.github/workflows/ci.yml`（SHA-pin actions、Node 22）跑同一套檢查。

## 2026-11-02 — GS v9.3 忘記密碼（自助重設）

**影響範圍**：`apps-script/Code.gs`（新增「密碼重設」工作表、`requestPasswordReset`／`completePasswordReset` 公開 action、MailApp 寄件）、`index.html`（登入頁「🔑 忘記密碼？」三步流程）、`api/proxy.js` 公開白名單新增上述兩個 action。

**行為改變**：已登記電郵帳號可在登入頁自助重設密碼（電郵驗證碼 15 分鐘有效、最多 5 次、只存加鹽雜湊）；未登記電郵帳號由領袖在「👥 用戶管理」重設（不建立待批請求）；重設成功撤銷所有既有登入。

**資料與部署**：更新 `Code.gs` 後執行一次 `initializeSheets()` 補建「密碼重設」工作表及欄位（可安全重跑，其餘資料保留）；首次寄件需授權「以你名義傳送電郵」。

## 2026-10-24 以前

v9.2 及更早版本的詳細紀錄保留於 `README.md`、 `DEPLOY_GUIDE_FOR_TROOPS.md` 及 `operations/TROOP_LINK_UPGRADE.md`，本檔不重覆改寫歷史。
