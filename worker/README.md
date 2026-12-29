# PCMSTimetable API（Cloudflare Workers + D1）

真實後端 API：Email 驗證碼註冊 / 登入（PBKDF2 + JWT）、課表讀寫、測驗成績。
註冊驗證碼存於 Workers KV，透過 Resend API 寄送；程式不需要額外 npm 依賴。

## 檔案

| 檔案 | 用途 |
| --- | --- |
| `wrangler.toml` | Worker 設定與 D1 / KV 綁定 |
| `src/index.js` | 完整 API 程式碼 |
| `schema.sql` | D1 建表語句 |
| `seed/example.sql` | 合成範例班級課表與校曆事件（可重複匯入） |
| `package.json` | `wrangler` 指令腳本 |
| `test/smoke.mjs` | 離線煙霧測試（假 D1，不需網絡） |

## 一、安裝與登入

```bash
cd worker
npm install
npx wrangler login
```

## 二、建立 / 取得 D1 database_id

你已在 Cloudflare 建立 `pcmstimetable`，把它的 ID 填進 `wrangler.toml`：

```bash
npx wrangler d1 list
```

或者在 Dashboard → Workers & Pages → D1 → `pcmstimetable` 頁面複製 Database ID，
取代 `database_id = "REPLACE_WITH_YOUR_D1_DATABASE_ID"`。

## 三、建立資料表

```bash
# 正式 D1
npx wrangler d1 execute pcmstimetable --remote --file=./schema.sql

# 本機模擬的 D1（wrangler dev 用）
npx wrangler d1 execute pcmstimetable --local --file=./schema.sql
```

驗證：

```bash
npx wrangler d1 execute pcmstimetable --remote \
  --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
```

亦可直接把 `schema.sql` 貼到 Dashboard 的 D1 Console 執行。

### 匯入範例班級課表

建立資料表後，可先匯入合成範例資料確認格式：

```bash
# 本機模擬
npx wrangler d1 execute pcmstimetable --local \
  --file=./seed/example.sql

# 正式 D1
npx wrangler d1 execute pcmstimetable --remote \
  --file=./seed/example.sql
```

此 seed 只會取代 `示例班` 的課表及對應範例事件，可安全重複執行。正式環境的真實班級資料不包含在開源 repo 中。

## 四、設定 Worker 機密與 KV

`wrangler.toml` 已包含 `TIMETABLE_KV` 綁定。若你自己的 Cloudflare 帳號尚未建立，
建立 KV namespace 後把 ID 填進 `[[kv_namespaces]]`：

```bash
npx wrangler kv namespace create TIMETABLE_KV
```

Resend API Key 必須存成 Worker secret，不要寫入 `wrangler.toml`：

```bash
npx wrangler secret put RESEND_API_KEY
```

寄件者預設為 `no-reply@pcmstimetable.com`，可用 `RESEND_FROM` 環境變數覆寫。
該寄件網域必須先在 Resend Dashboard → Domains 完成 SPF / DKIM 驗證，否則寄信會失敗。
管理員回饋回覆會強制檢查寄件者地址必須以 `@pcmstimetable.com` 結尾；若 `RESEND_FROM`
設定成其他網域，系統會改用 `no-reply@pcmstimetable.com`，避免冒用未驗證網域。

管理員回饋收件信箱由 `ADMIN_EMAILS` 環境變數讀取（逗號分隔，可加入多個 Email），
不再寫死在程式碼；例如 `wrangler.toml` 的 `[vars]`：

```toml
ADMIN_EMAILS = "admin1@example.com,admin2@example.com"
RESEND_FROM = "no-reply@pcmstimetable.com"
```

> 若 `.dev.vars` 或舊 API Key 曾外洩 / 提交過，請立即到 Resend 撤銷該 Key 並重新產生，
> 再執行 `npx wrangler secret put RESEND_API_KEY`。`JWT_SECRET` 亦請使用以下隨機值方式重新設定。

### JWT 機密

```bash
# 正式環境（會提示你輸入值）
npx wrangler secret put JWT_SECRET

# 本機開發：建立 worker/.dev.vars（已在 .gitignore）
# JWT_SECRET="dev-only-long-random-string"
# RESEND_API_KEY="re_xxxxxxxxx"
# ADMIN_EMAILS="admin1@example.com,admin2@example.com"
# RESEND_FROM="no-reply@pcmstimetable.com"
```

產生隨機值（任選）：

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

> `JWT_SECRET` 一旦更換，所有已發出的 token 立即失效，用戶需重新登入。

## 五、本地測試

```bash
npx wrangler dev
# 預設 http://127.0.0.1:8787
```

```bash
curl http://127.0.0.1:8787/api/health
curl http://127.0.0.1:8787/api/holidays

curl -X POST http://127.0.0.1:8787/api/send-code \
  -H "Content-Type: application/json" \
  -d '{"email":"demo@example.com"}'

curl -X POST http://127.0.0.1:8787/api/feedback \
  -H "Content-Type: application/json" \
  -d '{"email":"demo@example.com","type":"bug","content":"課表顯示有誤"}'

curl -X POST http://127.0.0.1:8787/api/register \
  -H "Content-Type: application/json" \
  -d '{"username":"demo@example.com","password":"demo12345","code":"123456","displayName":"示範"}'

curl -X POST http://127.0.0.1:8787/api/login \
  -H "Content-Type: application/json" \
  -d '{"identifier":"demo@example.com","password":"demo12345"}'

# 亦可用 display_name 登入；若名稱重複，API 會要求改用 Email：
curl -X POST http://127.0.0.1:8787/api/login \
  -H "Content-Type: application/json" \
  -d '{"identifier":"示範","password":"demo12345"}'

curl http://127.0.0.1:8787/api/timetable \
  -H "Authorization: Bearer <TOKEN>"
```

## 六、部署

```bash
npx wrangler deploy
# 部署後網址類似 https://pcmstimetable-api.<your-subdomain>.workers.dev
```

部署後記得：

1. 在 Dashboard → Workers → `pcmstimetable-api` → Settings → Domains & Routes
   可綁定自訂網域（例：`api.pcmstimetable.com`）。
2. 用 `npx wrangler secret put JWT_SECRET` 與 `npx wrangler secret put RESEND_API_KEY`
   設定正式機密；在 `wrangler.toml` 的 `[vars]` 確認 `ADMIN_EMAILS`、`RESEND_FROM`、
   `ALLOWED_ORIGINS` 為正式值。
3. 在 Resend 完成寄件網域的 SPF / DKIM 驗證，並確認寄件者可寄出。
4. 前端只部署靜態檔案（不要包含 `worker/`、`.idea/` 等）；`_redirects` 會阻擋敏感路徑，
   `_headers` 的 CSP `connect-src` 已包含 `https://api.pcmstimetable.com`。
5. 前端 `scripts/config/app-config.js` 會按網域自動選擇 API，不需再手動改 `apiBaseUrl`。
6. 若正式 D1 是舊版而尚未有 `feedback` 表，部署 Worker 前先執行：

```bash
npx wrangler d1 execute pcmstimetable --remote --file=./schema.sql
```

## 七、離線測試

```bash
npm test
```

測試不需要 wrangler、Cloudflare 帳號或網絡：

- `test/smoke.mjs`：API 路由煙霧測試，含驗證碼寄送、KV TTL、註冊校驗、
  管理員權限、全局事件 CRUD、班別過濾、班級課表模板、回饋提交與管理員回覆、
  `@pcmstimetable.com` 寄件者限制、send-code / 驗證碼 / 登入防濫用、
  `ADMIN_EMAILS` 與 `RESEND_FROM` 環境變數
- `test/security-config.mjs`：前端 API 網域切換、CSP、`_redirects`、`.gitignore`、
  前端無密鑰與 Worker 環境變數讀取檢查
- `test/frontend-integration.mjs`：把真正的前端 `api.js` / `db.js` / `auth-mock.js` / `main.js`
  / `calendar.js` / `admin.js` 載入 Node 沙盒，對接由真實 Worker 程式碼開出的本機 HTTP API，
  驗證註冊、登入、首次 seed、課表格式轉換、401 自動登出、登入／登出時的課表來源切換，
  管理員新增／刪除事件後月曆即時更新、管理員查看回饋並寄送回覆、
  用戶班別選擇、週覽老師簡稱，以及「課表調整 → 學生同步」完整流程

如只想在瀏覽器手動測試前端、但不想連接 Cloudflare：

```bash
node test/dev-server.mjs     # http://127.0.0.1:8787，使用 in-memory 假 D1
```

## API 一覽

| Method | Path | Body / Header | 回應 |
| --- | --- | --- | --- |
| POST | `/api/send-code` | `{ email }` | `200 { ok, expiresIn, message }` |
| POST | `/api/feedback` | `{ email, type, content }` | `200 { ok, message }` |
| POST | `/api/register` | `{ username, password, code, displayName? }` | `201 { token, user }` |
| POST | `/api/login` | `{ identifier, password }`（帳號名稱或 Email） | `200 { token, user }` |
| GET | `/api/me` | `Authorization: Bearer <token>` | `200 { user }`（含 `role`、`class_name`） |
| PUT | `/api/user/class` | 同上，`{ class_name }`（空字串 = 清除） | `200 { class_name }` |
| GET | `/api/timetable` | 登入用戶：Bearer token；訪客：`?class=初二正` | `200 { entries: [...], source }` |
| POST | `/api/timetable` | `{ entries: [...] }` | `200 { saved, entries }` |
| GET | `/api/quizzes` | 同上 | `200 { quizzes: [...] }` |
| POST | `/api/quizzes` | `{ subject, date, score }` | `201 { quiz }` |
| GET | `/api/events` | 公開；可加 `?class=D1A` | `200 { events: [...] }` |
| GET | `/api/holidays` | 公開；可加 `?class=D1A` | `200 { holidays: [...] }`（只含 `type=holiday`） |
| GET | `/api/weather-warning` | 公開 | `200`（SMG 警告 RSS 原文，`application/xml`）；上游失敗時 `502` |
| POST | `/api/admin/events` | `Authorization: Bearer <admin token>`，`{ type, title, date, end_date?, target_class? }` | `201 { event }` |
| PUT | `/api/admin/events/:id` | 同上（只需帶要改的欄位） | `200 { event }` |
| DELETE | `/api/admin/events/:id` | 同上 | `200 { deleted, id }` |
| GET | `/api/admin/feedback` | `Authorization: Bearer <admin token>` | `200 { feedback: [...] }`（最多 100 筆，新到舊） |
| POST | `/api/admin/feedback/:id/reply` | 同上，`{ status, message }` | `200 { ok, message, feedback }`；寄送失敗 `502 EMAIL_SEND_FAILED` |
| GET | `/api/admin/timetable?class=D1A` | `Authorization: Bearer <admin token>` | `200 { class_name, entries }` |
| POST | `/api/admin/timetable` | 同上，`{ class_name, entries }`（全量替換） | `200 { class_name, saved, entries }` |
| GET | `/api/health` | — | `200 { ok: true }` |

`type` 只接受 `exam`、`holiday`、`event`；`target_class` 留空 = 全校。
`GET /api/events?class=D1A` 會回傳「全校事件 + D1A 專屬事件」。
`GET /api/holidays` 使用相同的全校／班級過濾規則，但只回傳假期。

回饋狀態 `status` 只接受：`open`（待處理）、`in_progress`（修復中）、
`fixed`（已修復）、`closed`（已結案）。`POST /api/admin/feedback/:id/reply`
會先經 Resend 寄信給原回饋者，成功後才更新 D1 的狀態、回覆內容、回覆者與時間；
寄件者必須以 `@pcmstimetable.com` 結尾。兩個管理端點都經 `requireAdmin` 即時檢查
D1 `users.role`，未登入回 `401`、一般用戶回 `403`。

`GET /api/weather-warning` 是澳門氣象局警告 RSS 的伺服器端代理：`rss.smg.gov.mo`
不發 CORS 標頭，瀏覽器無法直連，所以由 Worker 代抓並用 Cache API 快取 5 分鐘。
前端 `scripts/modules/weather/weather.js` 只呼叫這一支，不再依賴 `api.allorigins.win`
之類的免費代理（已長期超時）。抓不到時回 `502`，前端會收起警告列，不會誤報風球。
若無帶 `?class=` 但請求帶有有效 Bearer token，會自動採用該用戶 D1 內的
`users.class_name` 過濾（`resolveRequestClassName`）；未登入則回傳全部事件。

`GET /api/timetable` 有登入與訪客兩種模式：

訪客不帶 token，必須提供 `?class=`（例如 `?class=初二正`），只讀公開班級模板；
未提供班級回傳 `400 CLASS_REQUIRED`，找不到模板回傳 `404 CLASS_TEMPLATE_NOT_FOUND`。

登入用戶的來源順序：
1. 該學生設定了 `users.class_name`，而且 `class_timetables` 有該班模板 → 回傳模板
   （`source: "class"`）→ 管理員改一次，全班自動同步。
2. 該學生設定了 `users.class_name`，但該班尚無模板 → 回傳 `404
   CLASS_TEMPLATE_NOT_FOUND`，**不會**退回個人 `timetables`，避免舊個人課表覆蓋班級資料。
3. 未設定 `users.class_name` → 才回傳該學生自己的 `timetables`（`source: "user"`）。

`entries` 每筆格式（`snake_case`，與資料表欄位一致）：

```json
{
  "day_of_week": 1,
  "period": 1,
  "subject": "中文",
  "teacher": "陳老師",
  "room": "A101",
  "start_time": "08:05",
  "end_time": "08:50"
}
```

`day_of_week` 1 = 週一 … 6 = 週六、7 = 週日；`start_time` / `end_time` 可省略。
`POST /api/timetable` 是整批取代：未包含的課堂會被刪除。

### 前端接線（本地）

1. `scripts/config/app-config.js` 會按網域自動選 API：本機（`localhost` / `127.0.0.1` / `[::1]`）
   連 `http://127.0.0.1:8787`，正式網域連 `https://api.pcmstimetable.com`。
2. 前端必須由 HTTP 來源開啟（例如 `python -m http.server 5500`），
   而且該來源要在 `ALLOWED_ORIGINS` 內，否則瀏覽器 CORS 會擋。
   `localhost` / `127.0.0.1` / `[::1]` 任何埠都會自動放行（見 `src/index.js` 的
   `isLocalDevOrigin()`），所以本機開發換埠不用改設定。
3. 用 `file://` 直接開 `index.html` 無法使用 API（來源為 `null`）。
4. 登入後首次載入課表時，前端會自動把示範課表寫入 D1
   （見 `scripts/utils/db.js` 的 `dbLoadApiSchedule`），之後不會重複寫入。

## 錯誤格式

所有錯誤都回傳：

```json
{ "error": "INVALID_CREDENTIALS", "message": "帳號或密碼不正確。" }
```

常見代碼：`INVALID_INPUT` 400、`UNAUTHORIZED` / `INVALID_TOKEN` 401、
`INVALID_EMAIL` / `INVALID_CODE` / `CODE_EXPIRED` 400、`USERNAME_TAKEN` 409、
`INVALID_FEEDBACK_TYPE` / `INVALID_CONTENT` / `CONTENT_TOO_LONG` 400、
`INVALID_STATUS` / `INVALID_REPLY` / `REPLY_TOO_LONG` 400、`INVALID_RECIPIENT` 422、
`TOO_MANY_REQUESTS` / `TOO_MANY_ATTEMPTS` 429、`EMAIL_SEND_FAILED` 502、
`SERVER_MISCONFIGURED` 500、`INTERNAL_ERROR` 500。

防濫用規則：

- `POST /api/send-code`：同一 Email 或 IP 每 60 秒只能請求一次；寄送失敗會清除防刷與驗證碼 key。
- `POST /api/register`：同一組驗證碼最多容許 5 次錯誤，超過即失效並回 `429 TOO_MANY_ATTEMPTS`。
- `POST /api/login`：同一 IP 5 分鐘內最多 10 次失敗，超過回 `429 TOO_MANY_ATTEMPTS`；
  登入成功會清除該 IP 的失敗計數。
- `POST /api/feedback`：同一 Email 或 IP 每 60 秒只能提交一次；缺少 `ADMIN_EMAILS` 時回 500。

## 備註

- 密碼雜湊為 `PBKDF2-SHA256`，10 萬次迭代、16 bytes 隨機 salt，
  存放格式 `pbkdf2$SHA-256$100000$<salt>$<hash>`。
- 註冊驗證碼為 6 位數字，存於 `TIMETABLE_KV` 的 `code:<email>`，TTL 300 秒；
  註冊成功後會立即刪除，不能重複使用。
- Workers 免費方案 CPU 時間有限；若 `register` / `login` 逾時，
  可把 `src/index.js` 的 `PBKDF2_ITERATIONS` 調低，或升級方案。
- JWT 為無狀態設計，登出只需前端刪除 token；如需強制撤銷，需另建 session 表。

## 八、管理員與全局事件

### 8.1 角色（role）

`users.role` 只有兩個值：`'user'`（預設）與 `'admin'`。
註冊時一律建立為 `user`；要開管理員權限，直接改資料庫：

```bash
# 本機
npx wrangler d1 execute pcmstimetable --local \
  --command "UPDATE users SET role='admin' WHERE username='you@example.com';"

# 正式
npx wrangler d1 execute pcmstimetable --remote \
  --command "UPDATE users SET role='admin' WHERE username='you@example.com';"
```

`requireAdmin` 每次請求都即時由 D1 讀取 role，**不把 role 放進 JWT**；
所以把用戶降權後，舊 token 亦會立即失去管理權限。

### 8.2 重新初始化本機資料庫

本機 D1 的資料存放在 `worker/.wrangler/state`，而且是即棄的，最乾淨的做法是整個重來：

```powershell
cd worker
Remove-Item -Recurse -Force .wrangler\state      # 清空本機 D1（本機資料會全部消失）
npx wrangler d1 execute pcmstimetable --local --file=./schema.sql
npx wrangler dev
```

若不想清空、只想為舊資料庫補上 `role` 欄：

```bash
npx wrangler d1 execute pcmstimetable --local \
  --command "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin'));"
```

補上 `class_name` 欄（班別功能）：

```bash
npx wrangler d1 execute pcmstimetable --local \
  --command "ALTER TABLE users ADD COLUMN class_name TEXT DEFAULT NULL;"

npx wrangler d1 execute pcmstimetable --remote \
  --command "ALTER TABLE users ADD COLUMN class_name TEXT DEFAULT NULL;"
```

（`global_events`、`class_timetables` 與 `feedback` 是新表，跑一次 `schema.sql` 的
`CREATE TABLE IF NOT EXISTS` 就會建立，毋須清空資料。）

### 8.3 前端入口

登入帳號的 `role` 為 `admin` 時，設定頁會多出「管理後台」一組入口
（一般用戶完全看不到）。後台可以新增與刪除全局事件，改動後月曆會即時更新。
未登入的用戶仍可經 `GET /api/events` 讀取全局事件，因此月曆在未登入時亦會顯示考試與假期。

### 8.4 管理後台分頁與課表調整

管理後台有三個分頁：

- **活動管理**：新增 / 刪除全局事件（考試、假期、活動）
- **課表調整**：選班級 → 網格（週一至週六 × 第 1–7 節）→ 點擊格子改科目 / 老師 / 教室
  → 「儲存班級課表」呼叫 `POST /api/admin/timetable` 全量替換該班模板
- **回饋管理**：查看使用者提交的 Bug / 功能建議，更新修復狀態並撰寫回覆，
  經 `POST /api/admin/feedback/:id/reply` 以 `@pcmstimetable.com` 寄件者寄出

運作方式：

1. 該班未設定模板時，前端會先載入 `data/demo-data.js` 的示範課表作編輯起點
   （所以管理員是「由現況改」，不用由空白開始輸入整週）。
2. 儲存時以 `class_name` 為單位全量替換 `class_timetables`（先 DELETE 再 batch INSERT，單一交易），
   同一班同一格只會有一筆（`UNIQUE(class_name, day_of_week, period)`）。
3. 學生只要 `users.class_name` 等於該班，`GET /api/timetable` 就會回傳模板
   → 管理員改一次，全班下次載入自動同步。
4. 上落課時間（`start_time` / `end_time`）會一併保存，週覽的時間欄與「當前課堂」高亮不受影響。

驗證（測試已覆蓋）：管理員改 D1A 課表 → 非管理員讀寫該 API 會得到 403 →
普通學生把 `class_name` 設為 D1A 後，讀到的就是調整後的課表。

### 8.5 回饋管理

- 管理員在設定頁 → 管理後台 → **回饋管理** 查看最近 100 筆回饋。
- 點擊「回覆 / 更新狀態」後可選待處理 / 修復中 / 已修復 / 已結案，
  回覆內容上限 2000 字；送出前會阻擋空白內容與重複送出。
- 寄件者由 `RESEND_FROM` 控制，但僅接受 `@pcmstimetable.com` 地址；
  不符合時自動退回 `no-reply@pcmstimetable.com`。寄送失敗不會改動 D1 狀態。
- 回覆成功後會更新 `feedback.status`、`reply_content`、`replied_by`、`replied_at`，
  使用者會收到包含原回饋內容與管理員回覆的 HTML 郵件。
