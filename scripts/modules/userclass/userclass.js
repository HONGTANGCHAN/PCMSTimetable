// ============================================================
// 用戶班別（class_name）
//
//   · 班別儲存在 D1 的 users.class_name（PUT /api/user/class）
//   · 首次登入 / 註冊後若未設定，自動彈出一次選擇面板（可略過）
//   · 之後可在設定頁「我的班別」隨時更改
//   · 班別用於過濾管理員發布的全局事件（全校事件一律顯示）
//
// 所有請求一律經 api.js（自動帶 Bearer token）。
// 依賴：api.js、profile.js（demoGetClassList / demoClassCode 提供班級清單）
// ============================================================

const USER_CLASS_DISMISS_PREFIX = 'ptt_class_prompt_dismissed_v1_';
// 自訂下拉選單名稱（scripts/utils/dropdown.js）——取代原本嘅原生 <select>
const USER_CLASS_PICKER = 'user-class-picker';

let userClassBusy = false;

/** 目前登入用戶的班別（D1 class_name），未設定回傳 '' */
function userClassCurrent() {
    const user = (typeof apiCurrentUser === 'function') ? apiCurrentUser() : null;
    return (user && user.class_name) ? String(user.class_name) : '';
}

function userClassIsLoggedIn() {
    return typeof apiIsLoggedIn === 'function' && apiIsLoggedIn();
}

/* ---------- 班別選項（來自 data/demo-data.js 的班級清單） ---------- */

function userClassOptions() {
    const list = (typeof demoGetClassList === 'function') ? demoGetClassList() : [];
    return list.map(cls => {
        const code = (typeof demoClassCode === 'function') ? demoClassCode(cls) : '';
        const value = code || String(cls.id || '');
        const label = (code && code !== cls.name)
            ? (code + ' · ' + cls.name)
            : String(cls.name || code || cls.id || '');
        return { value: value, label: label };
    }).filter(item => item.value);
}

function userClassRenderOptions() {
    const current = userClassCurrent();
    const options = userClassOptions();

    // 第一項＝未設定；已儲存嘅班別唔喺清單內（例如學校改過代號）→ 補一項，
    // 否則面板會顯示唔到現值。
    const items = [{ value: '', label: '未設定' }].concat(options);
    if (current && !options.some(item => item.value === current)) {
        items.push({ value: current, label: current });
    }

    if (typeof dropdownSetOptions === 'function') {
        dropdownSetOptions(USER_CLASS_PICKER, items, current);
    }
}

/** 目前選取值（隱藏 input，等同舊有 <select>.value） */
function userClassSelectedValue() {
    const input = document.getElementById('user-class-select');
    if (input) return String(input.value == null ? '' : input.value).trim();
    return (typeof dropdownGetValue === 'function') ? dropdownGetValue(USER_CLASS_PICKER) : '';
}

/* ---------- 面板開關 ---------- */

function userClassAlert(message, type) {
    const box = document.getElementById('user-class-alert');
    if (!box) return;
    box.textContent = message || '';
    box.className = 'user-class-alert' + (message ? ' is-on is-' + (type || 'error') : '');
}

function userClassSetBusy(busy) {
    userClassBusy = !!busy;
    const submit = document.getElementById('user-class-save');
    if (submit) {
        submit.disabled = userClassBusy;
        submit.textContent = userClassBusy ? '儲存中…' : '儲存班別';
    }
    const trigger = document.getElementById('user-class-trigger');
    if (trigger) trigger.disabled = userClassBusy;
}

function userClassOpenPicker() {
    if (!userClassIsLoggedIn()) return false;
    const overlay = document.getElementById('user-class-overlay');
    if (!overlay) return false;
    if (typeof dropdownCloseAll === 'function') dropdownCloseAll();
    userClassAlert('');
    userClassRenderOptions();
    overlay.classList.add('active');
    return true;
}

function userClassClose(event) {
    if (event && event.target !== event.currentTarget) return;
    const overlay = document.getElementById('user-class-overlay');
    if (overlay) overlay.classList.remove('active');
    userClassAlert('');
}

/* ---------- 「稍後再說」記憶（同一用戶只需提示一次） ---------- */

function userClassDismissKey() {
    const id = (typeof apiCurrentUserId === 'function') ? apiCurrentUserId() : '';
    return USER_CLASS_DISMISS_PREFIX + (id || 'anonymous');
}

function userClassPromptDismissed() {
    try {
        return localStorage.getItem(userClassDismissKey()) === '1';
    } catch (e) {
        return false;
    }
}

function userClassDismissPrompt() {
    try {
        localStorage.setItem(userClassDismissKey(), '1');
    } catch (e) { /* 私密模式：忽略 */ }
}

function userClassDismiss() {
    userClassDismissPrompt();
    userClassClose();
}

/** 已登入但未設定班別 → 自動提示（登入面板開著時不彈，避免疊住） */
function userClassMaybePrompt() {
    if (!userClassIsLoggedIn()) return false;
    if (userClassCurrent()) return false;
    if (userClassPromptDismissed()) return false;
    if (userClassAnyOverlayOpen()) return false;

    return userClassOpenPicker();
}

function userClassAnyOverlayOpen() {
    return ['auth-overlay', 'admin-overlay', 'feedback-overlay'].some(id => {
        const node = document.getElementById(id);
        return !!(node && node.classList && node.classList.contains('active'));
    });
}

/* ---------- 儲存 ---------- */

function userClassSubmit() {
    if (userClassBusy) return;

    const value = userClassSelectedValue();
    if (!value) {
        userClassAlert('請選擇班別。');
        return;
    }

    userClassSetBusy(true);
    userClassAlert('');

    apiRequest('/api/user/class', { method: 'PUT', body: { class_name: value } })
        .then(async payload => {
            const saved = (payload && payload.class_name) ? String(payload.class_name) : value;
            const user = (typeof apiCurrentUser === 'function') ? (apiCurrentUser() || {}) : {};
            if (typeof apiUpdateUser === 'function') {
                apiUpdateUser(Object.assign({}, user, { class_name: saved }));
            }
            if (typeof demoGetClassList === 'function' && typeof demoClassCode === 'function' &&
                typeof demoSetStoredClassId === 'function') {
                const cls = demoGetClassList().find(item => demoClassCode(item) === saved);
                if (cls) demoSetStoredClassId(cls.id);
            }
            if (typeof dbInvalidateApiScheduleCache === 'function') {
                dbInvalidateApiScheduleCache(apiCurrentUserId());
            }
            if (typeof applyClassSchedule === 'function') {
                await applyClassSchedule(true, { refresh: true });
            }
            userClassDismissPrompt();
            userClassClose();
            if (typeof profileToast === 'function') profileToast('已設定班別：' + saved);
            if (typeof calendarRefreshGlobalEvents === 'function') {
                try {
                    await calendarRefreshGlobalEvents();
                } catch (error) {
                    console.warn('[UserClass] 重新載入月曆事件失敗：', error);
                }
            }
        })
        .catch(error => {
            userClassAlert(error && error.message ? error.message : '儲存失敗，請稍後再試。');
        })
        .then(() => userClassSetBusy(false));
}

/* ---------- 初始化 ---------- */

function initUserClass() {
    if (typeof dropdownInit === 'function') {
        dropdownInit({
            name: USER_CLASS_PICKER,
            root: 'user-class-picker',
            trigger: 'user-class-trigger',
            menu: 'user-class-menu',
            value: 'user-class-value',
            input: 'user-class-select'
        });
    }

    const form = document.getElementById('user-class-form');
    if (form) {
        form.addEventListener('submit', event => {
            event.preventDefault();
            userClassSubmit();
        });
    }

    const overlay = document.getElementById('user-class-overlay');
    if (overlay) {
        overlay.addEventListener('click', event => {
            if (event.target === overlay) userClassClose();
        });
    }

    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        // 清單開住 → 第一個 Escape 只收清單（dropdown.js 已 stopPropagation，呢個係保險）
        if (typeof dropdownAnyOpen === 'function' && dropdownAnyOpen()) {
            dropdownCloseAll();
            return;
        }
        const node = document.getElementById('user-class-overlay');
        if (node && node.classList.contains('active')) userClassClose();
    });

    if (typeof apiOnAuthChange === 'function') {
        apiOnAuthChange(detail => {
            if (detail && detail.type === 'login') userClassMaybePrompt();
        });
    }
}
