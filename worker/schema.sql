-- ============================================================
-- PCMSTimetable · D1 (SQLite) Schema
-- 資料庫名稱：pcmstimetable
--
-- 執行方式（二選一）：
--   本機模擬：npx wrangler d1 execute pcmstimetable --local  --file=./schema.sql
--   正式環境：npx wrangler d1 execute pcmstimetable --remote --file=./schema.sql
--   或在 Cloudflare Dashboard → D1 → pcmstimetable → Console 直接貼上執行
--
-- 本檔可重複執行（全部 IF NOT EXISTS）。
-- ============================================================

-- D1 預設已開啟 foreign key，這裡再聲明一次只為本機／其他 SQLite 環境一致。
PRAGMA foreign_keys = ON;

-- ------------------------------------------------------------
-- users：用戶帳號
--   id            TEXT  — Worker 產生的 UUID（不用 AUTOINCREMENT 序號，
--                          避免外人由 ID 推算註冊人數或逐個枚舉）
--   username      TEXT  — 登入帳號（統一存小寫；前端目前是 Email）
--   password_hash TEXT  — PBKDF2 格式字串，永不存明文
--                          格式：pbkdf2$SHA-256$<iterations>$<salt_b64>$<hash_b64>
--   created_at    TEXT  — ISO-8601 UTC 字串
--   display_name  TEXT  —【額外欄位，可刪】前端卡片要顯示「姓名」用；
--                          若不需要姓名，把這一欄及 Worker 內對應欄位一併移除即可
--   role          TEXT  — 'user'（預設）或 'admin'；只有 admin 可以管理全局事件
--   class_name    TEXT  — 用戶自己的班別（例：'D1A'、'F.5A'）；NULL = 未設定
--                          用於過濾 global_events 的 target_class
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    username      TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    display_name  TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    class_name    TEXT DEFAULT NULL
);

-- 帳號唯一（同時是登入查詢的索引）
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username
    ON users (username);

-- ------------------------------------------------------------
-- timetables：用戶課表（一格 = 一節課）
--   user_id     指向 users.id，用戶刪除時一併刪除
--   day_of_week 1 = 週一 … 6 = 週六，7 = 週日（跟 JS Date.getDay() 對齊）
--   period      第幾節（1 起算）
--   start_time / end_time / created_at / updated_at
--               【額外欄位，可刪】前端現有週覽要顯示上課時間，
--               不需要時間或稽核欄位時可移除；Worker 會自動適應
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS timetables (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     TEXT    NOT NULL,
    day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),
    period      INTEGER NOT NULL CHECK (period BETWEEN 1 AND 20),
    subject     TEXT    NOT NULL,
    teacher     TEXT    NOT NULL DEFAULT '',
    room        TEXT    NOT NULL DEFAULT '',
    start_time  TEXT,
    end_time    TEXT,
    created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- 同一位用戶、同一格只能有一節課（存檔時整批取代，不會產生重複）
CREATE UNIQUE INDEX IF NOT EXISTS idx_timetables_user_slot
    ON timetables (user_id, day_of_week, period);

CREATE INDEX IF NOT EXISTS idx_timetables_user
    ON timetables (user_id);

-- ------------------------------------------------------------
-- quizzes：測驗成績
--   score 用 REAL，容許 85.5 這類分數；分制由應用層決定
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS quizzes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT    NOT NULL,
    subject    TEXT    NOT NULL,
    date       TEXT    NOT NULL,              -- YYYY-MM-DD
    score      REAL    NOT NULL,
    created_at TEXT    NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_quizzes_user_date
    ON quizzes (user_id, date DESC);

-- ------------------------------------------------------------
-- global_events：全校 / 指定班級的月曆事件（考試、假期、活動）
--   由管理員（users.role = 'admin'）經 /api/admin/events 維護；
--   所有用戶（含未登入）可經 GET /api/events 讀取。
--
--   type         'exam' | 'holiday' | 'event'
--   date         YYYY-MM-DD（開始日）
--   end_date     可選；連續假期用（NULL = 只有一天）
--   target_class 可選；空／NULL = 全校，否則為班級代號（例：'D1A'、'F.5A'）
--   created_by   建立者的 users.id（不設 FK CASCADE：管理員離職後事件仍保留）
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS global_events (
    id           TEXT PRIMARY KEY,
    type         TEXT NOT NULL DEFAULT 'event' CHECK (type IN ('exam', 'holiday', 'event')),
    title        TEXT NOT NULL,
    date         TEXT NOT NULL,
    end_date     TEXT,
    target_class TEXT,
    created_by   TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 月曆按日期讀取
CREATE INDEX IF NOT EXISTS idx_global_events_date
    ON global_events (date, end_date);

-- 依班級過濾（target_class 為 NULL / '' 代表全校）
CREATE INDEX IF NOT EXISTS idx_global_events_class
    ON global_events (target_class, date);

-- ------------------------------------------------------------
-- class_timetables：班級課表模板（管理員在後台調整）
--   學生若有設定 users.class_name，GET /api/timetable 會優先讀這張表，
--   所以管理員改一次，全班學生自動同步。
--   沒有模板的班級 → 退回該學生自己的 timetables，再退回示範資料。
--
--   room       可選（NULL / '' = 未指定）
--   start_time / end_time【額外欄位】該節的上落課時間：
--               前端週覽的時間欄與「當前課堂」高亮靠它們，所以要一併保存
--   note       可選備註（測驗範圍、作業、特別安排…）：
--               前端點課程格彈出嘅「課堂詳情卡」會顯示，冇填＝顯示「無」
--   updated_at 每次全量替換時由 Worker 寫入 ISO 時間
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS class_timetables (
    id          TEXT PRIMARY KEY,
    class_name  TEXT    NOT NULL,
    day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),
    period      INTEGER NOT NULL CHECK (period BETWEEN 1 AND 20),
    subject     TEXT    NOT NULL,
    teacher     TEXT    NOT NULL DEFAULT '',
    room        TEXT    NOT NULL DEFAULT '',
    start_time  TEXT,
    end_time    TEXT,
    note        TEXT    DEFAULT NULL,
    updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- 同一班、同一格只能有一節課（存檔時整批取代）
CREATE UNIQUE INDEX IF NOT EXISTS idx_class_timetables_slot
    ON class_timetables (class_name, day_of_week, period);

CREATE INDEX IF NOT EXISTS idx_class_timetables_class
    ON class_timetables (class_name);

-- ------------------------------------------------------------
-- feedback：使用者回饋與管理員回覆紀錄
--   使用者經 POST /api/feedback 提交；管理員可在後台查看，
--   並經 POST /api/admin/feedback/:id/reply 以 @pcmstimetable.com 寄件者回覆。
--
--   status       'open' | 'in_progress' | 'fixed' | 'closed'
--   reply_content 最近一次寄給使用者的管理員回覆
--   replied_by   回覆者的 users.id
--   replied_at   最近一次寄出回覆的 ISO-8601 UTC 時間
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS feedback (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL,
    type          TEXT NOT NULL CHECK (type IN ('bug', 'feature', 'other')),
    content       TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open', 'in_progress', 'fixed', 'closed')),
    reply_content TEXT,
    replied_by    TEXT,
    replied_at    TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_feedback_created_at
    ON feedback (created_at DESC);

-- ------------------------------------------------------------
-- 驗證（部署後可選）：應看到 users / timetables / quizzes / global_events / class_timetables / feedback 六張表
--   npx wrangler d1 execute pcmstimetable --remote \
--     --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
-- ------------------------------------------------------------

-- ============================================================
-- 【只適用於已存在的舊資料庫】升級語句（全新資料庫不需要）
--
-- schema.sql 全部用 CREATE TABLE IF NOT EXISTS，所以舊資料庫再跑一次
-- 並不會替 users 加上 role 欄。已存在的資料庫請各執行一次：
--
--   npx wrangler d1 execute pcmstimetable --local \
--     --command "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin'));"
--
--   npx wrangler d1 execute pcmstimetable --remote \
--     --command "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin'));"
--
--   npx wrangler d1 execute pcmstimetable --local \
--     --command "ALTER TABLE users ADD COLUMN class_name TEXT DEFAULT NULL;"
--
--   npx wrangler d1 execute pcmstimetable --remote \
--     --command "ALTER TABLE users ADD COLUMN class_name TEXT DEFAULT NULL;"
--
-- 班級課表備註（v5.74.0 新增；前端「課堂詳情卡」會顯示）：
--
--   npx wrangler d1 execute pcmstimetable --local \
--     --command "ALTER TABLE class_timetables ADD COLUMN note TEXT DEFAULT NULL;"
--
--   npx wrangler d1 execute pcmstimetable --remote \
--     --command "ALTER TABLE class_timetables ADD COLUMN note TEXT DEFAULT NULL;"
--
-- （global_events、class_timetables 與 feedback 是新表，直接跑 schema.sql 的
--   CREATE TABLE IF NOT EXISTS 即可。）
-- 最簡單的做法是重新初始化本機 D1（會清空本機資料）：
--   1. 刪除 worker/.wrangler/state 資料夾
--   2. npx wrangler d1 execute pcmstimetable --local --file=./schema.sql
--   3. npx wrangler dev
-- ============================================================

-- 把某位用戶設為管理員（例：demo@example.com）：
--   npx wrangler d1 execute pcmstimetable --local \
--     --command "UPDATE users SET role='admin' WHERE username='demo@example.com';"
