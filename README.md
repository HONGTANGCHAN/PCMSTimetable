# 我的課表

純 HTML、CSS、JavaScript 的課表應用。未登入時優先讀取 D1 公開班級課表，API 不可用時才使用內建離線資料；登入後改由 Cloudflare Workers + D1 讀寫屬於你帳號的課表（JWT 驗證、PBKDF2 密碼雜湊）。

## 功能

- 本週課表總覽與每日課表
- 即時上課 / 下課倒數
- 倒數頁即時天氣、今日溫度預測，以及澳門暴雨與熱帶氣旋警告（Open-Meteo 直連；SMG RSS 經
  Worker 的 `GET /api/weather-warning` 代理，因為 `rss.smg.gov.mo` 不發 CORS 標頭）
- 假期倒數與校曆事件
- 深色 / 淺色 / 跟隨系統主題
- 公開設定頁、班級選擇與儲存管理
- 雲端帳號：Email 驗證碼註冊 / 登入 / 登出，課表存於 D1（首次登入自動匯入示範課表）
- 管理員後台（僅 `role = 'admin'` 帳號可見）：管理全局考試 / 假期 / 活動，即時反映到月曆
- 課表調整（管理員後台分頁）：調整指定班級的整週課表，全班學生下次載入自動同步
- 個人班別：首次登入選擇班別並存於 D1，月曆只顯示全校與自己班別的考試 / 假期
- 回饋 / 聯絡：設定頁可直接提交 Bug、功能建議或其他意見，存於 D1 並經 Resend 通知支援團隊；管理員可在後台查看、更新修復狀態並以 `@pcmstimetable.com` 寄件者回覆

## 資料來源

- 班級、課表、假期與活動：`data/demo-data.js`（離線 fallback）
- 個人課表：`worker/` 內的 Cloudflare Workers API + D1（登入後使用；讀寫經 `scripts/utils/api.js`）
- 班級課表模板：D1 的 `class_timetables` 表；可參考 `worker/seed/example.sql` 的範例格式自行匯入
- 註冊驗證碼：Workers KV + Resend（驗證碼 5 分鐘有效）
- 使用者回饋：`POST /api/feedback` 寫入 D1 `feedback` 表 + Workers KV 防刷 + Resend；管理員經 `GET /api/admin/feedback` 與 `POST /api/admin/feedback/:id/reply` 查看及回覆
- 全局月曆事件：D1 的 `global_events` 表，由管理員後台維護；所有用戶（含未登入）經 `GET /api/events` 讀取
- 用戶班別：D1 的 `users.class_name`，經 `PUT /api/user/class` 更新

## 執行（前端）

```powershell
python -m http.server 5500
```

再開啟 `http://127.0.0.1:5500/`。

> ⚠ 請用 `http://127.0.0.1:5500` 或 `http://localhost:<port>` 開啟，不要直接用 `file://` 雙擊
> `index.html`：`file://` 的來源會被 CORS 擋住，無法呼叫 API。
> 本機開發用哪個埠都可以（例如 `python -m http.server 8000`）：Worker 會自動放行
> `localhost` / `127.0.0.1` 的所有埠，不必再改 `worker/wrangler.toml` 的 `ALLOWED_ORIGINS`。
> 另外，`python -m http.server` 會提供專案根目錄所有檔案（包括 `worker/`），只適合本機開發；
> 正式部署請只發佈前端檔案，或確認 Cloudflare Pages 的 `_redirects` 已生效。

## 執行（後端）

完整步驟見 [`worker/README.md`](worker/README.md)。快速版：

```powershell
cd worker
npm install
npx wrangler d1 execute pcmstimetable --local --file=./schema.sql
npx wrangler dev            # http://127.0.0.1:8787
```

如果不想連接 Cloudflare，可用離線假 D1 起同款 API：

```powershell
cd worker
node test/dev-server.mjs    # http://127.0.0.1:8787（資料存在記憶體，重啟即清空）
```

前端 API 網址在 `scripts/config/app-config.js`：`localhost` / `127.0.0.1` / `[::1]` 自動連
`http://127.0.0.1:8787`，正式網域自動連 `https://api.pcmstimetable.com`，不需要部署前手改。

## 測試

```powershell
cd worker
npm test        # API 煙霧測試 + 安全設定檢查 + 前端整合測試 + 天氣警告解析測試
```

## 上線安全設定

- 只部署前端檔案；若由 Cloudflare Pages 部署 repo 根目錄，`_redirects` 會封鎖 `/worker/*`、`/.idea/*`、`/README.md`、`/.env` 等路徑，並由 `404.html` 提供自訂錯誤頁。
- 根目錄 `.gitignore` 已排除 `.env`、`worker/.dev.vars`、`worker/.wrangler/` 與 `worker/node_modules/`；切勿把 `.dev.vars` 提交或上傳。
- `_headers` 的 CSP `connect-src` 只允許同源、`https://api.pcmstimetable.com` 與 Open-Meteo。
- Worker 機密（`JWT_SECRET`、`RESEND_API_KEY`）用 `npx wrangler secret put ...` 設定；管理員回饋信箱由環境變數 `ADMIN_EMAILS`（逗號分隔）讀取，寄件者可用 `RESEND_FROM` 覆寫，詳見 [`worker/README.md`](worker/README.md)。
- 若 API Key 曾外洩或提交過，請立刻到 Resend 撤銷並重新產生，再用 `wrangler secret put` 更新；`JWT_SECRET` 也應使用高強度隨機值。

## 私隱

- 未登入：只向 API 請求公開班級課表，不傳送個人帳號資料
- 登入：電郵（帳號）、姓名與密碼會送到 Cloudflare Workers；密碼以 PBKDF2 雜湊後才寫入 D1，永不儲存明文
- 本機 localStorage 只存 JWT、帳號資料快取、課表快取與偏好設定

## 管理員

在 D1 把某位用戶設為管理員後，該帳號的設定頁會出現「管理後台」入口，內含活動管理、課表調整與回饋管理（可更新修復狀態並以 `@pcmstimetable.com` 寄送回覆）：

```powershell
cd worker
npx wrangler d1 execute pcmstimetable --local `
  --command "UPDATE users SET role='admin' WHERE username='you@example.com';"
```

詳細步驟與重新初始化本機資料庫的方法見 [`worker/README.md`](worker/README.md)。

## 開源版本的安全處理

這個開源版本已排除或改成範例內容：

- 不包含 `worker/.dev.vars`、`worker/.wrangler/`、`node_modules/` 與正式部署輸出。
- `worker/wrangler.toml` 的 D1 / KV ID、管理員信箱已改成占位符，部署前請填入自己的設定。
- 專案保留了公開示範網域 `pcmstimetable.com`（見 `scripts/config/app-config.js`、`_headers`、`worker/wrangler.toml` 與 Worker 寄件者規則）；部署自己的版本時請一併改成你的網域。
- 不包含正式環境 seed SQL、真實教師姓名、個人頭像或 Instagram 連結；`data/demo-data.js` 已改用合成教師名稱。
- 請勿把任何 API Key、JWT Secret、密碼或正式資料庫匯出檔提交到 Git。
- 若發現安全問題，請先依 [`SECURITY.md`](SECURITY.md) 私下聯絡維護者。

## 授權

本專案採用 Creative Commons 姓名標示－相同方式分享 4.0 國際（CC BY-SA 4.0），詳見 [`LICENSE`](LICENSE)。
