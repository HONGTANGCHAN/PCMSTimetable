// ============================================================
// API 客戶端 —— 對接 Cloudflare Workers + D1 後端
//
// 職責：
//   · 統一發出 fetch 請求（自動帶 Authorization: Bearer <JWT>）
//   · 統一解析錯誤格式 { error, message }
//   · 401 → 自動清除登入狀態，並通知所有訂閱者（畫面即時變回未登入）
//   · 登入狀態（token 與用戶資料）只存 localStorage，前端永不接觸 D1 憑證
//
// 依賴：window.APP_CONFIG.apiBaseUrl（見 scripts/config/app-config.js）
// ============================================================

const API_TOKEN_KEY = 'ptt_auth_token_v1';
const API_USER_KEY = 'ptt_auth_user_v1';
const API_TIMEOUT_FALLBACK_MS = 9000;

// 訂閱者（auth 介面、課表載入流程）會收到 { type, user }
let apiAuthListeners = [];

class ApiError extends Error {
    constructor(message, status, code) {
        super(message);
        this.name = 'ApiError';
        this.status = status || 0;
        this.code = code || 'API_ERROR';
    }
}

/* ---------- 基本設定 ---------- */

function apiConfig() {
    return (typeof window !== 'undefined' && window.APP_CONFIG) ? window.APP_CONFIG : {};
}

function apiBaseUrl() {
    return String(apiConfig().apiBaseUrl || '').replace(/\/+$/, '');
}

function apiUrl(path) {
    const base = apiBaseUrl();
    const suffix = String(path || '').charAt(0) === '/' ? String(path || '') : '/' + String(path || '');
    return base + suffix;
}

function apiTimeoutMs() {
    const value = Number(apiConfig().apiTimeoutMs);
    return (Number.isFinite(value) && value > 0) ? value : API_TIMEOUT_FALLBACK_MS;
}

function apiIsOfflineError(error) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    return !!error && (error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT');
}

/* ---------- localStorage 存取（私密模式／配額爆滿時靜靜失敗） ---------- */

function apiStorageGet(key) {
    try {
        return localStorage.getItem(key) || '';
    } catch (e) {
        return '';
    }
}

function apiStorageSet(key, value) {
    try {
        localStorage.setItem(key, String(value));
        return true;
    } catch (e) {
        return false;
    }
}

function apiStorageRemove(key) {
    try {
        localStorage.removeItem(key);
    } catch (e) { /* ignore */ }
}

function apiStorageGetJson(key) {
    const raw = apiStorageGet(key);
    if (!raw) return null;
    try {
        const value = JSON.parse(raw);
        return (value && typeof value === 'object') ? value : null;
    } catch (e) {
        return null;
    }
}

/* ---------- 登入狀態 ---------- */

function apiGetToken() {
    return apiStorageGet(API_TOKEN_KEY);
}

function apiCurrentUser() {
    const user = apiStorageGetJson(API_USER_KEY);
    return (user && user.id) ? user : null;
}

function apiCurrentUserId() {
    const user = apiCurrentUser();
    return user ? String(user.id) : '';
}

function apiIsLoggedIn() {
    return !!apiGetToken();
}

/** 登入 / 註冊成功後寫入 token 與用戶資料，並通知訂閱者 */
function apiSetSession(token, user) {
    apiStorageSet(API_TOKEN_KEY, token || '');
    if (user) apiStorageSet(API_USER_KEY, JSON.stringify(user));
    apiNotifyAuth({ type: 'login', user: apiCurrentUser() });
}

/** 只更新已快取的用戶資料（背景 /api/me 用），不觸發重新載入課表 */
function apiUpdateUser(user) {
    if (user && user.id) apiStorageSet(API_USER_KEY, JSON.stringify(user));
}

/**
 * 清除登入狀態。
 *   reason: 'logout'（用戶主動）| 'expired'（token 失效，由 401 觸發）
 */
function apiClearSession(reason) {
    apiStorageRemove(API_TOKEN_KEY);
    apiStorageRemove(API_USER_KEY);
    apiNotifyAuth({ type: reason || 'logout', user: null });
}

function apiOnAuthChange(handler) {
    if (typeof handler !== 'function') return function () {};
    apiAuthListeners.push(handler);
    return function () {
        const index = apiAuthListeners.indexOf(handler);
        if (index >= 0) apiAuthListeners.splice(index, 1);
    };
}

function apiNotifyAuth(detail) {
    apiAuthListeners.slice().forEach(handler => {
        try {
            handler(detail);
        } catch (e) {
            console.error('[API] 登入狀態監聽器出錯：', e);
        }
    });
}

/* ---------- 請求本體 ---------- */

/**
 * 發出 API 請求。
 *   path    例：'/api/timetable'
 *   options { method, body, auth:false 可略過 Authorization, timeoutMs }
 * 成功回傳已解析的 JSON（無內容時為 null）；失敗一律拋 ApiError。
 */
async function apiRequest(path, options) {
    const opts = options || {};
    const method = String(opts.method || 'GET').toUpperCase();
    const withAuth = opts.auth !== false;

    const headers = { 'Accept': 'application/json' };
    const hasBody = opts.body !== undefined && opts.body !== null;
    if (hasBody) headers['Content-Type'] = 'application/json';

    const token = apiGetToken();
    if (withAuth && token) headers['Authorization'] = 'Bearer ' + token;

    const controller = (typeof AbortController === 'function') ? new AbortController() : null;
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : apiTimeoutMs();
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    let response;
    try {
        response = await fetch(apiUrl(path), {
            method: method,
            headers: headers,
            body: hasBody ? JSON.stringify(opts.body) : undefined,
            cache: 'no-store',
            credentials: 'omit',
            mode: 'cors',
            signal: controller ? controller.signal : undefined
        });
    } catch (error) {
        const aborted = error && error.name === 'AbortError';
        throw new ApiError(
            aborted ? '連線逾時，請檢查網絡後再試。' : '無法連線到伺服器，請檢查網絡或稍後再試。',
            0,
            aborted ? 'TIMEOUT' : 'NETWORK_ERROR'
        );
    } finally {
        if (timer) clearTimeout(timer);
    }

    let payload = null;
    try {
        const text = await response.text();
        payload = text ? JSON.parse(text) : null;
    } catch (e) {
        payload = null;
    }

    if (!response.ok) {
        const code = (payload && typeof payload.error === 'string') ? payload.error : 'HTTP_' + response.status;
        const message = (payload && typeof payload.message === 'string' && payload.message)
            ? payload.message
            : ('請求失敗（HTTP ' + response.status + '）。');

        // token 失效 → 立即登出，讓 UI 回到未登入狀態
        if (response.status === 401 && withAuth) apiClearSession('expired');
        throw new ApiError(message, response.status, code);
    }

    return payload;
}
