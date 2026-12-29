// 離線煙霧測試：用 in-memory 假 D1 驗證 Worker 路由邏輯，不需要 wrangler / 網絡。
// 執行：node test/smoke.mjs
import worker from '../src/index.js';
import { createFakeD1, createFakeKV } from './fake-d1.mjs';

const { DB, state } = createFakeD1();
const { KV, state: kvState } = createFakeKV();

const env = {
    DB,
    TIMETABLE_KV: KV,
    RESEND_API_KEY: 'test-resend-key',
    JWT_SECRET: 'test-secret-do-not-use',
    ALLOWED_ORIGINS: 'https://pcmstimetable.com',
    ADMIN_EMAILS: 'admin-one@example.com, admin-two@example.com'
};
const ORIGIN = 'https://pcmstimetable.com';

let failures = 0;
function check(name, condition, extra) {
    if (condition) { console.log('  ok  ' + name); return; }
    failures++;
    console.log('FAIL  ' + name, extra === undefined ? '' : extra);
}

function call(path, { method = 'GET', body, token, origin = ORIGIN, headers: extraHeaders } = {}) {
    const headers = { Origin: origin };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    if (extraHeaders) Object.assign(headers, extraHeaders);
    return worker.fetch(new Request('https://api.test' + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    }), env, {});
}

const health = await call('/api/health');
check('health 200', health.status === 200);
check('CORS allow-origin', health.headers.get('access-control-allow-origin') === ORIGIN);

const corsDenied = await call('/api/health', { origin: 'https://evil.example' });
check('CORS 拒絕非白名單來源', corsDenied.headers.get('access-control-allow-origin') === null);

// 本機開發：任何 loopback 埠都要放行，否則前端一換埠就整站 API 被擋
// （曾因只白名單 5500 / 5173 / 8080，用 `python -m http.server 8000` 時全站退化成示範資料）
for (const localOrigin of ['http://localhost:8000', 'http://127.0.0.1:5500', 'http://[::1]:9000']) {
    const localCors = await call('/api/health', { origin: localOrigin });
    check('CORS 放行本機來源 ' + localOrigin, localCors.headers.get('access-control-allow-origin') === localOrigin);
}

const preflight = await worker.fetch(new Request('https://api.test/api/user/class', {
    method: 'OPTIONS',
    headers: {
        Origin: ORIGIN,
        'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers': 'Content-Type, Authorization'
    }
}), env, {});
check('OPTIONS 204', preflight.status === 204);
check('CORS 允許 PUT', /\bPUT\b/.test(preflight.headers.get('access-control-allow-methods') || ''),
    preflight.headers.get('access-control-allow-methods'));
check('CORS 允許 DELETE', /\bDELETE\b/.test(preflight.headers.get('access-control-allow-methods') || ''),
    preflight.headers.get('access-control-allow-methods'));
check('CORS 允許必要 Headers',
    /Content-Type/.test(preflight.headers.get('access-control-allow-headers') || '') &&
    /Authorization/.test(preflight.headers.get('access-control-allow-headers') || ''),
    preflight.headers.get('access-control-allow-headers'));

const originalFetch = globalThis.fetch;
let resendRequest = null;
globalThis.fetch = async (url, options) => {
    if (String(url) !== 'https://api.resend.com/emails') {
        throw new Error('測試不應呼叫外部網址：' + url);
    }
    resendRequest = {
        url: String(url),
        method: options && options.method,
        headers: options && options.headers,
        body: options && JSON.parse(options.body)
    };
    return new Response(JSON.stringify({ id: 'email-test-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
    });
};

let sentCode;
try {
    sentCode = await call('/api/send-code', {
        method: 'POST',
        body: { email: 'Demo@Example.com' }
    });
} finally {
    globalThis.fetch = originalFetch;
}
const sentCodeBody = await sentCode.json();
const demoCode = await KV.get('code:demo@example.com');
check('send-code 200', sentCode.status === 200, sentCode.status);
check('send-code 回傳 5 分鐘有效期', sentCodeBody.expiresIn === 300, sentCodeBody);
check('驗證碼為 6 位數字', /^\d{6}$/.test(demoCode || ''), demoCode);
check('KV 保存於 code:<email>', kvState.lastPut && kvState.lastPut.key === 'code:demo@example.com', kvState.lastPut);
check('KV TTL 為 300 秒', kvState.lastPut && kvState.lastPut.expirationTtl === 300, kvState.lastPut);
check('Resend 使用指定寄件人', resendRequest && resendRequest.body.from === 'no-reply@pcmstimetable.com', resendRequest);
check('Resend 主旨維持不變', resendRequest && resendRequest.body.subject === '【我的課表】註冊驗證碼', resendRequest);
check('Resend 帶上 API Key', resendRequest && resendRequest.headers.Authorization === 'Bearer test-resend-key', resendRequest);
check('驗證碼郵件使用 table 佈局', resendRequest && /<table[^>]+role="presentation"/.test(resendRequest.body.html), resendRequest);
check('驗證碼郵件使用深色背景', resendRequest && resendRequest.body.html.includes('background-color: #0f172a'), resendRequest);
check('驗證碼郵件使用繁體中文', resendRequest &&
    resendRequest.body.html.includes('我的課表') &&
    resendRequest.body.html.includes('您正在進行郵箱驗證') &&
    resendRequest.body.html.includes('請勿洩露給他人') &&
    !resendRequest.body.html.includes('我的课表'), resendRequest);
check('驗證碼郵件使用外部書本 Logo', resendRequest &&
    resendRequest.body.html.includes('src="https://pcmstimetable.com/assets/icons/book-logo-192.png"') &&
    !resendRequest.body.html.includes('📚'), resendRequest);
check('驗證碼郵件品牌署名為 PCMSTimetable', resendRequest &&
    resendRequest.body.html.includes('© PCMSTimetable 我的課表') &&
    !resendRequest.body.html.includes('© pcmstimetable'), resendRequest);
check('驗證碼郵件包含大號驗證碼', resendRequest &&
    resendRequest.body.html.includes('font-size: 36px') &&
    resendRequest.body.html.includes(demoCode), resendRequest);
check('驗證碼郵件沒有 style 標籤', resendRequest && !/<style[\s>]/i.test(resendRequest.body.html), resendRequest);
check('驗證碼沒有回傳前端', sentCodeBody.code === undefined && sentCodeBody.ok === true, sentCodeBody);

const invalidEmail = await call('/api/send-code', {
    method: 'POST',
    body: { email: 'not-an-email' }
});
check('send-code 拒絕無效 Email', invalidEmail.status === 400, invalidEmail.status);

const invalidEmailWithIp = await call('/api/send-code', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '198.51.100.30' },
    body: { email: 'not-an-email' }
});
check('無效 Email 不消耗 send-code 防刷額度',
    invalidEmailWithIp.status === 400 &&
    (await KV.get('send-code:ip:198.51.100.30')) === null,
    invalidEmailWithIp.status);

let rateLimitResendCalls = 0;
let rateLimitCallsAfterDuplicates = 0;
let lastRateLimitResendBody = null;
globalThis.fetch = async (url, options) => {
    if (String(url) !== 'https://api.resend.com/emails') {
        throw new Error('測試不應呼叫外部網址：' + url);
    }
    rateLimitResendCalls++;
    lastRateLimitResendBody = JSON.parse(options.body);
    return new Response(JSON.stringify({ id: 'rate-limit-test-' + rateLimitResendCalls }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
    });
};

let sendCodeFirst;
let sendCodeDuplicateEmail;
let sendCodeDuplicateIp;
let customFromResponse;
try {
    sendCodeFirst = await call('/api/send-code', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '198.51.100.31' },
        body: { email: 'RateLimit-A@Example.com' }
    });
    sendCodeDuplicateEmail = await call('/api/send-code', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '198.51.100.32' },
        body: { email: 'ratelimit-a@example.com' }
    });
    sendCodeDuplicateIp = await call('/api/send-code', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '198.51.100.31' },
        body: { email: 'ratelimit-b@example.com' }
    });
    rateLimitCallsAfterDuplicates = rateLimitResendCalls;
    const envCustomFrom = Object.assign({}, env, { RESEND_FROM: 'support@pcmstimetable.com' });
    customFromResponse = await worker.fetch(new Request('https://api.test/api/send-code', {
        method: 'POST',
        headers: {
            Origin: ORIGIN,
            'Content-Type': 'application/json',
            'CF-Connecting-IP': '198.51.100.35'
        },
        body: JSON.stringify({ email: 'custom-from@example.com' })
    }), envCustomFrom, {});
} finally {
    globalThis.fetch = originalFetch;
}

const sendCodeDuplicateEmailBody = await sendCodeDuplicateEmail.json();
const sendCodeDuplicateIpBody = await sendCodeDuplicateIp.json();
check('send-code 首次請求 200', sendCodeFirst.status === 200, sendCodeFirst.status);
check('send-code 同一 Email 60 秒內 429',
    sendCodeDuplicateEmail.status === 429 && sendCodeDuplicateEmailBody.error === 'TOO_MANY_REQUESTS',
    { status: sendCodeDuplicateEmail.status, body: sendCodeDuplicateEmailBody });
check('send-code 429 帶 Retry-After 60',
    sendCodeDuplicateEmail.headers.get('retry-after') === '60',
    sendCodeDuplicateEmail.headers.get('retry-after'));
check('send-code 同一 IP 60 秒內 429',
    sendCodeDuplicateIp.status === 429 && sendCodeDuplicateIpBody.error === 'TOO_MANY_REQUESTS',
    { status: sendCodeDuplicateIp.status, body: sendCodeDuplicateIpBody });
check('send-code 被限流時不重複寄信',
    rateLimitCallsAfterDuplicates === 1, rateLimitCallsAfterDuplicates);
check('send-code 寫入 Email 與 IP 防刷 key',
    (await KV.get('send-code:ratelimit-a@example.com')) === '1' &&
    (await KV.get('send-code:ip:198.51.100.31')) === '1');
check('send-code 可由 RESEND_FROM 環境變數覆寫寄件人',
    customFromResponse.status === 200 &&
    lastRateLimitResendBody &&
    lastRateLimitResendBody.from === 'support@pcmstimetable.com',
    lastRateLimitResendBody && lastRateLimitResendBody.from);

globalThis.fetch = async () => new Response('upstream unavailable', { status: 500 });
let sendCodeFailure;
try {
    sendCodeFailure = await call('/api/send-code', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '198.51.100.33' },
        body: { email: 'send-fail@example.com' }
    });
} finally {
    globalThis.fetch = originalFetch;
}
check('send-code 寄送失敗回 502', sendCodeFailure.status === 502, sendCodeFailure.status);
check('send-code 寄送失敗清除驗證碼與防刷 key',
    (await KV.get('code:send-fail@example.com')) === null &&
    (await KV.get('send-code:send-fail@example.com')) === null &&
    (await KV.get('send-code:ip:198.51.100.33')) === null);

const longFeedback = await call('/api/feedback', {
    method: 'POST',
    body: { email: 'feedback@example.com', type: 'bug', content: 'a'.repeat(501) }
});
check('feedback 拒絕超過 500 字', longFeedback.status === 400, longFeedback.status);

const badFeedbackType = await call('/api/feedback', {
    method: 'POST',
    body: { email: 'feedback@example.com', type: 'spam', content: '測試內容' }
});
check('feedback 拒絕無效類型', badFeedbackType.status === 400, badFeedbackType.status);

let feedbackRequest = null;
globalThis.fetch = async (url, options) => {
    if (String(url) !== 'https://api.resend.com/emails') {
        throw new Error('測試不應呼叫外部網址：' + url);
    }
    feedbackRequest = JSON.parse(options.body);
    return new Response(JSON.stringify({ id: 'feedback-email-test' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
    });
};

let feedbackResponse;
try {
    feedbackResponse = await call('/api/feedback', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '203.0.113.10' },
        body: {
            email: 'feedback@example.com',
            type: 'feature',
            content: '<script>alert(1)</script>\n第二行'
        }
    });
} finally {
    globalThis.fetch = originalFetch;
}

const feedbackBody = await feedbackResponse.json();
check('feedback 200', feedbackResponse.status === 200, feedbackResponse.status);
check('feedback 回傳成功訊息', /已收到您的回饋/.test(feedbackBody.message || ''), feedbackBody);
check('feedback 寄給多個 ADMIN_EMAILS', feedbackRequest &&
    Array.isArray(feedbackRequest.to) &&
    feedbackRequest.to.length >= 2 &&
    feedbackRequest.to.every(email => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)), feedbackRequest);
check('feedback 收件人由 ADMIN_EMAILS 環境變數解析',
    feedbackRequest &&
    Array.isArray(feedbackRequest.to) &&
    feedbackRequest.to.length === 2 &&
    feedbackRequest.to[0] === 'admin-one@example.com' &&
    feedbackRequest.to[1] === 'admin-two@example.com',
    feedbackRequest && feedbackRequest.to);
check('feedback from 維持不變',
    feedbackRequest && feedbackRequest.from === 'no-reply@pcmstimetable.com', feedbackRequest);
check('feedback reply_to 為使用者 Email',
    feedbackRequest && feedbackRequest.reply_to === 'feedback@example.com', feedbackRequest);
check('feedback 主旨包含類型',
    feedbackRequest && feedbackRequest.subject === '【我的課表】使用者回饋 - 功能建議', feedbackRequest);
check('feedback HTML 已 escape 使用者內容',
    feedbackRequest &&
    feedbackRequest.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') &&
    !feedbackRequest.html.includes('<script>alert(1)</script>') &&
    feedbackRequest.html.includes('<br>第二行'), feedbackRequest);
check('feedback HTML 使用深色主題',
    feedbackRequest && feedbackRequest.html.includes('background-color: #0f172a'), feedbackRequest);
check('feedback 郵件品牌署名為 PCMSTimetable',
    feedbackRequest &&
    feedbackRequest.html.includes('© PCMSTimetable 我的課表') &&
    !feedbackRequest.html.includes('© pcmstimetable'), feedbackRequest);
check('feedback Email 防刷 key 已寫入',
    (await KV.get('feedback:feedback@example.com')) === '1');
check('feedback IP 防刷 key 已寫入',
    (await KV.get('feedback:ip:203.0.113.10')) === '1');
check('feedback 成功提交會寫入 D1',
    state.feedback.some(item =>
        item.email === 'feedback@example.com' &&
        item.type === 'feature' &&
        item.content === '<script>alert(1)</script>\n第二行' &&
        item.status === 'open'));

const duplicateFeedback = await call('/api/feedback', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '203.0.113.11' },
    body: { email: 'feedback@example.com', type: 'bug', content: '再次提交' }
});
check('feedback 同一 Email 60 秒內 429', duplicateFeedback.status === 429, duplicateFeedback.status);
check('feedback 429 帶 Retry-After',
    duplicateFeedback.headers.get('retry-after') === '60',
    duplicateFeedback.headers.get('retry-after'));

const duplicateIpFeedback = await call('/api/feedback', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '203.0.113.10' },
    body: { email: 'other-feedback@example.com', type: 'other', content: '再次提交' }
});
check('feedback 同一 IP 60 秒內 429', duplicateIpFeedback.status === 429, duplicateIpFeedback.status);

let noAdminFetchCalled = false;
globalThis.fetch = async () => {
    noAdminFetchCalled = true;
    throw new Error('缺少 ADMIN_EMAILS 時不應呼叫 Resend');
};
let feedbackWithoutAdmin;
try {
    feedbackWithoutAdmin = await worker.fetch(new Request('https://api.test/api/feedback', {
        method: 'POST',
        headers: {
            Origin: ORIGIN,
            'Content-Type': 'application/json',
            'CF-Connecting-IP': '203.0.113.12'
        },
        body: JSON.stringify({ email: 'no-admin@example.com', type: 'other', content: '測試內容' })
    }), Object.assign({}, env, { ADMIN_EMAILS: '' }), {});
} finally {
    globalThis.fetch = originalFetch;
}
const feedbackWithoutAdminBody = await feedbackWithoutAdmin.json();
check('feedback 缺 ADMIN_EMAILS 回 500',
    feedbackWithoutAdmin.status === 500 && feedbackWithoutAdminBody.error === 'SERVER_MISCONFIGURED',
    { status: feedbackWithoutAdmin.status, body: feedbackWithoutAdminBody });
check('feedback 缺 ADMIN_EMAILS 不呼叫 Resend', noAdminFetchCalled === false);
check('feedback 缺 ADMIN_EMAILS 不消耗防刷 key',
    (await KV.get('feedback:no-admin@example.com')) === null &&
    (await KV.get('feedback:ip:203.0.113.12')) === null);

const registered = await call('/api/register', {
    method: 'POST',
    body: { username: 'Demo@Example.com', password: 'demo12345', code: demoCode, displayName: '示範' }
});
const regBody = await registered.json();
check('register 201', registered.status === 201, registered.status);
check('register 回傳 token', typeof regBody.token === 'string' && regBody.token.split('.').length === 3);
check('username 正規化為小寫', regBody.user && regBody.user.username === 'demo@example.com', regBody.user);
check('密碼沒有明文儲存', state.users[0] && !state.users[0].password_hash.includes('demo12345'));
check('hash 格式正確', /^pbkdf2\$SHA-256\$100000\$/.test(state.users[0].password_hash));
check('註冊後驗證碼已刪除', (await KV.get('code:demo@example.com')) === null);

await KV.put('code:demo@example.com', '246810', { expirationTtl: 300 });
const dupe = await call('/api/register', {
    method: 'POST',
    body: { username: 'demo@example.com', password: 'demo12345', code: '246810' }
});
check('重複註冊 409', dupe.status === 409, dupe.status);

const shortPw = await call('/api/register', { method: 'POST', body: { username: 'other@example.com', password: '123' } });
check('密碼太短 400', shortPw.status === 400, shortPw.status);

await KV.put('code:code-test@example.com', '135790', { expirationTtl: 300 });
const wrongCode = await call('/api/register', {
    method: 'POST',
    body: { username: 'code-test@example.com', password: 'demo12345', code: '000000' }
});
check('錯誤驗證碼 400', wrongCode.status === 400, wrongCode.status);

await KV.put('code:attempt-test@example.com', '654321', { expirationTtl: 300 });
const attemptStatuses = [];
let fifthAttemptBody = null;
let fifthAttemptRetryAfter = null;
for (let attempt = 1; attempt <= 5; attempt++) {
    const response = await call('/api/register', {
        method: 'POST',
        body: { username: 'attempt-test@example.com', password: 'demo12345', code: '000000' }
    });
    attemptStatuses.push(response.status);
    if (attempt === 5) {
        fifthAttemptBody = await response.json();
        fifthAttemptRetryAfter = response.headers.get('retry-after');
    }
}
check('驗證碼前 4 次錯誤回 400',
    attemptStatuses.slice(0, 4).every(status => status === 400), attemptStatuses);
check('驗證碼第 5 次錯誤回 429',
    attemptStatuses[4] === 429 && fifthAttemptBody && fifthAttemptBody.error === 'TOO_MANY_ATTEMPTS',
    { statuses: attemptStatuses, body: fifthAttemptBody });
check('驗證碼嘗試過多回傳 Retry-After 60', fifthAttemptRetryAfter === '60', fifthAttemptRetryAfter);
check('驗證碼嘗試過多後刪除驗證碼與計數',
    (await KV.get('code:attempt-test@example.com')) === null &&
    (await KV.get('code-attempt:attempt-test@example.com')) === null);
const afterAttempts = await call('/api/register', {
    method: 'POST',
    body: { username: 'attempt-test@example.com', password: 'demo12345', code: '654321' }
});
check('嘗試過多後原本正確的驗證碼亦失效',
    afterAttempts.status === 400 && (await afterAttempts.json()).error === 'CODE_EXPIRED',
    afterAttempts.status);

const noCode = await call('/api/register', {
    method: 'POST',
    body: { username: 'no-code@example.com', password: 'demo12345' }
});
check('未帶驗證碼 400', noCode.status === 400, noCode.status);

const badLogin = await call('/api/login', { method: 'POST', body: { identifier: 'demo@example.com', password: 'wrongpass' } });
check('錯誤密碼 401', badLogin.status === 401, badLogin.status);

const missingLogin = await call('/api/login', { method: 'POST', body: { identifier: 'nobody@example.com', password: 'whatever1' } });
check('不存在帳號 401', missingLogin.status === 401, missingLogin.status);

const loggedIn = await call('/api/login', { method: 'POST', body: { identifier: 'demo@example.com', password: 'demo12345' } });
const loginBody = await loggedIn.json();
check('login 200', loggedIn.status === 200, loggedIn.status);
check('登入成功後清除失敗次數計數', (await KV.get('login:ip:unknown')) === null);
const token = loginBody.token;

const nameLogin = await call('/api/login', {
    method: 'POST',
    body: { identifier: '示範', password: 'demo12345' }
});
check('可用 display_name 登入', nameLogin.status === 200, nameLogin.status);

const loginLimitIp = '198.51.100.90';
const failedLoginStatuses = [];
for (let attempt = 1; attempt <= 10; attempt++) {
    const failed = await call('/api/login', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': loginLimitIp },
        body: { identifier: 'demo@example.com', password: 'wrongpass' }
    });
    failedLoginStatuses.push(failed.status);
}
const blockedCorrectLogin = await call('/api/login', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': loginLimitIp },
    body: { identifier: 'demo@example.com', password: 'demo12345' }
});
const blockedCorrectLoginBody = await blockedCorrectLogin.json();
check('登入連續失敗 10 次皆回 401',
    failedLoginStatuses.every(status => status === 401), failedLoginStatuses);
check('登入第 11 次即使密碼正確亦回 429',
    blockedCorrectLogin.status === 429 &&
    blockedCorrectLoginBody.error === 'TOO_MANY_ATTEMPTS',
    { status: blockedCorrectLogin.status, body: blockedCorrectLoginBody });
check('登入 429 帶 Retry-After 300',
    blockedCorrectLogin.headers.get('retry-after') === '300',
    blockedCorrectLogin.headers.get('retry-after'));
check('登入失敗次數已寫入 KV',
    (await KV.get('login:ip:' + loginLimitIp)) === '10',
    await KV.get('login:ip:' + loginLimitIp));

const successClearIp = '198.51.100.91';
const preClearFailure = await call('/api/login', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': successClearIp },
    body: { identifier: 'demo@example.com', password: 'wrongpass' }
});
const preClearCount = await KV.get('login:ip:' + successClearIp);
const clearLogin = await call('/api/login', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': successClearIp },
    body: { identifier: 'demo@example.com', password: 'demo12345' }
});
check('登入成功會清除該 IP 的失敗計數',
    preClearFailure.status === 401 && preClearCount === '1' &&
    clearLogin.status === 200 && (await KV.get('login:ip:' + successClearIp)) === null,
    { preClearFailure: preClearFailure.status, preClearCount, clearStatus: clearLogin.status });

await KV.put('code:demo2@example.com', '334455', { expirationTtl: 300 });
const sameNameRegister = await call('/api/register', {
    method: 'POST',
    body: {
        username: 'demo2@example.com',
        password: 'demo12345',
        code: '334455',
        displayName: '示範'
    }
});
check('第二位同名帳號可註冊', sameNameRegister.status === 201, sameNameRegister.status);

const ambiguousLogin = await call('/api/login', {
    method: 'POST',
    body: { identifier: '示範', password: 'demo12345' }
});
check('重複 display_name 登入 409', ambiguousLogin.status === 409, ambiguousLogin.status);
check('重複 display_name 要求改用 Email',
    /改用 Email/.test((await ambiguousLogin.json()).message || ''));

const me = await call('/api/me', { token });
const meBody = await me.json();
check('GET /api/me 200', me.status === 200, me.status);
check('/api/me 回傳同一用戶', meBody.user && meBody.user.id === regBody.user.id);

const noAuth = await call('/api/timetable');
const noAuthBody = await noAuth.json();
check('未帶 token 且未指定班級 400',
    noAuth.status === 400 && noAuthBody.error === 'CLASS_REQUIRED', noAuthBody);

const badToken = await call('/api/timetable', { token: token.slice(0, -3) + 'aaa' });
check('簽名被改的 token 401', badToken.status === 401, badToken.status);

const missingGuestTemplate = await call('/api/timetable?class=' + encodeURIComponent('初二光'));
const missingGuestBody = await missingGuestTemplate.json();
check('訪客班級模板不存在時回傳 200 空陣列',
    missingGuestTemplate.status === 200 &&
    Array.isArray(missingGuestBody.entries) &&
    missingGuestBody.entries.length === 0,
    { status: missingGuestTemplate.status, body: missingGuestBody });

const saved = await call('/api/timetable', {
    method: 'POST',
    token,
    body: { entries: [
        { day_of_week: 1, period: 1, subject: '中文', teacher: '陳老師', room: 'A101', start: '08:05', end: '08:50' },
        { day_of_week: 1, period: 2, subject: '數學' }
    ] }
});
const savedBody = await saved.json();
check('儲存課表 200', saved.status === 200, saved.status);
check('課表 saved=2', savedBody.saved === 2, savedBody);

const fetched = await call('/api/timetable', { token });
const fetchedBody = await fetched.json();
check('讀回課表 2 筆', fetchedBody.entries.length === 2, fetchedBody);
check('時間正規化 HH:MM', fetchedBody.entries[0].start_time === '08:05' && fetchedBody.entries[0].end_time === '08:50', fetchedBody.entries[0]);
check('缺少時間為 null', fetchedBody.entries[1].start_time === null, fetchedBody.entries[1]);

const dupSlot = await call('/api/timetable', {
    method: 'POST',
    token,
    body: { entries: [
        { day_of_week: 2, period: 3, subject: '英文' },
        { day_of_week: 2, period: 3, subject: '地理' }
    ] }
});
check('同一格重複 400', dupSlot.status === 400, dupSlot.status);

const replaced = await call('/api/timetable', { method: 'POST', token, body: { entries: [] } });
const replacedBody = await replaced.json();
check('空課表可清空', replaced.status === 200 && replacedBody.saved === 0);
const afterClear = await call('/api/timetable', { token });
check('清空後 0 筆', (await afterClear.json()).entries.length === 0);

const quiz = await call('/api/quizzes', { method: 'POST', token, body: { subject: '數學', date: '2026-10-23', score: 88.5 } });
const quizBody = await quiz.json();
check('新增測驗 201', quiz.status === 201, quiz.status);
check('測驗回傳 id', quizBody.quiz && quizBody.quiz.id !== null, quizBody);

const badQuiz = await call('/api/quizzes', { method: 'POST', token, body: { subject: '數學', date: '2026-02-30', score: 10 } });
check('不存在的日期 400', badQuiz.status === 400, badQuiz.status);

const quizzes = await call('/api/quizzes', { token });
const quizzesBody = await quizzes.json();
check('讀回測驗 1 筆', quizzesBody.quizzes.length === 1, quizzesBody);
check('分數保留小數', quizzesBody.quizzes[0].score === 88.5, quizzesBody.quizzes[0]);

const brokenJson = await worker.fetch(new Request('https://api.test/api/login', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: '{not json'
}), env, {});
check('壞 JSON 400', brokenJson.status === 400, brokenJson.status);

const notFound = await call('/api/nope');
check('未知路由 404', notFound.status === 404, notFound.status);

const noSecret = await worker.fetch(new Request('https://api.test/api/register', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'other@example.com', password: 'demo12345' })
}), { DB, ALLOWED_ORIGINS: ORIGIN }, {});
check('缺 JWT_SECRET 500', noSecret.status === 500, noSecret.status);

// ---------- 全局事件與管理員權限 ----------
const publicEvents = await call('/api/events');
const publicBody = await publicEvents.json();
check('GET /api/events 免登入可讀', publicEvents.status === 200 && Array.isArray(publicBody.events), publicEvents.status);
check('初始沒有事件', publicBody.events.length === 0, publicBody);

const forbiddenCreate = await call('/api/admin/events', {
    method: 'POST',
    token,
    body: { type: 'holiday', title: '非法建立', date: '2026-10-01' }
});
check('普通用戶建立事件 403', forbiddenCreate.status === 403, forbiddenCreate.status);

const forbiddenDelete = await call('/api/admin/events/anything', { method: 'DELETE', token });
check('普通用戶刪除事件 403', forbiddenDelete.status === 403, forbiddenDelete.status);

const forbiddenFeedbackList = await call('/api/admin/feedback', { token });
check('普通用戶讀取回饋 403', forbiddenFeedbackList.status === 403, forbiddenFeedbackList.status);

const forbiddenFeedbackReply = await call('/api/admin/feedback/anything/reply', {
    method: 'POST',
    token,
    body: { status: 'fixed', message: '不應成功' }
});
check('普通用戶回覆回饋 403', forbiddenFeedbackReply.status === 403, forbiddenFeedbackReply.status);

const anonFeedbackList = await call('/api/admin/feedback');
check('未登入讀取回饋 401', anonFeedbackList.status === 401, anonFeedbackList.status);

// 由 D1 升權（role 不入 JWT，所以同一個 token 立即生效）
state.users.find(u => u.username === 'demo@example.com').role = 'admin';

// ---------- 管理員回饋管理與 @pcmstimetable.com 回覆 ----------
const adminFeedbackList = await call('/api/admin/feedback', { token });
const adminFeedbackListBody = await adminFeedbackList.json();
const storedFeedback = state.feedback.find(item => item.email === 'feedback@example.com');
check('管理員讀取回饋 200', adminFeedbackList.status === 200, adminFeedbackList.status);
check('管理員列表包含已提交的回饋',
    !!storedFeedback &&
    adminFeedbackListBody.feedback.some(item =>
        item.id === storedFeedback.id &&
        item.email === 'feedback@example.com' &&
        item.type === 'feature' &&
        item.status === 'open'),
    adminFeedbackListBody);

const storedFeedbackId = storedFeedback ? storedFeedback.id : 'missing-feedback';
const invalidReplyStatus = await call('/api/admin/feedback/' + storedFeedbackId + '/reply', {
    method: 'POST',
    token,
    body: { status: 'done', message: '已修復' }
});
check('回覆拒絕無效狀態 400', invalidReplyStatus.status === 400, invalidReplyStatus.status);

const blankReply = await call('/api/admin/feedback/' + storedFeedbackId + '/reply', {
    method: 'POST',
    token,
    body: { status: 'fixed', message: '   ' }
});
check('回覆拒絕空白內容 400', blankReply.status === 400, blankReply.status);

const longReply = await call('/api/admin/feedback/' + storedFeedbackId + '/reply', {
    method: 'POST',
    token,
    body: { status: 'fixed', message: '字'.repeat(2001) }
});
check('回覆拒絕超過 2000 字 400', longReply.status === 400, longReply.status);

const missingFeedbackReply = await call('/api/admin/feedback/does-not-exist/reply', {
    method: 'POST',
    token,
    body: { status: 'fixed', message: '測試' }
});
check('回覆不存在的回饋 404', missingFeedbackReply.status === 404, missingFeedbackReply.status);

let adminReplyEmail = null;
globalThis.fetch = async (url, options) => {
    if (String(url) !== 'https://api.resend.com/emails') {
        throw new Error('測試不應呼叫外部網址：' + url);
    }
    adminReplyEmail = JSON.parse(options.body);
    return new Response(JSON.stringify({ id: 'admin-reply-email-test' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
    });
};

const adminReplyMessage = '已定位問題 <script>alert(2)</script>\n正在修復中。';
let adminReply;
try {
    adminReply = await call('/api/admin/feedback/' + storedFeedbackId + '/reply', {
        method: 'POST',
        token,
        body: { status: 'in_progress', message: adminReplyMessage }
    });
} finally {
    globalThis.fetch = originalFetch;
}
const adminReplyBody = await adminReply.json();
const adminUser = state.users.find(u => u.username === 'demo@example.com');
check('管理員回覆 200', adminReply.status === 200 && adminReplyBody.ok === true,
    { status: adminReply.status, body: adminReplyBody });
check('回覆寄件者使用 @pcmstimetable.com 後綴',
    adminReplyEmail && /@pcmstimetable\.com$/.test(adminReplyEmail.from || ''),
    adminReplyEmail && adminReplyEmail.from);
check('回覆寄給原回饋使用者',
    adminReplyEmail && adminReplyEmail.to === 'feedback@example.com',
    adminReplyEmail && adminReplyEmail.to);
check('回覆 reply_to 指向管理員信箱',
    adminReplyEmail && adminReplyEmail.reply_to === 'admin-one@example.com',
    adminReplyEmail && adminReplyEmail.reply_to);
check('回覆主旨包含狀態與類型',
    adminReplyEmail && adminReplyEmail.subject === '【我的課表】回饋回覆（修復中）- 功能建議',
    adminReplyEmail && adminReplyEmail.subject);
check('回覆 HTML 已 escape 管理員內容',
    adminReplyEmail &&
    adminReplyEmail.html.includes('&lt;script&gt;alert(2)&lt;/script&gt;') &&
    !adminReplyEmail.html.includes('<script>alert(2)</script>') &&
    adminReplyEmail.html.includes('<br>正在修復中。'),
    adminReplyEmail);
check('回覆 HTML 包含原回饋與狀態',
    adminReplyEmail &&
    adminReplyEmail.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') &&
    adminReplyEmail.html.includes('修復中') &&
    adminReplyEmail.html.includes('功能建議'),
    adminReplyEmail);
check('回覆郵件署名為官方寄件者',
    adminReplyEmail && adminReplyEmail.html.includes('no-reply@pcmstimetable.com'),
    adminReplyEmail);
check('回覆後 D1 更新狀態、內容與回覆者',
    storedFeedback &&
    storedFeedback.status === 'in_progress' &&
    storedFeedback.reply_content === adminReplyMessage &&
    storedFeedback.replied_by === adminUser.id &&
    !!storedFeedback.replied_at,
    storedFeedback);
check('回覆 API 回傳更新後的回饋',
    adminReplyBody.feedback &&
    adminReplyBody.feedback.status === 'in_progress' &&
    adminReplyBody.feedback.reply_content === adminReplyMessage,
    adminReplyBody.feedback);

let fallbackEmail = null;
globalThis.fetch = async (url, options) => {
    if (String(url) !== 'https://api.resend.com/emails') {
        throw new Error('測試不應呼叫外部網址：' + url);
    }
    fallbackEmail = JSON.parse(options.body);
    return new Response(JSON.stringify({ id: 'fallback-email-test' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
    });
};
let fallbackReply;
try {
    fallbackReply = await worker.fetch(new Request('https://api.test/api/admin/feedback/' + storedFeedbackId + '/reply', {
        method: 'POST',
        headers: {
            Origin: ORIGIN,
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token
        },
        body: JSON.stringify({ status: 'fixed', message: '已修正。' })
    }), Object.assign({}, env, { RESEND_FROM: 'spoof@evil.example' }), {});
} finally {
    globalThis.fetch = originalFetch;
}
check('非 @pcmstimetable.com 的 RESEND_FROM 會回退官方寄件者',
    fallbackReply.status === 200 &&
    fallbackEmail &&
    fallbackEmail.from === 'no-reply@pcmstimetable.com',
    { status: fallbackReply.status, from: fallbackEmail && fallbackEmail.from });

const created = await call('/api/admin/events', {
    method: 'POST',
    token,
    body: { type: 'holiday', title: '國慶假期', date: '2026-10-01', end_date: '2026-10-03', target_class: '' }
});
const createdBody = await created.json();
check('管理員建立事件 201', created.status === 201, created.status);
check('事件回傳 id', !!(createdBody.event && createdBody.event.id));
check('end_date 已儲存', createdBody.event && createdBody.event.end_date === '2026-10-03', createdBody.event);
check('全校事件 target_class 為 null', createdBody.event && createdBody.event.target_class === null, createdBody.event);

const classEvent = await call('/api/admin/events', {
    method: 'POST',
    token,
    body: { type: 'exam', title: '中文測驗', date: '2026-10-23', target_class: 'D1A' }
});
const classBody = await classEvent.json();
check('班級事件建立 201', classEvent.status === 201, classEvent.status);
check('班級事件 target_class', classBody.event && classBody.event.target_class === 'D1A', classBody.event);

const allEvents = await call('/api/events');
check('GET /api/events 回傳 2 筆', (await allEvents.json()).events.length === 2);

const holidaysOnly = await call('/api/holidays');
const holidaysOnlyBody = await holidaysOnly.json();
check('GET /api/holidays 只回傳假期', holidaysOnlyBody.holidays.length === 1 &&
    holidaysOnlyBody.holidays[0].type === 'holiday', holidaysOnlyBody.holidays);

const classFiltered = await call('/api/events?class=D1A');
const classFilteredBody = await classFiltered.json();
check('?class=D1A 回傳全校 + D1A', classFilteredBody.events.length === 2, classFilteredBody.events.length);

const otherFiltered = await call('/api/events?class=D1B');
const otherFilteredBody = await otherFiltered.json();
check('?class=D1B 只回傳全校事件', otherFilteredBody.events.length === 1, otherFilteredBody.events.length);

const badEvent = await call('/api/admin/events', {
    method: 'POST',
    token,
    body: { type: 'holiday', title: '日期顛倒', date: '2026-10-10', end_date: '2026-10-01' }
});
check('結束日期早於開始 400', badEvent.status === 400, badEvent.status);

const noTitle = await call('/api/admin/events', {
    method: 'POST',
    token,
    body: { type: 'exam', title: '   ', date: '2026-10-10' }
});
check('沒有標題 400', noTitle.status === 400, noTitle.status);

const badType = await call('/api/admin/events', {
    method: 'POST',
    token,
    body: { type: 'party', title: '派對', date: '2026-10-10' }
});
check('不合法類型 400', badType.status === 400, badType.status);

const updated = await call('/api/admin/events/' + createdBody.event.id, {
    method: 'PUT',
    token,
    body: { title: '國慶假期（更新）', target_class: 'D1A' }
});
const updatedBody = await updated.json();
check('修改事件 200', updated.status === 200, updated.status);
check('修改後標題更新', updatedBody.event && updatedBody.event.title === '國慶假期（更新）', updatedBody.event);
check('修改後保留原日期', updatedBody.event && updatedBody.event.date === '2026-10-01', updatedBody.event);
check('修改後班級更新', updatedBody.event && updatedBody.event.target_class === 'D1A', updatedBody.event);

const updateMissing = await call('/api/admin/events/does-not-exist', {
    method: 'PUT',
    token,
    body: { title: '不存在' }
});
check('修改不存在的事件 404', updateMissing.status === 404, updateMissing.status);

const removed = await call('/api/admin/events/' + createdBody.event.id, { method: 'DELETE', token });
check('刪除事件 200', removed.status === 200, removed.status);
check('刪除後只剩 1 筆', (await (await call('/api/events')).json()).events.length === 1);
check('刪除唯一假期後 /api/holidays 為空',
    (await (await call('/api/holidays')).json()).holidays.length === 0);

const removedAgain = await call('/api/admin/events/' + createdBody.event.id, { method: 'DELETE', token });
check('重複刪除 404', removedAgain.status === 404, removedAgain.status);

// ---------- 班別（class_name） ----------
check('註冊回應包含 class_name（預設 null）', regBody.user && regBody.user.class_name === null, regBody.user);
check('登入回應包含 class_name', loginBody.user && loginBody.user.class_name === null, loginBody.user);

const classNoAuth = await call('/api/user/class', { method: 'PUT', body: { class_name: 'D1A' } });
check('未登入更新班別 401', classNoAuth.status === 401, classNoAuth.status);

const classBadChar = await call('/api/user/class', { method: 'PUT', token, body: { class_name: '<script>' } });
check('班別含非法字元 400', classBadChar.status === 400, classBadChar.status);

const classTooLong = await call('/api/user/class', { method: 'PUT', token, body: { class_name: 'X'.repeat(40) } });
check('班別過長 400', classTooLong.status === 400, classTooLong.status);

const classChinese = await call('/api/user/class', { method: 'PUT', token, body: { class_name: '初二信' } });
check('中文班別可儲存', classChinese.status === 200, await classChinese.json());

const classSaved = await call('/api/user/class', { method: 'PUT', token, body: { class_name: 'D1A' } });
const classSavedBody = await classSaved.json();
check('更新班別 200', classSaved.status === 200, classSaved.status);
check('班別已儲存', classSavedBody.class_name === 'D1A', classSavedBody);
check('/api/me 反映班別',
    (await (await call('/api/me', { token })).json()).user.class_name === 'D1A');

const missingClassTemplate = await call('/api/timetable', { token });
const missingClassBody = await missingClassTemplate.json();
check('登入用戶班級模板不存在時回傳 200 空陣列',
    missingClassTemplate.status === 200 &&
    Array.isArray(missingClassBody.entries) &&
    missingClassBody.entries.length === 0,
    { status: missingClassTemplate.status, body: missingClassBody });

await call('/api/admin/events', {
    method: 'POST', token,
    body: { type: 'event', title: '全校活動', date: '2026-11-01' }
});
await call('/api/admin/events', {
    method: 'POST', token,
    body: { type: 'exam', title: 'D1A 測驗', date: '2026-11-02', target_class: 'D1A' }
});
await call('/api/admin/events', {
    method: 'POST', token,
    body: { type: 'exam', title: 'D1B 測驗', date: '2026-11-03', target_class: 'D1B' }
});

const autoFiltered = await (await call('/api/events', { token })).json();
const autoTitles = autoFiltered.events.map(e => e.title);
check('登入用戶自動按 class_name 過濾（全校 + D1A）',
    autoTitles.indexOf('全校活動') !== -1 &&
    autoTitles.indexOf('D1A 測驗') !== -1 &&
    autoTitles.indexOf('D1B 測驗') === -1, autoTitles);

const overrideFiltered = await (await call('/api/events?class=D1B', { token })).json();
const overrideTitles = overrideFiltered.events.map(e => e.title);
check('?class= 優先於用戶班別',
    overrideTitles.indexOf('全校活動') !== -1 &&
    overrideTitles.indexOf('D1B 測驗') !== -1 &&
    overrideTitles.indexOf('D1A 測驗') === -1, overrideTitles);

const anonEvents = await (await call('/api/events')).json();
check('未登入仍可讀全部事件', anonEvents.events.length >= 4, anonEvents.events.length);

// 舊資料／直接用 SQL 匯入的事件，target_class 可能是空字串而唔係 NULL：
// 兩者都代表「全校」，任何班別查詢都應該見到。
state.global_events.push({
    id: 'legacy-school', type: 'event', title: '舊資料全校活動', date: '2026-11-04',
    end_date: null, target_class: '', created_by: 'legacy', created_at: ''
});
const legacyFiltered = await (await call('/api/events?class=D1B')).json();
check('target_class 為空字串的舊資料對所有班別可見',
    legacyFiltered.events.some(e => e.id === 'legacy-school'),
    legacyFiltered.events.map(e => e.title));
state.global_events.pop();

const classCleared = await (await call('/api/user/class', { method: 'PUT', token, body: { class_name: '' } })).json();
check('傳空字串可清除班別', classCleared.class_name === null, classCleared);

// ---------- 班級課表模板（管理員調整 → 學生自動同步） ----------
await KV.put('code:student-class@example.com', '112233', { expirationTtl: 300 });
const studentReg = await call('/api/register', {
    method: 'POST',
    body: {
        username: 'student-class@example.com',
        password: 'demo12345',
        code: '112233',
        displayName: '班級測試生'
    }
});
const studentToken = (await studentReg.json()).token;

const studentAdminGet = await call('/api/admin/timetable?class=D1A', { token: studentToken });
check('普通學生讀班級課表 403', studentAdminGet.status === 403, studentAdminGet.status);

const studentAdminPost = await call('/api/admin/timetable', {
    method: 'POST',
    token: studentToken,
    body: { class_name: 'D1A', entries: [] }
});
check('普通學生寫班級課表 403', studentAdminPost.status === 403, studentAdminPost.status);

const noClassParam = await call('/api/admin/timetable', { token });
check('管理員未帶 ?class= 400', noClassParam.status === 400, noClassParam.status);

const emptyTemplate = await call('/api/admin/timetable?class=D1A', { token });
const emptyTemplateBody = await emptyTemplate.json();
check('新班級模板一開始是空的',
    emptyTemplate.status === 200 && emptyTemplateBody.entries.length === 0, emptyTemplateBody);

const saveTemplate = await call('/api/admin/timetable', {
    method: 'POST',
    token,
    body: {
        class_name: 'D1A',
        entries: [
            { day_of_week: 1, period: 1, subject: '英文', teacher: '黃老師', room: 'A101', start_time: '08:05', end_time: '08:50', note: '小測第 3 課' },
            { day_of_week: 2, period: 3, subject: '地理', teacher: '吳老師', room: '', start_time: '09:50', end_time: '10:30' }
        ]
    }
});
const saveTemplateBody = await saveTemplate.json();
check('管理員儲存班級課表 200', saveTemplate.status === 200, saveTemplate.status);
check('回報儲存 2 節', saveTemplateBody.saved === 2, saveTemplateBody);

const guestNoClass = await call('/api/timetable');
const guestNoClassBody = await guestNoClass.json();
check('訪客未指定班級 400',
    guestNoClass.status === 400 && guestNoClassBody.error === 'CLASS_REQUIRED', guestNoClassBody);

const guestClass = await call('/api/timetable?class=D1A');
const guestClassBody = await guestClass.json();
check('訪客可讀指定班級模板',
    guestClass.status === 200 &&
    guestClassBody.source === 'class' &&
    guestClassBody.entries.length === 2, guestClassBody);
check('訪客模板包含時間欄位',
    guestClassBody.entries[0].start_time === '08:05' &&
    guestClassBody.entries[0].end_time === '08:50', guestClassBody.entries[0]);
check('班級課表備註（note）可以儲存並讀回',
    guestClassBody.entries[0].note === '小測第 3 課', guestClassBody.entries[0]);
check('冇填備註 → note 為 null（前端顯示「無」）',
    guestClassBody.entries[1].note === null, guestClassBody.entries[1]);

const guestMissing = await call('/api/timetable?class=D9Z');
const guestMissingBody = await guestMissing.json();
check('訪客讀不存在班級模板回傳 200 空陣列',
    guestMissing.status === 200 &&
    guestMissingBody.source === 'class' &&
    guestMissingBody.entries.length === 0,
    { status: guestMissing.status, body: guestMissingBody });

const dupTemplate = await call('/api/admin/timetable', {
    method: 'POST',
    token,
    body: {
        class_name: 'D1A',
        entries: [
            { day_of_week: 1, period: 1, subject: '中文' },
            { day_of_week: 1, period: 1, subject: '數學' }
        ]
    }
});
check('同一格重複 400', dupTemplate.status === 400, dupTemplate.status);

const badTemplate = await call('/api/admin/timetable', {
    method: 'POST',
    token,
    body: { class_name: 'D1A', entries: [{ day_of_week: 9, period: 1, subject: '中文' }] }
});
check('不合法星期 400', badTemplate.status === 400, badTemplate.status);

// 學生設定班別後，應該讀到班級模板（而唔係自己的課表）
await call('/api/user/class', { method: 'PUT', token: studentToken, body: { class_name: 'D1A' } });
const studentTemplate = await (await call('/api/timetable', { token: studentToken })).json();
check('學生讀到班級模板',
    studentTemplate.source === 'class' && studentTemplate.entries.length === 2, studentTemplate);
check('班級模板內容正確',
    studentTemplate.entries[0].subject === '英文' &&
    studentTemplate.entries[0].teacher === '黃老師' &&
    studentTemplate.entries[0].start_time === '08:05', studentTemplate.entries[0]);

// 冇模板的班級 → 不可退回學生自己的舊 timetables
await call('/api/timetable', {
    method: 'POST',
    token: studentToken,
    body: { entries: [{ day_of_week: 5, period: 2, subject: '個人自習', teacher: '自己' }] }
});
await call('/api/user/class', { method: 'PUT', token: studentToken, body: { class_name: 'D9Z' } });
const missingTemplate = await call('/api/timetable', { token: studentToken });
const missingTemplateBody = await missingTemplate.json();
check('有班別但冇模板時回傳空陣列且不回退個人課表',
    missingTemplate.status === 200 &&
    missingTemplateBody.source === 'class' &&
    missingTemplateBody.entries.length === 0, missingTemplateBody);

// 全量替換：舊資料要被清走
await call('/api/user/class', { method: 'PUT', token: studentToken, body: { class_name: 'D1A' } });
const replacedTemplate = await call('/api/admin/timetable', {
    method: 'POST',
    token,
    body: {
        class_name: 'D1A',
        entries: [{ day_of_week: 3, period: 4, subject: '化學', teacher: '李老師' }]
    }
});
check('全量替換成功', replacedTemplate.status === 200);
const afterReplace = await (await call('/api/timetable', { token: studentToken })).json();
check('學生即時讀到替換後的課表',
    afterReplace.source === 'class' &&
    afterReplace.entries.length === 1 &&
    afterReplace.entries[0].subject === '化學', afterReplace);

// ---------- 天氣警告代理（GET /api/weather-warning） ----------
// rss.smg.gov.mo 不發 CORS 標頭，瀏覽器直連必被擋，所以由 Worker 代抓。
// 這裡把上游 fetch 換成假的，驗證：成功轉發 XML、上游失敗回 502、不洩漏上游網址。
const realFetch = globalThis.fetch;
let smgHits = 0;
globalThis.fetch = async (url) => {
    smgHits++;
    return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>' +
        '<item><title>八號東南風球</title></item></channel></rss>',
        { status: 200, headers: { 'Content-Type': 'application/xml' } }
    );
};

const warningOk = await call('/api/weather-warning');
const warningXml = await warningOk.text();
check('weather-warning 200', warningOk.status === 200);
check('weather-warning 回傳 XML 原文', warningXml.indexOf('八號東南風球') !== -1, warningXml);
check('weather-warning 帶 CORS',
    warningOk.headers.get('access-control-allow-origin') === ORIGIN);
check('weather-warning 有 Content-Type',
    String(warningOk.headers.get('content-type') || '').indexOf('xml') !== -1);
check('weather-warning 只抓一次上游（第 2 次走快取或再抓一次皆可）', smgHits >= 1);

globalThis.fetch = async () => { throw new Error('上游掛了'); };
const warningDown = await call('/api/weather-warning');
check('weather-warning 上游失敗回 502', warningDown.status === 502);
check('weather-warning 失敗時仍帶 CORS',
    warningDown.headers.get('access-control-allow-origin') === ORIGIN);
globalThis.fetch = realFetch;

console.log(failures === 0 ? '\nALL PASS' : '\n' + failures + ' FAILED');
process.exit(failures === 0 ? 0 : 1);
