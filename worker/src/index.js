// ============================================================
// PCMSTimetable API — Cloudflare Worker + D1
//
// 路由：
//   POST /api/send-code   { email } → { ok, expiresIn }
//   POST /api/feedback    { email, type, content } → { ok }
//   POST /api/register    { username, password, code, displayName? } → { token, user }
//   POST /api/login       { identifier, password }             → { token, user }
//   GET  /api/me          Authorization: Bearer <token>        → { user }
//   GET  /api/timetable   → { entries: [...] }
//   POST /api/timetable   { entries: [...] }（或直接傳陣列）→ { saved, entries }
//   GET  /api/quizzes     → { quizzes: [...] }
//   POST /api/quizzes     { subject, date, score }             → { quiz }
//   GET  /api/events      → { events: [...] }（公開；可加 ?class=D1A 過濾）
//   POST /api/admin/events            （僅 admin）新增事件
//   PUT  /api/admin/events/:id        （僅 admin）修改事件
//   DELETE /api/admin/events/:id      （僅 admin）刪除事件
//   GET  /api/admin/timetable?class=D1A （僅 admin）讀取班級課表模板
//   POST /api/admin/timetable           （僅 admin）全量替換班級課表模板
//   GET  /api/admin/stats               （僅 admin）後台統計（目前註冊人數）
//   GET  /api/admin/feedback            （僅 admin）讀取使用者回饋
//   POST /api/admin/feedback/:id/reply  （僅 admin）以 @pcmstimetable.com 回覆使用者
//   GET  /api/health      → { ok: true }
//
// 安全：
//   · 密碼用 Web Crypto PBKDF2-SHA256（10 萬次、16 bytes 隨機 salt），永不存明文
//   · 登入後簽發 HS256 JWT（7 日），前端用 Authorization: Bearer 帶上
//   · CORS 只允許 ALLOWED_ORIGINS 白名單內的來源
//   · 所有 SQL 一律用 prepared statement + bind（無字串拼接，無 SQL injection）
//
// 環境變數：
//   env.DB                → D1 綁定（wrangler.toml 的 [[d1_databases]]）
//   env.TIMETABLE_KV      → KV 綁定（儲存 5 分鐘有效的註冊驗證碼）
//   env.RESEND_API_KEY    → Resend API 機密（寄送註冊驗證碼）
//   env.JWT_SECRET        → 必填機密（wrangler secret put JWT_SECRET）
//   env.ALLOWED_ORIGINS   → 逗號分隔的來源白名單
//   env.JWT_TTL_SECONDS   → 選填，預設 604800（7 日）
//   env.ADMIN_EMAILS      → 逗號分隔的管理員回饋收件信箱
//   env.RESEND_FROM       → 選填，預設 no-reply@pcmstimetable.com
// ============================================================

// ---------- 可調參數 ----------
const PBKDF2_ITERATIONS = 100000;   // OWASP 建議下限約 60 萬；Workers 免費方案 CPU 有限，先取 10 萬
const PBKDF2_HASH = 'SHA-256';
const PBKDF2_KEY_BITS = 256;
const PBKDF2_SALT_BYTES = 16;

const JWT_ALG = 'HS256';
const DEFAULT_JWT_TTL_SECONDS = 60 * 60 * 24 * 7;

const EMAIL_MAX = 254;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
const DISPLAY_NAME_MAX = 40;

const VERIFICATION_CODE_TTL_SECONDS = 300;
const VERIFICATION_CODE_MAX_ATTEMPTS = 5;
const VERIFICATION_CODE_PATTERN = /^\d{6}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_RESEND_FROM = 'no-reply@pcmstimetable.com';
const SEND_CODE_RATE_LIMIT_SECONDS = 60;
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_WINDOW_SECONDS = 300;
const FEEDBACK_CONTENT_MAX = 500;
const FEEDBACK_RATE_LIMIT_SECONDS = 60;
const FEEDBACK_TYPE_LABELS = {
    bug: 'Bug 回饋',
    feature: '功能建議',
    other: '其他'
};
const FEEDBACK_STATUS_LABELS = {
    open: '待處理',
    in_progress: '修復中',
    fixed: '已修復',
    closed: '已結案'
};
const FEEDBACK_REPLY_MAX = 2000;

const MAX_TIMETABLE_ENTRIES = 200;
const MAX_BODY_BYTES = 256 * 1024;

const EVENT_TYPES = ['exam', 'holiday', 'event'];
const EVENT_TITLE_MAX = 120;
const EVENT_CLASS_MAX = 32;

const DEFAULT_ALLOWED_ORIGINS =
    'https://pcmstimetable.com,https://www.pcmstimetable.com';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ============================================================
// 主入口
// ============================================================
export default {
    async fetch(request, env, ctx) {
        const cors = corsHeaders(request, env);

        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: cors });
        }

        let response;
        try {
            response = await route(request, env, ctx, cors);
        } catch (error) {
            console.error('[api] unhandled error:', error && error.stack ? error.stack : error);
            response = json({ error: 'INTERNAL_ERROR', message: '伺服器發生錯誤，請稍後再試。' }, 500);
        }

        // 無論成功或失敗，都補上 CORS 標頭（不覆蓋 handler 已設定的值）
        const headers = new Headers(response.headers);
        Object.keys(cors).forEach(key => {
            if (!headers.has(key)) headers.set(key, cors[key]);
        });
        return new Response(response.body, { status: response.status, headers });
    }
};

async function route(request, env, ctx, cors) {
    if (!env || !env.DB) {
        return json({ error: 'SERVER_MISCONFIGURED', message: 'Worker 未綁定 D1 資料庫（env.DB）。' }, 500, cors);
    }

    const url = new URL(request.url);
    const path = normalizePath(url.pathname);
    const method = request.method.toUpperCase();

    if (path === '/api/health' && method === 'GET') {
        return json({ ok: true, time: new Date().toISOString() }, 200, cors);
    }

    if (path === '/api/send-code' && method === 'POST') return handleSendCode(request, env, cors);
    if (path === '/api/feedback' && method === 'POST') return handleFeedback(request, env, cors);
    if (path === '/api/register' && method === 'POST') return handleRegister(request, env, cors);
    if (path === '/api/login' && method === 'POST') return handleLogin(request, env, cors);

    if (path === '/api/me' && method === 'GET') return handleMe(request, env, cors);
    if (path === '/api/user/class' && method === 'PUT') return handleUpdateUserClass(request, env, cors);
    if (path === '/api/timetable' && method === 'GET') return handleGetTimetable(request, env, cors);
    if (path === '/api/timetable' && method === 'POST') return handleSaveTimetable(request, env, cors);
    if (path === '/api/quizzes' && method === 'GET') return handleGetQuizzes(request, env, cors);
    if (path === '/api/quizzes' && method === 'POST') return handleSaveQuiz(request, env, cors);

    // 全局月曆事件：讀取公開，寫入僅限管理員
    if (path === '/api/events' && method === 'GET') return handleGetEvents(request, env, cors);
    if (path === '/api/holidays' && method === 'GET') return handleGetHolidays(request, env, cors);
    if (path === '/api/weather-warning' && method === 'GET') return handleWeatherWarning(request, env, cors);
    if (path === '/api/admin/events' && method === 'POST') return handleCreateEvent(request, env, cors);
    if (path === '/api/admin/stats' && method === 'GET') return handleAdminStats(request, env, cors);
    if (path === '/api/admin/feedback' && method === 'GET') {
        return handleAdminListFeedback(request, env, cors);
    }

    if (path === '/api/admin/timetable' && method === 'GET') {
        return handleAdminGetClassTimetable(request, env, cors);
    }
    if (path === '/api/admin/timetable' && method === 'POST') {
        return handleAdminSaveClassTimetable(request, env, cors);
    }

    const adminEventId = matchAdminEventId(path);
    if (adminEventId) {
        if (method === 'PUT') return handleUpdateEvent(request, env, cors, adminEventId);
        if (method === 'DELETE') return handleDeleteEvent(request, env, cors, adminEventId);
    }

    const adminFeedbackReplyId = matchAdminFeedbackReplyId(path);
    if (adminFeedbackReplyId && method === 'POST') {
        return handleAdminReplyFeedback(request, env, cors, adminFeedbackReplyId);
    }

    return json({ error: 'NOT_FOUND', message: '找不到此 API 路由。' }, 404, cors);
}

function normalizePath(pathname) {
    const trimmed = String(pathname || '/').replace(/\/+$/, '');
    return trimmed === '' ? '/' : trimmed;
}

const ADMIN_EVENT_PATH = /^\/api\/admin\/events\/([^/]+)$/;
const ADMIN_FEEDBACK_REPLY_PATH = /^\/api\/admin\/feedback\/([^/]+)\/reply$/;

function matchAdminEventId(path) {
    const match = ADMIN_EVENT_PATH.exec(String(path || ''));
    if (!match) return '';
    try {
        return decodeURIComponent(match[1]);
    } catch (error) {
        return match[1];
    }
}

function matchAdminFeedbackReplyId(path) {
    const match = ADMIN_FEEDBACK_REPLY_PATH.exec(String(path || ''));
    if (!match) return '';
    try {
        return decodeURIComponent(match[1]);
    } catch (error) {
        return match[1];
    }
}

// ============================================================
// 認證：註冊 / 登入 / 取得目前用戶
// ============================================================
async function handleSendCode(request, env, cors) {
    const serviceError = requireVerificationServices(env, cors, true);
    if (serviceError) return serviceError;

    const parsed = await readJson(request, cors);
    if (parsed.response) return parsed.response;

    const email = normalizeEmail(parsed.data.email);
    if (!email) {
        return json({ error: 'INVALID_EMAIL', message: '請輸入有效的 Email。' }, 400, cors);
    }

    const ip = clientIp(request);
    const emailLimitKey = 'send-code:' + email;
    const ipLimitKey = 'send-code:ip:' + ip;
    const [emailBlocked, ipBlocked] = await Promise.all([
        env.TIMETABLE_KV.get(emailLimitKey),
        env.TIMETABLE_KV.get(ipLimitKey)
    ]);

    if (emailBlocked || ipBlocked) {
        return json({
            error: 'TOO_MANY_REQUESTS',
            message: '請稍後再試，同一 Email 或 IP 每 60 秒只能請求一次驗證碼。'
        }, 429, Object.assign({}, cors, {
            'Retry-After': String(SEND_CODE_RATE_LIMIT_SECONDS)
        }));
    }

    await Promise.all([
        env.TIMETABLE_KV.put(emailLimitKey, '1', { expirationTtl: SEND_CODE_RATE_LIMIT_SECONDS }),
        env.TIMETABLE_KV.put(ipLimitKey, '1', { expirationTtl: SEND_CODE_RATE_LIMIT_SECONDS }),
        env.TIMETABLE_KV.delete(verificationAttemptsKey(email)).catch(() => {})
    ]);

    const code = generateVerificationCode();
    const key = verificationCodeKey(email);
    await env.TIMETABLE_KV.put(key, code, { expirationTtl: VERIFICATION_CODE_TTL_SECONDS });

    try {
        await sendVerificationEmail(env, email, code);
    } catch (error) {
        await Promise.all([
            env.TIMETABLE_KV.delete(key).catch(() => {}),
            env.TIMETABLE_KV.delete(emailLimitKey).catch(() => {}),
            env.TIMETABLE_KV.delete(ipLimitKey).catch(() => {})
        ]);
        console.error('[resend] 發送驗證碼失敗:', error && error.message ? error.message : error);
        return json({
            error: 'EMAIL_SEND_FAILED',
            message: '驗證碼發送失敗，請稍後再試。'
        }, 502, cors);
    }

    return json({
        ok: true,
        expiresIn: VERIFICATION_CODE_TTL_SECONDS,
        message: '驗證碼已發送，請於 5 分鐘內輸入。'
    }, 200, cors);
}

async function handleFeedback(request, env, cors) {
    const serviceError = requireVerificationServices(env, cors, true);
    if (serviceError) return serviceError;

    if (!adminEmails(env).length) {
        return json({
            error: 'SERVER_MISCONFIGURED',
            message: 'Worker 未設定 ADMIN_EMAILS 環境變數。'
        }, 500, cors);
    }

    const parsed = await readJson(request, cors);
    if (parsed.response) return parsed.response;

    const email = normalizeEmail(parsed.data.email);
    const type = toText(parsed.data.type, 16);
    const content = normalizeFeedbackContent(parsed.data.content);

    if (!email) {
        return json({ error: 'INVALID_EMAIL', message: '請輸入有效的 Email。' }, 400, cors);
    }
    if (!Object.prototype.hasOwnProperty.call(FEEDBACK_TYPE_LABELS, type)) {
        return json({ error: 'INVALID_FEEDBACK_TYPE', message: '請選擇有效的回饋類型。' }, 400, cors);
    }
    if (!content) {
        return json({ error: 'INVALID_CONTENT', message: '請輸入回饋內容。' }, 400, cors);
    }
    if (Array.from(content).length > FEEDBACK_CONTENT_MAX) {
        return json({
            error: 'CONTENT_TOO_LONG',
            message: '回饋內容不可超過 ' + FEEDBACK_CONTENT_MAX + ' 字。'
        }, 400, cors);
    }

    const ip = clientIp(request);
    const emailKey = 'feedback:' + email;
    const ipKey = 'feedback:ip:' + ip;
    const [emailBlocked, ipBlocked] = await Promise.all([
        env.TIMETABLE_KV.get(emailKey),
        env.TIMETABLE_KV.get(ipKey)
    ]);

    if (emailBlocked || ipBlocked) {
        return json({
            error: 'TOO_MANY_REQUESTS',
            message: '請稍後再試，同一 Email 或 IP 每 60 秒只能提交一次回饋。'
        }, 429, Object.assign({}, cors, {
            'Retry-After': String(FEEDBACK_RATE_LIMIT_SECONDS)
        }));
    }

    await Promise.all([
        env.TIMETABLE_KV.put(emailKey, '1', { expirationTtl: FEEDBACK_RATE_LIMIT_SECONDS }),
        env.TIMETABLE_KV.put(ipKey, '1', { expirationTtl: FEEDBACK_RATE_LIMIT_SECONDS })
    ]);

    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    try {
        await env.DB
            .prepare(
                'INSERT INTO feedback (id, email, type, content, status, created_at) ' +
                'VALUES (?, ?, ?, ?, ?, ?)'
            )
            .bind(id, email, type, content, 'open', createdAt)
            .run();
        await sendFeedbackEmail(env, email, type, content);
    } catch (error) {
        await env.DB
            .prepare('DELETE FROM feedback WHERE id = ?')
            .bind(id)
            .run()
            .catch(() => {});
        await Promise.all([
            env.TIMETABLE_KV.delete(emailKey).catch(() => {}),
            env.TIMETABLE_KV.delete(ipKey).catch(() => {})
        ]);
        console.error('[resend] 發送使用者回饋失敗:', error && error.message ? error.message : error);
        return json({
            error: 'EMAIL_SEND_FAILED',
            message: '回饋發送失敗，請稍後再試。'
        }, 502, cors);
    }

    return json({
        ok: true,
        message: '已收到您的回饋，我們會盡快處理！'
    }, 200, cors);
}

async function handleAdminStats(request, env, cors) {
    const auth = await requireAdmin(request, env, cors);
    if (auth.response) return auth.response;

    const row = await env.DB.prepare('SELECT COUNT(*) AS count FROM users').first();
    const registeredUsers = row ? toInt(row.count, 0) : 0;
    return json({
        ok: true,
        registered_users: registeredUsers
    }, 200, cors);
}

async function handleAdminListFeedback(request, env, cors) {
    const auth = await requireAdmin(request, env, cors);
    if (auth.response) return auth.response;

    const result = await env.DB
        .prepare(
            'SELECT id, email, type, content, status, reply_content, replied_by, replied_at, created_at ' +
            'FROM feedback ORDER BY created_at DESC LIMIT 100'
        )
        .all();

    const rows = result && Array.isArray(result.results) ? result.results : [];
    const feedback = rows.map(item => ({
        id: item.id,
        email: item.email,
        type: item.type,
        content: item.content,
        status: FEEDBACK_STATUS_LABELS[item.status] ? item.status : 'open',
        reply_content: item.reply_content || null,
        replied_by: item.replied_by || null,
        replied_at: item.replied_at || null,
        created_at: item.created_at || ''
    }));

    return json({ feedback }, 200, cors);
}

async function handleAdminReplyFeedback(request, env, cors, id) {
    const auth = await requireAdmin(request, env, cors);
    if (auth.response) return auth.response;

    const serviceError = requireVerificationServices(env, cors, true);
    if (serviceError) return serviceError;

    const parsed = await readJson(request, cors);
    if (parsed.response) return parsed.response;

    const status = toText(parsed.data.status, 16);
    const rawMessage = parsed.data.message !== undefined ? parsed.data.message : parsed.data.reply;
    const message = normalizeFeedbackContent(rawMessage);

    if (!FEEDBACK_STATUS_LABELS[status]) {
        return json({
            error: 'INVALID_STATUS',
            message: '修復狀態必須是 open、in_progress、fixed 或 closed。'
        }, 400, cors);
    }
    if (!message) {
        return json({ error: 'INVALID_REPLY', message: '請輸入回覆內容。' }, 400, cors);
    }
    if (Array.from(message).length > FEEDBACK_REPLY_MAX) {
        return json({
            error: 'REPLY_TOO_LONG',
            message: '回覆內容不可超過 ' + FEEDBACK_REPLY_MAX + ' 字。'
        }, 400, cors);
    }

    const existing = await env.DB
        .prepare(
            'SELECT id, email, type, content, status, reply_content, replied_by, replied_at, created_at ' +
            'FROM feedback WHERE id = ?'
        )
        .bind(id)
        .first();
    if (!existing) {
        return json({ error: 'NOT_FOUND', message: '找不到此回饋。' }, 404, cors);
    }

    const recipient = normalizeEmail(existing.email);
    if (!recipient) {
        return json({
            error: 'INVALID_RECIPIENT',
            message: '這則回饋沒有有效的使用者 Email，無法寄送回覆。'
        }, 422, cors);
    }

    try {
        await sendFeedbackReplyEmail(env, Object.assign({}, existing, { email: recipient }), status, message);
    } catch (error) {
        console.error('[resend] 發送管理員回饋回覆失敗:', error && error.message ? error.message : error);
        return json({
            error: 'EMAIL_SEND_FAILED',
            message: '回覆寄送失敗，請稍後再試。'
        }, 502, cors);
    }

    const repliedAt = new Date().toISOString();
    await env.DB
        .prepare('UPDATE feedback SET status = ?, reply_content = ?, replied_by = ?, replied_at = ? WHERE id = ?')
        .bind(status, message, auth.userId, repliedAt, id)
        .run();

    return json({
        ok: true,
        message: '已寄送回覆給使用者。',
        feedback: {
            id: existing.id,
            email: recipient,
            type: existing.type,
            content: existing.content,
            status,
            reply_content: message,
            replied_by: auth.userId,
            replied_at: repliedAt,
            created_at: existing.created_at || ''
        }
    }, 200, cors);
}

async function handleRegister(request, env, cors) {
    const secretError = requireSecret(env, cors);
    if (secretError) return secretError;

    const parsed = await readJson(request, cors);
    if (parsed.response) return parsed.response;

    const username = normalizeEmail(
        parsed.data.email !== undefined ? parsed.data.email : parsed.data.username
    );
    const password = typeof parsed.data.password === 'string' ? parsed.data.password : '';
    const code = normalizeVerificationCode(parsed.data.code);
    const displayName = normalizeDisplayName(parsed.data.displayName || parsed.data.name);

    const invalid = validateCredentials(username, password);
    if (invalid) return json({ error: 'INVALID_INPUT', message: invalid }, 400, cors);

    const codeError = await verifyRegistrationCode(env, username, code, cors);
    if (codeError) return codeError;

    const passwordHash = await hashPassword(password);
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    try {
        await env.DB
            .prepare(
                'INSERT INTO users (id, username, password_hash, display_name, created_at) ' +
                'VALUES (?, ?, ?, ?, ?)'
            )
            .bind(id, username, passwordHash, displayName || null, createdAt)
            .run();
    } catch (error) {
        if (isUniqueViolation(error)) {
            return json({ error: 'USERNAME_TAKEN', message: '此帳號已經被註冊。' }, 409, cors);
        }
        throw error;
    }

    // 驗證碼是一次性的；資料寫入成功後即可刪除。
    await env.TIMETABLE_KV.delete(verificationCodeKey(username)).catch(error => {
        console.warn('[kv] 無法刪除已使用的驗證碼:', error && error.message ? error.message : error);
    });

    const token = await issueToken(env, { sub: id, username });
    return json({
        token,
        user: { id, username, displayName, role: 'user', class_name: null, createdAt }
    }, 201, cors);
}

function generateVerificationCode() {
    const random = new Uint32Array(1);
    const range = 0x100000000 - (0x100000000 % 1000000);
    do {
        crypto.getRandomValues(random);
    } while (random[0] >= range);
    return String(random[0] % 1000000).padStart(6, '0');
}

function verificationCodeKey(email) {
    return 'code:' + email;
}

function verificationAttemptsKey(email) {
    return 'code-attempt:' + email;
}

function resendFrom(env) {
    const configured = env && typeof env.RESEND_FROM === 'string' ? env.RESEND_FROM.trim() : '';
    return configured || DEFAULT_RESEND_FROM;
}

/** 管理員回覆強制使用 @pcmstimetable.com 寄件者，避免環境設定錯誤時冒用其他網域 */
function feedbackReplyFrom(env) {
    const configured = resendFrom(env);
    const address = /(?:^|<)\s*([^<>\s]+@pcmstimetable\.com)\s*>?$/i.exec(configured);
    return address ? configured : DEFAULT_RESEND_FROM;
}

function adminEmails(env) {
    const raw = env && typeof env.ADMIN_EMAILS === 'string' ? env.ADMIN_EMAILS : '';
    const seen = new Set();
    return raw
        .split(',')
        .map(part => normalizeEmail(part))
        .filter(email => {
            if (!email || seen.has(email)) return false;
            seen.add(email);
            return true;
        });
}

async function recordLoginFailure(env, key, currentAttempts) {
    const next = Math.min(currentAttempts + 1, LOGIN_MAX_ATTEMPTS);
    await env.TIMETABLE_KV.put(key, String(next), {
        expirationTtl: LOGIN_WINDOW_SECONDS
    }).catch(() => {});
}

async function sendVerificationEmail(env, email, code) {
    const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${env.RESEND_API_KEY}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            from: resendFrom(env),
            to: email,
            subject: '【我的課表】註冊驗證碼',
            html: `
<!DOCTYPE html>
<html lang="zh-Hant">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>我的課表註冊驗證碼</title>
</head>
<body style="margin: 0; padding: 0; background-color: #0f172a;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
           style="width: 100%; margin: 0; padding: 0; background-color: #0f172a;">
        <tr>
            <td align="center" style="padding: 32px 16px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                       style="width: 100%; max-width: 520px; background-color: #1e293b; border: 1px solid #334155; border-radius: 14px;">
                    <tr>
                        <td align="center" style="padding: 36px 28px 18px 28px;">
                            <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
                                <tr>
                                    <td width="40" height="40" align="center" valign="middle"
                                        style="width: 40px; height: 40px; font-size: 0; line-height: 0;">
                                        <img src="https://pcmstimetable.com/assets/icons/book-logo-192.png"
                                             width="40" height="40" alt="我的課表"
                                             style="display: block; width: 40px; height: 40px; border: 0; outline: none; text-decoration: none;">
                                    </td>
                                    <td style="padding-left: 12px; color: #f8fafc; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 20px; font-weight: bold;">
                                        我的課表
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td align="center" style="padding: 0 28px 10px 28px; color: #cbd5e1; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 15px; line-height: 1.6;">
                            您正在進行郵箱驗證
                        </td>
                    </tr>
                    <tr>
                        <td align="center" style="padding: 14px 28px 10px 28px;">
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                                   style="width: 100%; background-color: #0f172a; border: 1px solid #334155; border-radius: 12px;">
                                <tr>
                                    <td align="center" style="padding: 24px 12px;">
                                        <div style="color: #6366f1; font-family: 'Courier New', Courier, monospace; font-size: 36px; line-height: 1.2; font-weight: bold; letter-spacing: 4px; word-break: break-all;">
                                            ${code}
                                        </div>
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td align="center" style="padding: 10px 28px 28px 28px; color: #94a3b8; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 13px; line-height: 1.7;">
                            此驗證碼 5 分鐘內有效，請勿洩露給他人。
                        </td>
                    </tr>
                    <tr>
                        <td style="padding: 0 28px;">
                            <div style="height: 1px; background-color: #334155; font-size: 0; line-height: 0;">&nbsp;</div>
                        </td>
                    </tr>
                    <tr>
                        <td align="center" style="padding: 20px 28px 28px 28px; color: #64748b; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 12px; line-height: 1.7;">
                            如果您沒有請求此驗證碼，請忽略此郵件。<br>
                            © PCMSTimetable 我的課表
                        </td>
                    </tr>
                </table>
            </td>
        </tr>
    </table>
</body>
</html>
            `
        })
    });

    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error('Resend API ' + response.status + (detail ? ': ' + detail.slice(0, 300) : ''));
    }
}

async function sendFeedbackEmail(env, email, type, content) {
    const typeLabel = FEEDBACK_TYPE_LABELS[type] || FEEDBACK_TYPE_LABELS.other;
    const recipients = adminEmails(env);
    if (!recipients.length) {
        throw new Error('ADMIN_EMAILS 未設定');
    }
    const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${env.RESEND_API_KEY}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            from: resendFrom(env),
            to: recipients,
            reply_to: email,
            subject: '【我的課表】使用者回饋 - ' + typeLabel,
            html: `
<!DOCTYPE html>
<html lang="zh-Hant">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>我的課表使用者回饋</title>
</head>
<body style="margin: 0; padding: 0; background-color: #0f172a;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
           style="width: 100%; margin: 0; padding: 0; background-color: #0f172a;">
        <tr>
            <td align="center" style="padding: 32px 16px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                       style="width: 100%; max-width: 620px; background-color: #1e293b; border: 1px solid #334155; border-radius: 14px;">
                    <tr>
                        <td align="center" style="padding: 32px 28px 18px 28px;">
                            <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
                                <tr>
                                    <td width="40" height="40" align="center" valign="middle"
                                        style="width: 40px; height: 40px; font-size: 0; line-height: 0;">
                                        <img src="https://pcmstimetable.com/assets/icons/book-logo-192.png"
                                             width="40" height="40" alt="我的課表"
                                             style="display: block; width: 40px; height: 40px; border: 0; outline: none; text-decoration: none;">
                                    </td>
                                    <td style="padding-left: 12px; color: #f8fafc; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 20px; font-weight: bold;">
                                        我的課表
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td align="center" style="padding: 0 28px 12px 28px; color: #cbd5e1; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 15px; line-height: 1.6;">
                            收到一則新的使用者回饋
                        </td>
                    </tr>
                    <tr>
                        <td style="padding: 10px 28px;">
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                                   style="width: 100%; background-color: #0f172a; border: 1px solid #334155; border-radius: 12px;">
                                <tr>
                                    <td style="padding: 18px 20px; color: #94a3b8; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 13px; line-height: 1.7;">
                                        <strong style="color: #e2e8f0;">使用者 Email：</strong>
                                        <a href="mailto:${escapeHtml(email)}" style="color: #818cf8; text-decoration: none;">${escapeHtml(email)}</a>
                                    </td>
                                </tr>
                                <tr>
                                    <td style="padding: 0 20px 18px 20px; color: #94a3b8; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 13px; line-height: 1.7;">
                                        <strong style="color: #e2e8f0;">回饋類型：</strong>${escapeHtml(typeLabel)}
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td style="padding: 10px 28px 28px 28px;">
                            <div style="margin-bottom: 8px; color: #cbd5e1; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 14px; font-weight: bold;">
                                回饋內容
                            </div>
                            <div style="padding: 18px 20px; border-radius: 12px; background-color: #0f172a; border: 1px solid #334155; color: #e2e8f0; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 14px; line-height: 1.8; word-break: break-word;">
                                ${escapeHtml(content).replace(/\r?\n/g, '<br>')}
                            </div>
                        </td>
                    </tr>
                    <tr>
                        <td align="center" style="padding: 0 28px 28px 28px; color: #64748b; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 12px; line-height: 1.7;">
                            可直接回覆此郵件聯絡使用者。<br>
                            © PCMSTimetable 我的課表
                        </td>
                    </tr>
                </table>
            </td>
        </tr>
    </table>
</body>
</html>
            `
        })
    });

    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error('Resend API ' + response.status + (detail ? ': ' + detail.slice(0, 300) : ''));
    }
}

async function sendFeedbackReplyEmail(env, feedback, status, message) {
    const typeLabel = FEEDBACK_TYPE_LABELS[feedback.type] || FEEDBACK_TYPE_LABELS.other;
    const statusLabel = FEEDBACK_STATUS_LABELS[status] || FEEDBACK_STATUS_LABELS.open;
    const sender = feedbackReplyFrom(env);
    const recipients = adminEmails(env);
    const payload = {
        from: sender,
        to: feedback.email,
        subject: '【我的課表】回饋回覆（' + statusLabel + '）- ' + typeLabel,
        html: `
<!DOCTYPE html>
<html lang="zh-Hant">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>我的課表回饋回覆</title>
</head>
<body style="margin: 0; padding: 0; background-color: #0f172a;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
           style="width: 100%; margin: 0; padding: 0; background-color: #0f172a;">
        <tr>
            <td align="center" style="padding: 32px 16px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                       style="width: 100%; max-width: 620px; background-color: #1e293b; border: 1px solid #334155; border-radius: 14px;">
                    <tr>
                        <td align="center" style="padding: 32px 28px 18px 28px;">
                            <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
                                <tr>
                                    <td width="40" height="40" align="center" valign="middle"
                                        style="width: 40px; height: 40px; font-size: 0; line-height: 0;">
                                        <img src="https://pcmstimetable.com/assets/icons/book-logo-192.png"
                                             width="40" height="40" alt="我的課表"
                                             style="display: block; width: 40px; height: 40px; border: 0; outline: none; text-decoration: none;">
                                    </td>
                                    <td style="padding-left: 12px; color: #f8fafc; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 20px; font-weight: bold;">
                                        我的課表
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td align="center" style="padding: 0 28px 12px 28px; color: #cbd5e1; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 15px; line-height: 1.6;">
                            管理員已更新您的回饋進度
                        </td>
                    </tr>
                    <tr>
                        <td style="padding: 10px 28px;">
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                                   style="width: 100%; background-color: #0f172a; border: 1px solid #334155; border-radius: 12px;">
                                <tr>
                                    <td style="padding: 18px 20px; color: #94a3b8; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 13px; line-height: 1.7;">
                                        <strong style="color: #e2e8f0;">目前狀態：</strong>${escapeHtml(statusLabel)}
                                    </td>
                                </tr>
                                <tr>
                                    <td style="padding: 0 20px 18px 20px; color: #94a3b8; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 13px; line-height: 1.7;">
                                        <strong style="color: #e2e8f0;">回饋類型：</strong>${escapeHtml(typeLabel)}
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td style="padding: 12px 28px 10px 28px; color: #cbd5e1; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 14px; font-weight: bold;">
                            您之前提交的回饋
                        </td>
                    </tr>
                    <tr>
                        <td style="padding: 0 28px;">
                            <div style="padding: 18px 20px; border-radius: 12px; background-color: #0f172a; border: 1px solid #334155; color: #cbd5e1; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 14px; line-height: 1.8; word-break: break-word;">
                                ${escapeHtml(feedback.content).replace(/\r?\n/g, '<br>')}
                            </div>
                        </td>
                    </tr>
                    <tr>
                        <td style="padding: 18px 28px 10px 28px; color: #cbd5e1; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 14px; font-weight: bold;">
                            管理員回覆
                        </td>
                    </tr>
                    <tr>
                        <td style="padding: 0 28px 28px 28px;">
                            <div style="padding: 18px 20px; border-radius: 12px; background-color: #172554; border: 1px solid #3730a3; color: #f8fafc; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 14px; line-height: 1.8; word-break: break-word;">
                                ${escapeHtml(message).replace(/\r?\n/g, '<br>')}
                            </div>
                        </td>
                    </tr>
                    <tr>
                        <td align="center" style="padding: 0 28px 28px 28px; color: #64748b; font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: 12px; line-height: 1.7;">
                            此郵件由 PCMSTimetable 管理員透過 ${escapeHtml(sender)} 寄出。<br>
                            © PCMSTimetable 我的課表
                        </td>
                    </tr>
                </table>
            </td>
        </tr>
    </table>
</body>
</html>
            `
    };
    if (recipients.length) payload.reply_to = recipients[0];

    const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${env.RESEND_API_KEY}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
    });

    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error('Resend API ' + response.status + (detail ? ': ' + detail.slice(0, 300) : ''));
    }
}

function requireVerificationServices(env, cors, requireResend) {
    if (!env || !env.TIMETABLE_KV) {
        return json({
            error: 'SERVER_MISCONFIGURED',
            message: 'Worker 未綁定 TIMETABLE_KV。'
        }, 500, cors);
    }
    if (requireResend && !env.RESEND_API_KEY) {
        return json({
            error: 'SERVER_MISCONFIGURED',
            message: 'Worker 未設定 RESEND_API_KEY 機密。'
        }, 500, cors);
    }
    return null;
}

async function verifyRegistrationCode(env, email, code, cors) {
    const serviceError = requireVerificationServices(env, cors, false);
    if (serviceError) return serviceError;

    if (!code) {
        return json({ error: 'INVALID_CODE', message: '請輸入 6 位 Email 驗證碼。' }, 400, cors);
    }

    const savedCode = await env.TIMETABLE_KV.get(verificationCodeKey(email));
    if (!savedCode) {
        return json({ error: 'CODE_EXPIRED', message: '驗證碼已過期，請重新取得。' }, 400, cors);
    }
    if (!timingSafeEqual(String(savedCode), code)) {
        const attemptsKey = verificationAttemptsKey(email);
        const attempts = toInt(await env.TIMETABLE_KV.get(attemptsKey), 0) + 1;
        if (attempts >= VERIFICATION_CODE_MAX_ATTEMPTS) {
            await Promise.all([
                env.TIMETABLE_KV.delete(verificationCodeKey(email)).catch(() => {}),
                env.TIMETABLE_KV.delete(attemptsKey).catch(() => {})
            ]);
            return json({
                error: 'TOO_MANY_ATTEMPTS',
                message: '驗證碼輸入錯誤次數過多，請重新取得驗證碼。'
            }, 429, Object.assign({}, cors, {
                'Retry-After': String(SEND_CODE_RATE_LIMIT_SECONDS)
            }));
        }
        await env.TIMETABLE_KV.put(attemptsKey, String(attempts), {
            expirationTtl: VERIFICATION_CODE_TTL_SECONDS
        });
        return json({ error: 'INVALID_CODE', message: 'Email 驗證碼不正確。' }, 400, cors);
    }
    await env.TIMETABLE_KV.delete(verificationAttemptsKey(email)).catch(() => {});
    return null;
}

async function handleLogin(request, env, cors) {
    const secretError = requireSecret(env, cors);
    if (secretError) return secretError;

    const serviceError = requireVerificationServices(env, cors, false);
    if (serviceError) return serviceError;

    const parsed = await readJson(request, cors);
    if (parsed.response) return parsed.response;

    const identifier = normalizeUsername(
        parsed.data.identifier !== undefined ? parsed.data.identifier : parsed.data.username
    );
    const password = typeof parsed.data.password === 'string' ? parsed.data.password : '';

    if (!identifier || !password) {
        return json({ error: 'INVALID_INPUT', message: '請輸入帳號名稱或 Email 與密碼。' }, 400, cors);
    }

    const loginLimitKey = 'login:ip:' + clientIp(request);
    const failedAttempts = toInt(await env.TIMETABLE_KV.get(loginLimitKey), 0);
    if (failedAttempts >= LOGIN_MAX_ATTEMPTS) {
        return json({
            error: 'TOO_MANY_ATTEMPTS',
            message: '登入失敗次數過多，請稍後再試。'
        }, 429, Object.assign({}, cors, {
            'Retry-After': String(LOGIN_WINDOW_SECONDS)
        }));
    }

    const { results } = await env.DB
        .prepare(
            'SELECT id, username, password_hash, display_name, role, class_name, created_at ' +
            'FROM users WHERE username = ? OR LOWER(display_name) = ? ' +
            'ORDER BY CASE WHEN username = ? THEN 0 ELSE 1 END LIMIT 2'
        )
        .bind(identifier, identifier, identifier)
        .all();

    const matches = results || [];
    let row = matches[0] || null;
    if (matches.length > 1) {
        // Email / username 完全相符時優先採用，避免同時撞到其他人的顯示名稱。
        row = matches.find(item => item.username === identifier) || null;
        if (!row) {
            return json({
                error: 'AMBIGUOUS_IDENTIFIER',
                message: '找到多個符合的帳號，請改用 Email 登入。'
            }, 409, cors);
        }
    }

    if (!row) {
        // 帳號不存在時仍做一次同等成本的雜湊，避免用回應時間探測帳號是否存在
        await deriveKey(password, new Uint8Array(PBKDF2_SALT_BYTES), PBKDF2_ITERATIONS);
        await recordLoginFailure(env, loginLimitKey, failedAttempts);
        return json({ error: 'INVALID_CREDENTIALS', message: '帳號或密碼不正確。' }, 401, cors);
    }

    const ok = await verifyPassword(password, row.password_hash);
    if (!ok) {
        await recordLoginFailure(env, loginLimitKey, failedAttempts);
        return json({ error: 'INVALID_CREDENTIALS', message: '帳號或密碼不正確。' }, 401, cors);
    }

    await env.TIMETABLE_KV.delete(loginLimitKey).catch(() => {});
    const token = await issueToken(env, { sub: row.id, username: row.username });
    return json({
        token,
        user: {
            id: row.id,
            username: row.username,
            displayName: row.display_name || '',
            role: row.role || 'user',
            class_name: row.class_name || null,
            createdAt: row.created_at || ''
        }
    }, 200, cors);
}

/** 前端可用它驗證 localStorage 內的 token 是否仍然有效（載入時還原登入狀態） */
async function handleMe(request, env, cors) {
    const auth = await requireUser(request, env, cors);
    if (auth.response) return auth.response;

    const row = await env.DB
        .prepare('SELECT id, username, display_name, role, class_name, created_at FROM users WHERE id = ?')
        .bind(auth.userId)
        .first();

    if (!row) {
        return json({ error: 'INVALID_TOKEN', message: '此帳號已不存在。' }, 401, cors);
    }

    return json({
        user: {
            id: row.id,
            username: row.username,
            displayName: row.display_name || '',
            role: row.role || 'user',
            class_name: row.class_name || null,
            createdAt: row.created_at || ''
        }
    }, 200, cors);
}

/**
 * PUT /api/user/class —— 更新自己的班別（class_name）
 * 傳空字串 / null 可以清除班別。班別只用於過濾 global_events 的 target_class。
 */
async function handleUpdateUserClass(request, env, cors) {
    const auth = await requireUser(request, env, cors);
    if (auth.response) return auth.response;

    const parsed = await readJson(request, cors);
    if (parsed.response) return parsed.response;

    const raw = parsed.data.class_name !== undefined ? parsed.data.class_name : parsed.data.className;
    const normalized = normalizeClassName(raw);
    if (normalized.error) {
        return json({ error: 'INVALID_INPUT', message: normalized.error }, 400, cors);
    }

    await env.DB
        .prepare('UPDATE users SET class_name = ? WHERE id = ?')
        .bind(normalized.value, auth.userId)
        .run();

    return json({ class_name: normalized.value }, 200, cors);
}

// ============================================================
// 課表
// ============================================================
async function handleGetTimetable(request, env, cors) {
    const url = new URL(request.url);
    const requestedClass = normalizeClassName(url.searchParams.get('class'));
    const authHeader = String(request.headers.get('Authorization') || '').trim();
    const isGuest = !/^Bearer\s+\S+/i.test(authHeader);

    // 公開訪客模式：必須指定班級，只讀 class_timetables，不接觸任何個人資料。
    if (isGuest) {
        if (requestedClass.error) {
            return json({ error: 'INVALID_INPUT', message: requestedClass.error }, 400, cors);
        }
        if (!requestedClass.value) {
            return json({
                error: 'CLASS_REQUIRED',
                message: '訪客讀取課表時必須提供 ?class=班級名稱。'
            }, 400, cors);
        }

        const { results } = await env.DB
            .prepare(CLASS_TIMETABLE_SELECT + ' WHERE class_name = ? ORDER BY day_of_week ASC, period ASC')
            .bind(requestedClass.value)
            .all();
        const guestRows = results || [];
        if (!guestRows.length) {
            return json({
                entries: [],
                source: 'class',
                class_name: requestedClass.value
            }, 200, cors);
        }
        return json({
            entries: guestRows,
            source: 'class',
            class_name: requestedClass.value
        }, 200, cors);
    }

    const auth = await requireUser(request, env, cors);
    if (auth.response) return auth.response;

    // ① 學生有設定班別，而且該班有管理員調過的模板 → 直接用模板（管理員改一次，全班同步）
    const userRow = await env.DB
        .prepare('SELECT class_name FROM users WHERE id = ?')
        .bind(auth.userId)
        .first();
    const className = (userRow && userRow.class_name) ? String(userRow.class_name) : '';

    if (className) {
        const template = await env.DB
            .prepare(CLASS_TIMETABLE_SELECT + ' WHERE class_name = ? ORDER BY day_of_week ASC, period ASC')
            .bind(className)
            .all();
        const templateRows = (template && template.results) || [];
        if (templateRows.length) {
            return json({
                entries: templateRows,
                source: 'class',
                class_name: className
            }, 200, cors);
        }

        // 有班級但尚無模板時，絕不可退回個人舊課表，但空模板不是 404。
        return json({
            entries: [],
            source: 'class',
            class_name: className
        }, 200, cors);
    }

    // ② 未設定班別 → 才使用該學生自己的課表
    const { results } = await env.DB
        .prepare(
            'SELECT id, day_of_week, period, subject, teacher, room, start_time, end_time ' +
            'FROM timetables WHERE user_id = ? ORDER BY day_of_week ASC, period ASC'
        )
        .bind(auth.userId)
        .all();

    return json({
        entries: results || [],
        source: 'user',
        class_name: className || null
    }, 200, cors);
}

/**
 * 整批取代目前用戶的課表（先 DELETE 再用 batch 一次寫入）。
 * D1 的 batch() 是單一交易：要麼全部成功，要麼全部回滾，
 * 不會出現「刪了舊課表但新課表只寫了一半」的情況。
 */
async function handleSaveTimetable(request, env, cors) {
    const auth = await requireUser(request, env, cors);
    if (auth.response) return auth.response;

    const parsed = await readJson(request, cors);
    if (parsed.response) return parsed.response;

    const rawEntries = Array.isArray(parsed.data) ? parsed.data : parsed.data.entries;
    const validated = normalizeTimetableEntries(rawEntries);
    if (validated.error) return timetableValidationError(validated, cors);
    const entries = validated.entries;

    const now = new Date().toISOString();
    const statements = [
        env.DB.prepare('DELETE FROM timetables WHERE user_id = ?').bind(auth.userId)
    ];

    entries.forEach(entry => {
        statements.push(
            env.DB
                .prepare(
                    'INSERT INTO timetables ' +
                    '(user_id, day_of_week, period, subject, teacher, room, start_time, end_time, created_at, updated_at) ' +
                    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
                )
                .bind(
                    auth.userId,
                    entry.day_of_week,
                    entry.period,
                    entry.subject,
                    entry.teacher,
                    entry.room,
                    entry.start_time,
                    entry.end_time,
                    now,
                    now
                )
        );
    });

    await env.DB.batch(statements);
    return json({ saved: entries.length, entries }, 200, cors);
}

/**
 * 驗證整批課堂資料（個人課表與班級模板共用）。
 * 回傳 { error, index } 或 { entries }。
 */
function normalizeTimetableEntries(rawEntries) {
    if (!Array.isArray(rawEntries)) return { error: 'INVALID_INPUT' };
    if (rawEntries.length > MAX_TIMETABLE_ENTRIES) return { error: 'TOO_MANY_ENTRIES' };

    const entries = [];
    const seen = new Set();

    for (let index = 0; index < rawEntries.length; index++) {
        const entry = normalizeTimetableEntry(rawEntries[index]);
        if (!entry) return { error: 'INVALID_ENTRY', index };

        const slot = entry.day_of_week + ':' + entry.period;
        if (seen.has(slot)) return { error: 'DUPLICATE_SLOT', index };
        seen.add(slot);
        entries.push(entry);
    }

    return { entries };
}

/** 把 normalizeTimetableEntries 的錯誤轉成 API 回應 */
function timetableValidationError(result, cors) {
    if (result.error === 'INVALID_INPUT') {
        return json({ error: 'INVALID_INPUT', message: '請求格式應為 { entries: [...] } 或直接傳陣列。' }, 400, cors);
    }
    if (result.error === 'TOO_MANY_ENTRIES') {
        return json({ error: 'TOO_MANY_ENTRIES', message: '課表節數超出上限（' + MAX_TIMETABLE_ENTRIES + '）。' }, 413, cors);
    }
    if (result.error === 'DUPLICATE_SLOT') {
        return json({ error: 'DUPLICATE_SLOT', message: '同一日同一節出現多於一筆課堂（第 ' + (result.index + 1) + ' 筆）。' }, 400, cors);
    }
    return json({ error: 'INVALID_ENTRY', message: '第 ' + (result.index + 1) + ' 筆課堂資料格式不正確。' }, 400, cors);
}

// ============================================================
// 班級課表模板（僅管理員）
//
//   管理員在後台調整某一班的整週課表；學生只要設定 users.class_name，
//   GET /api/timetable 就會優先讀這張表 → 管理員改一次，全班自動同步。
// ============================================================

const CLASS_TIMETABLE_SELECT =
    'SELECT id, class_name, day_of_week, period, subject, teacher, room, start_time, end_time, note, updated_at ' +
    'FROM class_timetables';

async function handleAdminGetClassTimetable(request, env, cors) {
    const auth = await requireAdmin(request, env, cors);
    if (auth.response) return auth.response;

    const url = new URL(request.url);
    const className = normalizeClassName(url.searchParams.get('class'));
    if (className.error || !className.value) {
        return json({ error: 'INVALID_INPUT', message: '請提供班級名稱，例如 ?class=D1A。' }, 400, cors);
    }

    const { results } = await env.DB
        .prepare(CLASS_TIMETABLE_SELECT + ' WHERE class_name = ? ORDER BY day_of_week ASC, period ASC')
        .bind(className.value)
        .all();

    return json({ class_name: className.value, entries: results || [] }, 200, cors);
}

/**
 * 全量替換某班課表：先 DELETE 再用 batch 一次寫入（單一交易）。
 */
async function handleAdminSaveClassTimetable(request, env, cors) {
    const auth = await requireAdmin(request, env, cors);
    if (auth.response) return auth.response;

    const parsed = await readJson(request, cors);
    if (parsed.response) return parsed.response;

    const rawClass = parsed.data.class_name !== undefined ? parsed.data.class_name : parsed.data.className;
    const className = normalizeClassName(rawClass);
    if (className.error) {
        return json({ error: 'INVALID_INPUT', message: className.error }, 400, cors);
    }
    if (!className.value) {
        return json({ error: 'INVALID_INPUT', message: '請提供班級名稱（class_name）。' }, 400, cors);
    }

    const rawEntries = Array.isArray(parsed.data) ? parsed.data : parsed.data.entries;
    const validated = normalizeTimetableEntries(rawEntries);
    if (validated.error) return timetableValidationError(validated, cors);

    const now = new Date().toISOString();
    const statements = [
        env.DB.prepare('DELETE FROM class_timetables WHERE class_name = ?').bind(className.value)
    ];

    validated.entries.forEach(entry => {
        statements.push(
            env.DB
                .prepare(
                    'INSERT INTO class_timetables ' +
                    '(id, class_name, day_of_week, period, subject, teacher, room, start_time, end_time, note, updated_at) ' +
                    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
                )
                .bind(
                    crypto.randomUUID(),
                    className.value,
                    entry.day_of_week,
                    entry.period,
                    entry.subject,
                    entry.teacher,
                    entry.room,
                    entry.start_time,
                    entry.end_time,
                    entry.note,
                    now
                )
        );
    });

    await env.DB.batch(statements);
    return json({
        class_name: className.value,
        saved: validated.entries.length,
        entries: validated.entries
    }, 200, cors);
}

function normalizeTimetableEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const day = toInt(raw.day_of_week !== undefined ? raw.day_of_week : raw.dayOfWeek, NaN);
    const period = toInt(raw.period, NaN);
    const subject = toText(raw.subject, 60);

    if (!Number.isInteger(day) || day < 1 || day > 7) return null;
    if (!Number.isInteger(period) || period < 1 || period > 20) return null;
    if (!subject) return null;

    return {
        day_of_week: day,
        period,
        subject,
        teacher: toText(raw.teacher, 60),
        room: toText(raw.room, 60),
        start_time: toTime(raw.start_time !== undefined ? raw.start_time : raw.start),
        end_time: toTime(raw.end_time !== undefined ? raw.end_time : raw.end),
        // 備註（測驗範圍／作業／特別安排…）：前端「課堂詳情卡」用；
        // 冇填＝NULL（前端一律顯示「無」）。個人課表 timetables 唔存呢個欄位。
        note: toText(raw.note, 200) || null
    };
}

// ============================================================
// 測驗
// ============================================================
async function handleGetQuizzes(request, env, cors) {
    const auth = await requireUser(request, env, cors);
    if (auth.response) return auth.response;

    const { results } = await env.DB
        .prepare(
            'SELECT id, subject, date, score, created_at FROM quizzes ' +
            'WHERE user_id = ? ORDER BY date DESC, id DESC'
        )
        .bind(auth.userId)
        .all();

    return json({ quizzes: results || [] }, 200, cors);
}

async function handleSaveQuiz(request, env, cors) {
    const auth = await requireUser(request, env, cors);
    if (auth.response) return auth.response;

    const parsed = await readJson(request, cors);
    if (parsed.response) return parsed.response;

    const subject = toText(parsed.data.subject, 60);
    const date = normalizeDate(parsed.data.date);
    const score = Number(parsed.data.score);

    if (!subject) {
        return json({ error: 'INVALID_INPUT', message: '請提供科目名稱。' }, 400, cors);
    }
    if (!date) {
        return json({ error: 'INVALID_INPUT', message: '日期格式應為 YYYY-MM-DD。' }, 400, cors);
    }
    if (!Number.isFinite(score) || score < 0 || score > 1000) {
        return json({ error: 'INVALID_INPUT', message: '分數必須是 0 至 1000 之間的數字。' }, 400, cors);
    }

    const createdAt = new Date().toISOString();
    const result = await env.DB
        .prepare('INSERT INTO quizzes (user_id, subject, date, score, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(auth.userId, subject, date, score, createdAt)
        .run();

    const id = result && result.meta ? result.meta.last_row_id : null;
    return json({ quiz: { id, subject, date, score, created_at: createdAt } }, 201, cors);
}

// ============================================================
// 全局月曆事件（考試 / 假期 / 活動）
//
//   讀取：公開（GET /api/events），可選 ?class=D1A 只取全校＋該班級
//   寫入：僅管理員（role = 'admin'）
// ============================================================

const EVENT_SELECT =
    'SELECT id, type, title, date, end_date, target_class, created_by, created_at ' +
    'FROM global_events';

async function handleGetEvents(request, env, cors) {
    const url = new URL(request.url);
    // 優先採用 ?class=；無帶就自動用登入用戶在 D1 內的 class_name
    let targetClass = toText(url.searchParams.get('class'), EVENT_CLASS_MAX);
    if (!targetClass) targetClass = await resolveRequestClassName(request, env);

    const statement = targetClass
        ? env.DB
            .prepare(EVENT_SELECT +
                " WHERE target_class IS NULL OR target_class = '' OR target_class = ?" +
                ' ORDER BY date ASC, created_at ASC')
            .bind(targetClass)
        : env.DB.prepare(EVENT_SELECT + ' ORDER BY date ASC, created_at ASC');

    const { results } = await statement.all();
    return json({ events: results || [] }, 200, cors);
}

/**
 * 由 Authorization header 解析登入用戶在 D1 的 class_name（用於過濾全局事件）。
 * 未登入 / token 無效 / 未設定班別 → 回傳 ''（＝不按班級過濾）。
 */
async function resolveRequestClassName(request, env) {
    if (!env || !env.JWT_SECRET) return '';
    const header = String(request.headers.get('Authorization') || '').trim();
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return '';

    const payload = await verifyJwt(match[1].trim(), env.JWT_SECRET);
    if (!payload || !payload.sub) return '';

    const row = await env.DB
        .prepare('SELECT class_name FROM users WHERE id = ?')
        .bind(String(payload.sub))
        .first();
    return (row && row.class_name) ? String(row.class_name) : '';
}

async function handleGetHolidays(request, env, cors) {
    const url = new URL(request.url);
    let targetClass = toText(url.searchParams.get('class'), EVENT_CLASS_MAX);
    if (!targetClass) targetClass = await resolveRequestClassName(request, env);

    const statement = targetClass
        ? env.DB
            .prepare(EVENT_SELECT +
                " WHERE type = 'holiday' AND " +
                "(target_class IS NULL OR target_class = '' OR target_class = ?)" +
                ' ORDER BY date ASC, created_at ASC')
            .bind(targetClass)
        : env.DB.prepare(
            EVENT_SELECT +
            " WHERE type = 'holiday'" +
            ' ORDER BY date ASC, created_at ASC'
        );

    const { results } = await statement.all();
    return json({ holidays: results || [] }, 200, cors);
}

// ============================================================
// 天氣警告（SMG 風球 / 暴雨）
// ============================================================
//
// 瀏覽器不可以直接抓 rss.smg.gov.mo：
//   · 該站 http / https 都正常，但完全不發 Access-Control-Allow-Origin，瀏覽器一定擋；
//     而且 http:// 在 https 頁面會被當成 mixed content。
//   · 舊寫法靠 api.allorigins.win 免費代理，那個服務已經極不穩定（實測經常 12 秒以上超時），
//     風球警告因此長期靜默失效。
// 所以改由 Worker 伺服器端抓（伺服器端沒有同源政策），加 5 分鐘快取；
// 前端只是打自己後端的一支 GET，不會再受第三方代理影響。
const SMG_WARNING_URL = 'https://rss.smg.gov.mo/c_WSignal_rss.xml';
const SMG_WARNING_CACHE_KEY = 'https://smg-warning.internal/c_WSignal_rss.xml';
const SMG_WARNING_CACHE_TTL_SECONDS = 300;   // 5 分鐘：SMG 本身也是幾分鐘才更新一次
const SMG_WARNING_TIMEOUT_MS = 8000;

async function handleWeatherWarning(request, env, cors) {
    const cache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
    const cacheKey = new Request(SMG_WARNING_CACHE_KEY);

    if (cache) {
        const cached = await cache.match(cacheKey);
        // 快取內不存 CORS 標頭（來源因請求而異），讀出時才補上
        if (cached) return smgWarningResponse(await cached.text(), cors);
    }

    let xml = '';
    try {
        const upstream = await fetch(SMG_WARNING_URL, {
            headers: {
                Accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.8',
                'User-Agent': 'pcmstimetable-api/1.0 (+https://pcmstimetable.com)'
            },
            signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
                ? AbortSignal.timeout(SMG_WARNING_TIMEOUT_MS)
                : undefined
        });
        if (!upstream.ok) throw new Error('HTTP ' + upstream.status);
        xml = await upstream.text();
    } catch (error) {
        console.error('[weather] SMG RSS 抓取失敗:', error && error.message ? error.message : error);
    }

    // 抓不到就明確回 502，前端會收起警告列；絕不可以假裝「沒有風球」
    if (!String(xml).trim()) {
        return json({ error: 'UPSTREAM_ERROR', message: '暫時無法取得澳門天氣警告。' }, 502, cors);
    }

    if (cache) {
        try {
            await cache.put(cacheKey, new Response(xml, {
                headers: {
                    'Content-Type': 'application/xml; charset=utf-8',
                    'Cache-Control': 'max-age=' + SMG_WARNING_CACHE_TTL_SECONDS
                }
            }));
        } catch (error) {
            // 快取寫入失敗不影響這次回應
        }
    }

    return smgWarningResponse(xml, cors);
}

function smgWarningResponse(xml, cors) {
    return new Response(xml, {
        status: 200,
        headers: Object.assign({
            'Content-Type': 'application/xml; charset=utf-8',
            'Cache-Control': 'public, max-age=' + SMG_WARNING_CACHE_TTL_SECONDS
        }, cors || {})
    });
}

async function handleCreateEvent(request, env, cors) {
    const auth = await requireAdmin(request, env, cors);
    if (auth.response) return auth.response;

    const parsed = await readJson(request, cors);
    if (parsed.response) return parsed.response;

    const event = normalizeEventInput(parsed.data, null);
    if (event.error) return json({ error: 'INVALID_INPUT', message: event.error }, 400, cors);

    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    await env.DB
        .prepare(
            'INSERT INTO global_events ' +
            '(id, type, title, date, end_date, target_class, created_by, created_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .bind(id, event.type, event.title, event.date, event.endDate, event.targetClass, auth.userId, createdAt)
        .run();

    return json({
        event: {
            id,
            type: event.type,
            title: event.title,
            date: event.date,
            end_date: event.endDate,
            target_class: event.targetClass,
            created_by: auth.userId,
            created_at: createdAt
        }
    }, 201, cors);
}

async function handleUpdateEvent(request, env, cors, id) {
    const auth = await requireAdmin(request, env, cors);
    if (auth.response) return auth.response;

    const parsed = await readJson(request, cors);
    if (parsed.response) return parsed.response;

    const existing = await env.DB.prepare(EVENT_SELECT + ' WHERE id = ?').bind(id).first();
    if (!existing) {
        return json({ error: 'NOT_FOUND', message: '找不到此事件。' }, 404, cors);
    }

    const event = normalizeEventInput(parsed.data, existing);
    if (event.error) return json({ error: 'INVALID_INPUT', message: event.error }, 400, cors);

    await env.DB
        .prepare('UPDATE global_events SET type = ?, title = ?, date = ?, end_date = ?, target_class = ? WHERE id = ?')
        .bind(event.type, event.title, event.date, event.endDate, event.targetClass, id)
        .run();

    return json({
        event: {
            id,
            type: event.type,
            title: event.title,
            date: event.date,
            end_date: event.endDate,
            target_class: event.targetClass,
            created_by: existing.created_by || '',
            created_at: existing.created_at || ''
        }
    }, 200, cors);
}

async function handleDeleteEvent(request, env, cors, id) {
    const auth = await requireAdmin(request, env, cors);
    if (auth.response) return auth.response;

    const existing = await env.DB.prepare('SELECT id FROM global_events WHERE id = ?').bind(id).first();
    if (!existing) {
        return json({ error: 'NOT_FOUND', message: '找不到此事件。' }, 404, cors);
    }

    await env.DB.prepare('DELETE FROM global_events WHERE id = ?').bind(id).run();
    return json({ deleted: true, id }, 200, cors);
}

/**
 * 驗證事件輸入。existing = 修改時的原值（未提供的欄位會沿用）。
 * 回傳 { error } 表示驗證失敗，否則回傳正規化後的欄位。
 */
function normalizeEventInput(raw, existing) {
    const base = existing || {};
    const data = (raw && typeof raw === 'object') ? raw : {};

    const type = data.type === undefined ? toText(base.type, 16) || 'event' : toText(data.type, 16);
    if (EVENT_TYPES.indexOf(type) === -1) {
        return { error: '事件類型必須是 exam、holiday 或 event。' };
    }

    const title = data.title === undefined ? toText(base.title, EVENT_TITLE_MAX) : toText(data.title, EVENT_TITLE_MAX);
    if (!title) return { error: '請輸入事件標題。' };

    const date = data.date === undefined ? normalizeDate(base.date) : normalizeDate(data.date);
    if (!date) return { error: '日期格式應為 YYYY-MM-DD。' };

    const rawEnd = data.end_date !== undefined
        ? data.end_date
        : (data.endDate !== undefined ? data.endDate : base.end_date);
    let endDate = null;
    if (rawEnd !== undefined && rawEnd !== null && String(rawEnd).trim() !== '') {
        endDate = normalizeDate(rawEnd);
        if (!endDate) return { error: '結束日期格式應為 YYYY-MM-DD。' };
        if (endDate < date) return { error: '結束日期不可以早於開始日期。' };
    }

    const rawClass = data.target_class !== undefined
        ? data.target_class
        : (data.targetClass !== undefined ? data.targetClass : base.target_class);
    const targetClass = toText(rawClass, EVENT_CLASS_MAX) || null;

    return { type, title, date, endDate, targetClass };
}

// ============================================================
// 認證工具（JWT）
// ============================================================
async function requireUser(request, env, cors) {
    if (!env.JWT_SECRET) {
        return { response: json({ error: 'SERVER_MISCONFIGURED', message: 'Worker 未設定 JWT_SECRET 機密。' }, 500, cors) };
    }

    const header = request.headers.get('Authorization') || '';
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) {
        return { response: json({ error: 'UNAUTHORIZED', message: '請先登入。' }, 401, cors) };
    }

    const payload = await verifyJwt(match[1].trim(), env.JWT_SECRET);
    if (!payload || !payload.sub) {
        return { response: json({ error: 'INVALID_TOKEN', message: '登入憑證無效或已過期，請重新登入。' }, 401, cors) };
    }

    return { userId: String(payload.sub), payload };
}

/**
 * 管理員權限校驗：先驗 JWT，再即時由 D1 讀取 role。
 * 刻意不把 role 寫入 JWT —— 管理員被降權後，舊 token 亦會立即失效。
 */
async function requireAdmin(request, env, cors) {
    const auth = await requireUser(request, env, cors);
    if (auth.response) return auth;

    const row = await env.DB
        .prepare('SELECT role FROM users WHERE id = ?')
        .bind(auth.userId)
        .first();

    if (!row || row.role !== 'admin') {
        return { response: json({ error: 'FORBIDDEN', message: '需要管理員權限。' }, 403, cors) };
    }
    return auth;
}

async function issueToken(env, claims) {
    if (!env.JWT_SECRET) {
        throw new Error('JWT_SECRET 未設定：請執行 `npx wrangler secret put JWT_SECRET`');
    }
    const now = Math.floor(Date.now() / 1000);
    const ttl = toInt(env.JWT_TTL_SECONDS, DEFAULT_JWT_TTL_SECONDS) || DEFAULT_JWT_TTL_SECONDS;
    return signJwt(Object.assign({}, claims, { iat: now, exp: now + ttl }), env.JWT_SECRET);
}

/** 註冊 / 登入前先確認 JWT_SECRET 已設定，避免寫入用戶後才失敗 */
function requireSecret(env, cors) {
    if (env && env.JWT_SECRET) return null;
    return json({ error: 'SERVER_MISCONFIGURED', message: 'Worker 未設定 JWT_SECRET 機密。' }, 500, cors);
}

async function hmacKey(secret) {
    return crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign', 'verify']
    );
}

async function signJwt(payload, secret) {
    const header = base64UrlFromString(JSON.stringify({ alg: JWT_ALG, typ: 'JWT' }));
    const body = base64UrlFromString(JSON.stringify(payload));
    const data = header + '.' + body;
    const key = await hmacKey(secret);
    const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
    return data + '.' + bytesToBase64Url(new Uint8Array(signature));
}

async function verifyJwt(token, secret) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;

    const [header, body, signature] = parts;
    let valid = false;
    try {
        const key = await hmacKey(secret);
        valid = await crypto.subtle.verify(
            'HMAC',
            key,
            base64UrlToBytes(signature),
            encoder.encode(header + '.' + body)
        );
    } catch (error) {
        return null;
    }
    if (!valid) return null;

    let payload;
    try {
        payload = JSON.parse(stringFromBase64Url(body));
    } catch (error) {
        return null;
    }
    if (!payload || typeof payload !== 'object') return null;

    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
    if (typeof payload.nbf === 'number' && payload.nbf > now + 60) return null;
    return payload;
}

// ============================================================
// 認證工具（PBKDF2 密碼雜湊）
// ============================================================
async function deriveKey(password, salt, iterations) {
    const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(password),
        { name: 'PBKDF2' },
        false,
        ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', hash: PBKDF2_HASH, salt, iterations },
        key,
        PBKDF2_KEY_BITS
    );
    return new Uint8Array(bits);
}

/** 產生存放格式：pbkdf2$SHA-256$<iterations>$<salt_b64>$<hash_b64> */
async function hashPassword(password) {
    const salt = crypto.getRandomValues(new Uint8Array(PBKDF2_SALT_BYTES));
    const derived = await deriveKey(password, salt, PBKDF2_ITERATIONS);
    return [
        'pbkdf2',
        PBKDF2_HASH,
        String(PBKDF2_ITERATIONS),
        bytesToBase64(salt),
        bytesToBase64(derived)
    ].join('$');
}

async function verifyPassword(password, stored) {
    if (typeof stored !== 'string') return false;
    const parts = stored.split('$');
    if (parts.length !== 5 || parts[0] !== 'pbkdf2') return false;

    const iterations = toInt(parts[2], 0);
    if (!iterations || iterations < 1000) return false;

    let salt;
    try {
        salt = base64ToBytes(parts[3]);
    } catch (error) {
        return false;
    }

    const derived = await deriveKey(password, salt, iterations);
    return timingSafeEqual(bytesToBase64(derived), parts[4]);
}

/** 固定時間比對，避免由比較時間推測雜湊內容 */
function timingSafeEqual(a, b) {
    const left = encoder.encode(String(a));
    const right = encoder.encode(String(b));
    if (left.length !== right.length) return false;
    let diff = 0;
    for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
    return diff === 0;
}

// ============================================================
// 輸入處理 / 驗證
// ============================================================
async function readJson(request, cors) {
    const contentLength = toInt(request.headers.get('content-length'), 0);
    if (contentLength > MAX_BODY_BYTES) {
        return { response: json({ error: 'PAYLOAD_TOO_LARGE', message: '請求內容過大。' }, 413, cors) };
    }

    let text = '';
    try {
        text = await request.text();
    } catch (error) {
        return { response: json({ error: 'INVALID_JSON', message: '無法讀取請求內容。' }, 400, cors) };
    }

    if (!text) return { data: {} };
    if (text.length > MAX_BODY_BYTES) {
        return { response: json({ error: 'PAYLOAD_TOO_LARGE', message: '請求內容過大。' }, 413, cors) };
    }

    try {
        const data = JSON.parse(text);
        if (!data || typeof data !== 'object') {
            return { response: json({ error: 'INVALID_JSON', message: '請求內容必須是 JSON 物件。' }, 400, cors) };
        }
        return { data };
    } catch (error) {
        return { response: json({ error: 'INVALID_JSON', message: '請求內容不是有效的 JSON。' }, 400, cors) };
    }
}

function normalizeUsername(value) {
    return String(value === undefined || value === null ? '' : value).trim().toLowerCase();
}

function normalizeEmail(value) {
    const email = normalizeUsername(value);
    if (!email || email.length > EMAIL_MAX || !EMAIL_PATTERN.test(email)) return '';
    return email;
}

function normalizeVerificationCode(value) {
    const code = String(value === undefined || value === null ? '' : value).trim();
    return VERIFICATION_CODE_PATTERN.test(code) ? code : '';
}

function normalizeFeedbackContent(value) {
    if (value === undefined || value === null) return '';
    return String(value).replace(/\r\n/g, '\n').trim();
}

function normalizeDisplayName(value) {
    return toText(value, DISPLAY_NAME_MAX);
}

/**
 * 班別名稱：空 / null → null（清除班別）；
 * 只接受英文字母、數字、空格與 . _ -，最長 EVENT_CLASS_MAX 字。
 */
function normalizeClassName(value) {
    if (value === undefined || value === null) return { value: null };
    const text = String(value).trim();
    if (!text) return { value: null };
    if (text.length > EVENT_CLASS_MAX) {
        return { error: '班別名稱不可超過 ' + EVENT_CLASS_MAX + ' 個字元。' };
    }
    if (!/^[\p{Script=Han}A-Za-z0-9._\- ]+$/u.test(text)) {
        return { error: '班別名稱只可包含中英文字母、數字、空格與 . _ - 符號。' };
    }
    return { value: text };
}

function validateCredentials(username, password) {
    if (!username || username.length > EMAIL_MAX || !EMAIL_PATTERN.test(username)) {
        return '請輸入有效的 Email。';
    }
    if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
        return '密碼長度需為 ' + PASSWORD_MIN + ' 至 ' + PASSWORD_MAX + ' 個字元。';
    }
    return '';
}

function toText(value, maxLength) {
    if (value === undefined || value === null) return '';
    const text = String(value).trim();
    return maxLength ? text.slice(0, maxLength) : text;
}

function toInt(value, fallback) {
    const number = Number.parseInt(value, 10);
    return Number.isFinite(number) ? number : fallback;
}

function clientIp(request) {
    const cloudflareIp = request.headers.get('CF-Connecting-IP');
    if (cloudflareIp) return cloudflareIp.trim();
    const forwarded = request.headers.get('X-Forwarded-For') || '';
    return forwarded.split(',')[0].trim() || 'unknown';
}

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** 只接受 HH:MM（或 HH:MM:SS，會截成 HH:MM）；其他一律 null */
function toTime(value) {
    const text = toText(value, 8);
    const match = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(text);
    return match ? match[1] + ':' + match[2] : null;
}

/** 只接受真實存在的 YYYY-MM-DD 日期 */
function normalizeDate(value) {
    const text = toText(value, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!match) return '';
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    const ok = date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day;
    return ok ? text : '';
}

function isUniqueViolation(error) {
    const message = String(error && error.message ? error.message : error);
    return /UNIQUE constraint failed/i.test(message);
}

// ============================================================
// CORS / JSON / Base64 工具
// ============================================================
function allowedOrigins(env) {
    const raw = (env && env.ALLOWED_ORIGINS) || DEFAULT_ALLOWED_ORIGINS;
    return String(raw).split(',').map(item => item.trim()).filter(Boolean);
}

/**
 * 本機開發來源：localhost / 127.0.0.1 / [::1]，任何埠都算。
 * 以前白名單硬寫死 5500、5173、8080，一換埠（例如 python -m http.server 8000）
 * 所有 API 就會被瀏覽器 CORS 擋掉，前端只會靜靜退化成「離線示範資料」，極難察覺。
 * 正式網域仍然只認 ALLOWED_ORIGINS 白名單，不受此規則影響。
 */
function isLocalDevOrigin(origin) {
    let hostname = '';
    try {
        hostname = new URL(origin).hostname;
    } catch (error) {
        return false;
    }
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

function corsHeaders(request, env) {
    const origin = request.headers.get('Origin') || '';
    const list = allowedOrigins(env);
    const headers = {
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Max-Age': '86400',
        'Vary': 'Origin'
    };

    const wildcard = list.indexOf('*') !== -1;
    const allowed = wildcard || list.indexOf(origin) !== -1 || isLocalDevOrigin(origin);
    if (origin && allowed) {
        headers['Access-Control-Allow-Origin'] = wildcard ? '*' : origin;
    }
    return headers;
}

function json(body, status, extraHeaders) {
    return new Response(JSON.stringify(body), {
        status: status || 200,
        headers: Object.assign(
            { 'Content-Type': 'application/json; charset=utf-8' },
            extraHeaders || {}
        )
    });
}

function bytesToBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
}

function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function bytesToBase64Url(bytes) {
    return bytesToBase64(bytes)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

function base64UrlFromString(text) {
    return bytesToBase64Url(encoder.encode(text));
}

function stringFromBase64Url(text) {
    return decoder.decode(base64UrlToBytes(text));
}

function base64UrlToBytes(text) {
    const value = String(text || '');
    const padded = value + '='.repeat((4 - (value.length % 4)) % 4);
    return base64ToBytes(padded.replace(/-/g, '+').replace(/_/g, '/'));
}
