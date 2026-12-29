// ============================================================
// 帳號系統（真實後端版本）
//
// 檔案名稱沿用 auth-mock.js，係為咗唔改 index.html 的 script 標籤與
// service-worker 的 PRECACHE 清單；內部已完全改為呼叫 Cloudflare Workers API，
// 唔再有任何本機模擬帳號。
//
//   · 發送驗證碼 → POST /api/send-code
//   · 註冊     → POST /api/register（需帶 Email 驗證碼）
//   · 登入     → POST /api/login
//   · 還原登入 → GET  /api/me
//   · 登出     → 清除本機 token（JWT 無狀態，毋須通知伺服器）
//
// 密碼只會經 HTTPS/CORS 送到 Worker，由 PBKDF2 雜湊後才入 D1；
// 前端永不儲存密碼，亦永不接觸任何資料庫憑證。
// 所有函式名（authMock* / initAuth）保持不變，index.html 的 inline onclick 無需修改。
// ============================================================

// 舊版本（純本機模擬）用過的 key，啟動時清走，避免殘留過期帳號資料
const AUTH_MOCK_LEGACY_ACCOUNTS_KEY = 'mock_auth_accounts_v1';
const AUTH_MOCK_LEGACY_SESSION_KEY = 'mock_auth_session_v1';

const AUTH_PASSWORD_MIN = 8;
const AUTH_CODE_PATTERN = /^\d{6}$/;
const AUTH_CODE_RESEND_SECONDS = 60;

let authMockMode = 'login';
let authMockBusy = false;
let authMockSendingCode = false;
let authMockCodeTimer = null;
let authMockCodeSeconds = 0;

function authMockEscape(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/* ================= 本機登入狀態（由 api.js 讀寫） ================= */

/**
 * 目前登入帳號（畫面用）。
 * 回傳 { id, name, email, createdAt, token } 或 null。
 */
function authMockCurrentAccount() {
    const user = (typeof apiCurrentUser === 'function') ? apiCurrentUser() : null;
    const token = (typeof apiGetToken === 'function') ? apiGetToken() : '';
    if (!user || !token) return null;
    return {
        id: user.id,
        name: user.displayName || user.username || '用戶',
        email: user.username || '',
        createdAt: user.createdAt || '',
        role: user.role || 'user',
        className: user.class_name || '',
        token: token
    };
}

function authMockClearLegacyStorage() {
    try {
        localStorage.removeItem(AUTH_MOCK_LEGACY_ACCOUNTS_KEY);
        localStorage.removeItem(AUTH_MOCK_LEGACY_SESSION_KEY);
    } catch (e) { /* 私密模式：無嘢可清 */ }
}

/* ================= 畫面 ================= */

function authMockToast(message) {
    if (typeof profileToast === 'function') profileToast(message);
}

function authMockAlert(message, type) {
    const box = document.getElementById('auth-mock-alert');
    if (!box) return;
    box.textContent = message || '';
    box.className = 'auth-mock-alert' + (message ? ' is-on is-' + (type || 'error') : '');
}

function authMockRenderHeader() {
    const button = document.getElementById('header-auth');
    if (!button) return;
    const account = authMockCurrentAccount();
    button.innerHTML =
        '<span class="header-user__icon" data-icon="user" ' +
        'data-icon-size="18" aria-hidden="true"></span>' +
        '<span class="header-user__name">' + authMockEscape(account ? account.name : '登入') + '</span>';
    button.classList.toggle('is-logged-in', !!account);
    button.setAttribute('aria-label', account ? '開啟帳號：' + account.name : '登入或註冊');
    button.title = account ? account.name : '登入 / 註冊';
    if (typeof hydrateIcons === 'function') hydrateIcons(button);
}

function authMockRenderAccount() {
    const account = authMockCurrentAccount();
    if (!account) return false;
    const name = document.getElementById('auth-account-name');
    const email = document.getElementById('auth-account-email');
    const avatar = document.getElementById('auth-account-avatar');
    const created = document.getElementById('auth-account-created');

    if (name) name.textContent = account.name;
    if (email) email.textContent = account.email;
    if (avatar) avatar.textContent = String(account.name || '?').trim().charAt(0).toUpperCase() || '?';
    if (created) {
        const date = new Date(account.createdAt || Date.now());
        created.textContent = isNaN(date.getTime()) ? '—' :
            date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' +
            String(date.getDate()).padStart(2, '0');
    }
    return true;
}

function authMockShowView(view) {
    const isAccount = view === 'account' && authMockCurrentAccount();
    const target = isAccount ? 'account' : 'form';
    document.querySelectorAll('.auth-mock-view').forEach(node => {
        const on = node.id === 'auth-mock-view-' + target;
        node.classList.toggle('is-on', on);
    });
    const title = document.getElementById('auth-mock-title');
    if (title) title.textContent = isAccount ? '我的帳號' : '登入 / 註冊';
    if (isAccount) authMockRenderAccount();
}

function authMockSetFieldVisible(node, visible) {
    if (!node) return;
    node.hidden = !visible;
    node.style.display = visible ? '' : 'none';
}

function authMockSetMode(mode) {
    authMockMode = mode === 'register' ? 'register' : 'login';
    const isRegister = authMockMode === 'register';
    const loginTab = document.getElementById('auth-mode-login');
    const registerTab = document.getElementById('auth-mode-register');
    if (loginTab) {
        loginTab.classList.toggle('is-on', !isRegister);
        loginTab.setAttribute('aria-selected', !isRegister ? 'true' : 'false');
    }
    if (registerTab) {
        registerTab.classList.toggle('is-on', isRegister);
        registerTab.setAttribute('aria-selected', isRegister ? 'true' : 'false');
    }

    const nameField = document.getElementById('auth-register-name-field');
    const codeField = document.getElementById('auth-register-code-field');
    const confirmField = document.getElementById('auth-register-confirm-field');
    authMockSetFieldVisible(nameField, isRegister);
    authMockSetFieldVisible(codeField, isRegister);
    authMockSetFieldVisible(confirmField, isRegister);

    const heroTitle = document.getElementById('auth-mock-hero-title');
    const heroDesc = document.getElementById('auth-mock-hero-desc');
    const submit = document.getElementById('auth-mock-submit');
    const password = document.getElementById('auth-mock-password');
    const identifier = document.getElementById('auth-mock-email');
    const identifierLabel = document.getElementById('auth-mock-email-label');
    if (heroTitle) heroTitle.textContent = isRegister ? '建立帳號' : '歡迎回來';
    if (heroDesc) {
        heroDesc.textContent = isRegister
            ? '註冊後課表會儲存在雲端資料庫，換裝置登入都睇得返。'
            : '使用你的帳號登入，讀取儲存在雲端的課表。';
    }
    if (submit && !authMockBusy) submit.textContent = isRegister ? '註冊' : '登入';
    if (password) password.setAttribute('autocomplete', isRegister ? 'new-password' : 'current-password');
    if (identifierLabel) identifierLabel.textContent = isRegister ? 'Email' : '帳號名稱或 Email';
    if (identifier) {
        identifier.setAttribute('type', isRegister ? 'email' : 'text');
        identifier.setAttribute('inputmode', isRegister ? 'email' : 'text');
        identifier.setAttribute('autocomplete', isRegister ? 'email' : 'username');
        identifier.setAttribute('placeholder', isRegister ? 'you@example.com' : '請輸入帳號名稱或 Email');
    }
    authMockRenderSendCodeButton();
    authMockAlert('');
}

function authMockOpen(view) {
    const account = authMockCurrentAccount();
    const overlay = document.getElementById('auth-overlay');
    if (!overlay) return;
    authMockAlert('');
    if (view === 'register' && !account) authMockSetMode('register');
    else if (!account) authMockSetMode('login');
    overlay.classList.add('active');
    authMockShowView(account ? 'account' : 'form');
}

function authMockClose(event) {
    if (event && event.target !== event.currentTarget) return;
    const overlay = document.getElementById('auth-overlay');
    if (overlay) overlay.classList.remove('active');
    authMockAlert('');
    // 關閉登入面板後，若尚未設定班別就提示選擇（見 userclass.js）
    if (typeof userClassMaybePrompt === 'function') userClassMaybePrompt();
}

/* ================= 表單 ================= */

function authMockReadCredentials() {
    return {
        name: String((document.getElementById('auth-mock-name') || {}).value || '').trim(),
        email: String((document.getElementById('auth-mock-email') || {}).value || '').trim().toLowerCase(),
        code: String((document.getElementById('auth-mock-code') || {}).value || '').trim(),
        password: String((document.getElementById('auth-mock-password') || {}).value || ''),
        confirm: String((document.getElementById('auth-mock-confirm') || {}).value || '')
    };
}

function authMockClearForm() {
    ['auth-mock-name', 'auth-mock-email', 'auth-mock-code', 'auth-mock-password', 'auth-mock-confirm'].forEach(id => {
        const field = document.getElementById(id);
        if (field) field.value = '';
    });
}

function authMockRenderSendCodeButton() {
    const button = document.getElementById('auth-mock-send-code');
    if (!button) return;
    if (authMockSendingCode) {
        button.textContent = '發送中…';
    } else if (authMockCodeSeconds > 0) {
        button.textContent = '重新發送 (' + authMockCodeSeconds + 's)';
    } else {
        button.textContent = '獲取驗證碼';
    }
    button.disabled = authMockSendingCode || authMockCodeSeconds > 0;
}

function authMockResetCodeCountdown() {
    if (authMockCodeTimer) clearInterval(authMockCodeTimer);
    authMockCodeTimer = null;
    authMockCodeSeconds = 0;
    authMockRenderSendCodeButton();
}

function authMockStartCodeCountdown(seconds) {
    if (authMockCodeTimer) clearInterval(authMockCodeTimer);
    authMockCodeSeconds = Math.max(1, Number(seconds) || AUTH_CODE_RESEND_SECONDS);
    authMockRenderSendCodeButton();

    authMockCodeTimer = setInterval(() => {
        authMockCodeSeconds -= 1;
        if (authMockCodeSeconds <= 0) {
            authMockResetCodeCountdown();
            return;
        }
        authMockRenderSendCodeButton();
    }, 1000);
}

function authMockSendCode() {
    if (authMockMode !== 'register') return;
    if (authMockSendingCode || authMockCodeSeconds > 0) return;

    const input = authMockReadCredentials();
    if (!input.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) {
        authMockAlert('請先輸入有效的 Email。');
        return;
    }

    authMockSendingCode = true;
    authMockRenderSendCodeButton();
    authMockAlert('');

    apiRequest('/api/send-code', {
        method: 'POST',
        auth: false,
        body: { email: input.email }
    }).then(payload => {
        authMockAlert(
            (payload && payload.message) || '驗證碼已發送，請於 5 分鐘內輸入。',
            'ok'
        );
        authMockStartCodeCountdown(AUTH_CODE_RESEND_SECONDS);
    }).catch(error => {
        authMockAlert(error && error.message ? error.message : '驗證碼發送失敗，請稍後再試。');
    }).then(() => {
        authMockSendingCode = false;
        authMockRenderSendCodeButton();
    });
}

function authMockSetBusy(busy) {
    authMockBusy = !!busy;
    const submit = document.getElementById('auth-mock-submit');
    if (!submit) return;
    submit.disabled = authMockBusy;
    if (authMockBusy) submit.textContent = '處理中…';
    else submit.textContent = authMockMode === 'register' ? '註冊' : '登入';
}

function authMockSubmit() {
    if (authMockBusy) return;

    const input = authMockReadCredentials();
    const isRegister = authMockMode === 'register';

    if (!input.email) {
        authMockAlert(isRegister ? '請輸入有效的 Email。' : '請輸入帳號名稱或 Email。');
        return;
    }
    if (isRegister && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) {
        authMockAlert('請輸入有效的 Email。');
        return;
    }
    if (input.password.length < AUTH_PASSWORD_MIN) {
        authMockAlert('密碼至少需要 ' + AUTH_PASSWORD_MIN + ' 個字元。');
        return;
    }
    if (isRegister) {
        if (!input.name) {
            authMockAlert('請輸入姓名或帳號名稱。');
            return;
        }
        if (!AUTH_CODE_PATTERN.test(input.code)) {
            authMockAlert('請輸入 6 位 Email 驗證碼。');
            return;
        }
        if (input.password !== input.confirm) {
            authMockAlert('兩次輸入的密碼不一致。');
            return;
        }
    }

    const request = isRegister
        ? apiRequest('/api/register', {
            method: 'POST',
            auth: false,
            body: {
                username: input.email,
                password: input.password,
                code: input.code,
                displayName: input.name
            }
        })
        : apiRequest('/api/login', {
            method: 'POST',
            auth: false,
            body: { identifier: input.email, password: input.password }
        });

    authMockSetBusy(true);
    authMockAlert('');

    request.then(payload => {
        if (!payload || !payload.token) {
            throw new ApiError('伺服器回應不完整，請稍後再試。', 0, 'BAD_RESPONSE');
        }

        // 寫入 token 與用戶資料（會通知 auth bridge 重新載入課表）
        apiSetSession(payload.token, payload.user);

        authMockClearForm();
        if (isRegister) authMockResetCodeCountdown();
        authMockRenderHeader();
        authMockShowView('account');
        const account = authMockCurrentAccount();
        authMockToast(isRegister ? '註冊成功，已登入' : '已登入，' + (account ? account.name : ''));
    }).catch(error => {
        authMockAlert(error && error.message ? error.message : '操作失敗，請稍後再試。');
    }).then(() => {
        authMockSetBusy(false);
    });
}

function authMockLogout() {
    if (typeof apiClearSession === 'function') apiClearSession('logout');
    authMockRenderHeader();
    authMockSetMode('login');
    authMockShowView('form');
    authMockToast('已登出');
}

/**
 * 用 /api/me 驗證本機 token 是否仍然有效，並更新快取的用戶資料。
 * token 失效時 apiRequest 會自動清除登入狀態（type: 'expired'）。
 */
async function authMockRefreshProfile() {
    if (typeof apiIsLoggedIn !== 'function' || !apiIsLoggedIn()) return null;
    try {
        const payload = await apiRequest('/api/me');
        if (payload && payload.user) {
            apiUpdateUser(payload.user);
            authMockRenderHeader();
            authMockRenderAccount();
            // role 可能剛被提升 / 降權（例如管理員在 D1 改過），即時同步後台入口
            if (typeof adminSyncEntryVisibility === 'function') adminSyncEntryVisibility();
            // 班別亦可能在其他裝置改過，同步首次提示狀態
            if (typeof userClassMaybePrompt === 'function') userClassMaybePrompt();
            return payload.user;
        }
        return null;
    } catch (error) {
        if (!error || error.status !== 401) {
            console.warn('[Auth] 取得帳號資料失敗：', error);
        }
        return null;
    }
}

function initAuth() {
    authMockClearLegacyStorage();
    authMockRenderHeader();

    const form = document.getElementById('auth-mock-form');
    if (form) {
        form.addEventListener('submit', event => {
            event.preventDefault();
            authMockSubmit();
        });
    }

    const overlay = document.getElementById('auth-overlay');
    if (overlay) {
        overlay.addEventListener('click', event => {
            if (event.target === overlay) authMockClose();
        });
    }

    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        const panel = document.getElementById('auth-overlay');
        if (panel && panel.classList.contains('active')) authMockClose();
    });

    // 登入 / 登出 / token 過期 → 即時同步畫面
    if (typeof apiOnAuthChange === 'function') {
        apiOnAuthChange(detail => {
            authMockRenderHeader();
            if (detail && detail.type === 'expired') {
                authMockSetMode('login');
                authMockShowView('form');
                authMockToast('登入已過期，請重新登入');
                return;
            }
            authMockShowView(authMockCurrentAccount() ? 'account' : 'form');
        });
    }
}
