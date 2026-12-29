// ============================================================
// 前端整合測試（離線、無瀏覽器）
//
// 把真正的前端檔案（scripts/utils/api.js、scripts/utils/db.js、
// scripts/modules/auth/auth-mock.js）載入 Node 的 vm 沙盒，
// 對接由真實 Worker 程式碼開出的本機 HTTP API，驗證：
//   1. 註冊 → 取得 JWT → 前端登入狀態正確
//   2. 首次登入自動 seed 示範課表入 D1（且只 seed 一次）
//   3. 讀回課表 → 轉成前端使用的 {1:[{period,start,subject,...}]} 格式
//   4. token 失效（401）→ 自動登出並通知訂閱者
//
// 執行：node test/frontend-integration.mjs
// ============================================================

import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDevServer } from './dev-server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

let failures = 0;
function check(name, condition, extra) {
    if (condition) { console.log('  ok  ' + name); return; }
    failures++;
    console.log('FAIL  ' + name, extra === undefined ? '' : extra);
}

function createElement(id) {
    const classes = new Set();
    const el = {
        id,
        value: '',
        textContent: '',
        _html: '',
        className: '',
        title: '',
        hidden: false,
        disabled: false,
        attrs: {},
        style: {},
        classList: {
            add: name => classes.add(name),
            remove: name => classes.delete(name),
            toggle: (name, on) => { on ? classes.add(name) : classes.delete(name); },
            contains: name => classes.has(name)
        },
        setAttribute(key, value) { this.attrs[key] = value; },
        getAttribute(key) { return this.attrs[key]; },
        addEventListener() {},
        removeEventListener() {},
        querySelectorAll: () => [],
        querySelector: () => null,
        appendChild() {},
        remove() {}
    };

    // 模擬真實 <select>：設定 innerHTML（options）之後，value 會變成第一個選項
    Object.defineProperty(el, 'innerHTML', {
        get() { return el._html; },
        set(html) {
            el._html = String(html);
            if (!el.value) {
                const match = /<option value="([^"]*)"/.exec(el._html);
                if (match) el.value = match[1];
            }
        }
    });

    return el;
}

function createSandbox(baseUrl) {
    const elements = new Map();
    const storage = new Map();

    const sandbox = {
        console,
        fetch,
        AbortController,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        URL,
        Request,
        Response,
        Headers,
        TextEncoder,
        TextDecoder,
        localStorage: {
            getItem: key => (storage.has(String(key)) ? storage.get(String(key)) : null),
            setItem: (key, value) => storage.set(String(key), String(value)),
            removeItem: key => storage.delete(String(key)),
            clear: () => storage.clear()
        },
        document: {
            readyState: 'loading',
            getElementById: id => {
                if (!elements.has(id)) elements.set(id, createElement(id));
                return elements.get(id);
            },
            createElement: tag => createElement('created-' + tag),
            querySelectorAll: () => [],
            addEventListener() {},
            removeEventListener() {}
        }
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;

    vm.createContext(sandbox);

    const load = relative => {
        const file = path.join(repoRoot, relative);
        vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: relative });
    };

    load('data/demo-data.js');
    load('scripts/config/app-config.js');
    load('scripts/utils/icons.js');
    load('scripts/utils/dropdown.js');
    sandbox.APP_CONFIG.apiBaseUrl = baseUrl;
    load('scripts/utils/api.js');
    load('scripts/utils/db.js');
    load('scripts/modules/auth/auth-mock.js');

    return { sandbox, elements, storage, load };
}

async function waitFor(predicate, timeoutMs) {
    const started = Date.now();
    while (Date.now() - started < (timeoutMs || 4000)) {
        if (predicate()) return true;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    return false;
}

const api = await startDevServer({ port: 0 });
console.log('本機 API：' + api.url);

try {
    const { sandbox, elements, storage } = createSandbox(api.url);
    const el = id => sandbox.document.getElementById(id);
    check('API 預設逾時為 9 秒', sandbox.apiTimeoutMs() === 9000, sandbox.apiTimeoutMs());
    check('API 網址仍指向本地 Worker',
        sandbox.APP_CONFIG.apiBaseUrl === api.url, sandbox.APP_CONFIG.apiBaseUrl);
    const http404 = Object.assign(new Error('404'), { status: 404, code: 'NOT_FOUND' });
    const networkDown = Object.assign(new Error('network'), { status: 0, code: 'NETWORK_ERROR' });
    check('404 不會被判斷為離線', sandbox.apiIsOfflineError(http404) === false);
    check('真正網絡錯誤會判斷為離線', sandbox.apiIsOfflineError(networkDown) === true);
    const registerAccount = async (app, fields) => {
        await api.env.TIMETABLE_KV.put('code:' + fields.username, '123456', { expirationTtl: 300 });
        return app.sandbox.apiRequest('/api/register', {
            method: 'POST',
            auth: false,
            body: Object.assign({}, fields, { code: '123456' })
        });
    };

    // ---------- 1. 註冊流程（走真正的 auth-mock.js） ----------
    sandbox.initAuth();
    sandbox.authMockSetMode('login');
    check('登入模式顯示帳號名稱或 Email',
        el('auth-mock-email-label').textContent === '帳號名稱或 Email' &&
        el('auth-mock-email').getAttribute('type') === 'text' &&
        el('auth-mock-email').getAttribute('placeholder') === '請輸入帳號名稱或 Email');
    check('登入模式只顯示登入欄位',
        el('auth-register-name-field').hidden === true &&
        el('auth-register-name-field').style.display === 'none' &&
        el('auth-register-code-field').hidden === true &&
        el('auth-register-code-field').style.display === 'none' &&
        el('auth-register-confirm-field').hidden === true &&
        el('auth-register-confirm-field').style.display === 'none' &&
        el('auth-mock-submit').textContent === '登入');

    sandbox.authMockSetMode('register');
    check('註冊模式顯示驗證碼欄位', el('auth-register-code-field').hidden === false);
    check('註冊模式仍使用 Email 欄位',
        el('auth-mock-email-label').textContent === 'Email' &&
        el('auth-mock-email').getAttribute('type') === 'email');
    check('註冊模式顯示所有註冊欄位',
        el('auth-register-name-field').style.display === '' &&
        el('auth-register-code-field').style.display === '' &&
        el('auth-register-confirm-field').style.display === '' &&
        el('auth-mock-submit').textContent === '註冊');
    el('auth-mock-name').value = '示範同學';
    el('auth-mock-email').value = 'Demo@Example.com';
    el('auth-mock-password').value = 'demo12345';
    el('auth-mock-confirm').value = 'demo12345';

    const originalFetch = globalThis.fetch;
    let resendBody = null;
    const fetchWithResendMock = async (url, options) => {
        if (String(url) === 'https://api.resend.com/emails') {
            resendBody = JSON.parse(options.body);
            return new Response(JSON.stringify({ id: 'frontend-email-test' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        return originalFetch(url, options);
    };
    globalThis.fetch = fetchWithResendMock;
    sandbox.fetch = fetchWithResendMock;
    try {
        sandbox.authMockSendCode();
        const sent = await waitFor(() => resendBody && api.kvState.lastPut &&
            api.kvState.lastPut.key === 'code:demo@example.com', 5000);
        check('前端發送驗證碼成功', sent, api.kvState.lastPut);
        check('前端收到發送成功提示', /驗證碼已發送/.test(el('auth-mock-alert').textContent),
            el('auth-mock-alert').textContent);
        check('發送後按鈕進入倒數', /重新發送/.test(el('auth-mock-send-code').textContent) &&
            el('auth-mock-send-code').disabled === true, el('auth-mock-send-code').textContent);
        check('Resend HTML 包含驗證碼', resendBody &&
            /<div style="[^"]*font-size: 36px[^"]*">\s*\d{6}\s*<\/div>/.test(resendBody.html), resendBody);
    } finally {
        globalThis.fetch = originalFetch;
        sandbox.fetch = originalFetch;
    }

    const demoCode = await api.env.TIMETABLE_KV.get('code:demo@example.com');
    el('auth-mock-code').value = demoCode;

    sandbox.authMockSubmit();
    const loggedIn = await waitFor(() => sandbox.apiIsLoggedIn());
    check('註冊後前端進入已登入狀態', loggedIn);
    check('token 已寫入 localStorage', !!storage.get('ptt_auth_token_v1'));
    check('用戶資料快取已寫入', !!storage.get('ptt_auth_user_v1'));

    const account = sandbox.authMockCurrentAccount();
    check('帳號名稱取自 displayName', account && account.name === '示範同學', account);
    check('Email 正規化為小寫', account && account.email === 'demo@example.com', account);
    check('標題列顯示已登入用戶', /示範同學/.test(el('header-auth').innerHTML + el('header-auth').textContent));
    check('表單已清空', el('auth-mock-password').value === '');
    sandbox.authMockResetCodeCountdown();

    // ---------- 2. 首次登入自動 seed 示範課表 ----------
    const userId = sandbox.apiCurrentUserId();
    const schedule = await sandbox.dbLoadApiSchedule(userId, { action: 'integration-test' });
    const day1 = schedule[1] || [];
    check('課表正規化為 1~6 日', [1, 2, 3, 4, 5, 6].every(d => Array.isArray(schedule[d])));
    check('首次載入已自動 seed 示範課表', day1.length === 7, day1);
    check('課堂欄位完整', day1[0] && day1[0].subject === '留空課程' && day1[0].start === '' && day1[0].end === '', day1[0]);
    check('教師欄位', day1[0] && day1[0].teacher === '教師01', day1[0]);
    check('D1（假）已寫入課堂', api.state.timetables.filter(t => t.user_id === userId).length === 40, api.state.timetables.length);
    check('seed 標記已寫入', storage.get('ptt_seeded_v1_' + userId) === '1');

    // ---------- 3. 第二次讀取不應重複 seed ----------
    const again = await sandbox.dbLoadApiSchedule(userId, { action: 'integration-test-2' });
    check('第二次讀取課表一致', (again[1] || []).length === 7);
    check('不會重複 seed', api.state.timetables.filter(t => t.user_id === userId).length === 40, api.state.timetables.length);

    // ---------- 4. 重新登入（同一帳號）仍讀到同一份課表 ----------
    await sandbox.apiRequest('/api/login', {
        method: 'POST',
        auth: false,
        body: { identifier: '示範同學', password: 'demo12345' }
    }).then(payload => sandbox.apiSetSession(payload.token, payload.user));
    check('重新登入成功', sandbox.apiIsLoggedIn());
    const relogin = await sandbox.dbLoadApiSchedule(sandbox.apiCurrentUserId(), { action: 'integration-test-3' });
    check('重新登入後課表仍在', (relogin[1] || []).length === 7);

    // ---------- 5. 回饋 / 聯絡：登入自動填 Email、提交與成功提示 ----------
    const feedbackApp = createSandbox(api.url);
    feedbackApp.load('scripts/modules/feedback/feedback.js');
    feedbackApp.sandbox.apiSetSession(sandbox.apiGetToken(), sandbox.apiCurrentUser());
    feedbackApp.sandbox.initFeedback();
    feedbackApp.sandbox.feedbackOpen();
    check('回饋 Modal 已開啟', feedbackApp.sandbox.document.getElementById('feedback-overlay')
        .classList.contains('active'));
    check('已登入時自動填入 Email',
        feedbackApp.sandbox.document.getElementById('feedback-email').value === 'demo@example.com',
        feedbackApp.sandbox.document.getElementById('feedback-email').value);

    const feedbackFetch = globalThis.fetch;
    let feedbackMail = null;
    const feedbackFetchMock = async (url, options) => {
        if (String(url) === 'https://api.resend.com/emails') {
            feedbackMail = JSON.parse(options.body);
            return new Response(JSON.stringify({ id: 'frontend-feedback-test' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        return feedbackFetch(url, options);
    };
    globalThis.fetch = feedbackFetchMock;
    feedbackApp.sandbox.fetch = feedbackFetchMock;
    try {
        feedbackApp.sandbox.document.getElementById('feedback-type').value = 'feature';
        feedbackApp.sandbox.document.getElementById('feedback-content').value = '希望支援深色模式排程。';
        feedbackApp.sandbox.feedbackSubmit();
        check('回饋提交中按鈕顯示發送中',
            feedbackApp.sandbox.document.getElementById('feedback-submit').disabled === true &&
            feedbackApp.sandbox.document.getElementById('feedback-submit').textContent === '發送中…',
            feedbackApp.sandbox.document.getElementById('feedback-submit').textContent);

        const feedbackSent = await waitFor(() => feedbackMail &&
            feedbackMail.reply_to === 'demo@example.com', 5000);
        check('前端回饋成功送到 Worker/Resend', feedbackSent, feedbackMail);
        check('回饋成功顯示綠色提示',
            await waitFor(() => /已收到您的回饋/.test(
                feedbackApp.sandbox.document.getElementById('feedback-alert').textContent), 1000),
            feedbackApp.sandbox.document.getElementById('feedback-alert').textContent);
        check('回饋成功後 Modal 自動關閉',
            await waitFor(() => !feedbackApp.sandbox.document.getElementById('feedback-overlay')
                .classList.contains('active'), 1500));
    } finally {
        globalThis.fetch = feedbackFetch;
        feedbackApp.sandbox.fetch = feedbackFetch;
    }

    // ---------- 6. 401 → 自動登出並通知訂閱者 ----------
    const events = [];
    sandbox.apiOnAuthChange(detail => events.push(detail.type));
    sandbox.localStorage.setItem('ptt_auth_token_v1', 'tampered.token.value');

    let status = 0;
    try {
        await sandbox.apiRequest('/api/timetable');
    } catch (error) {
        status = error.status;
    }
    check('失效 token 回傳 401', status === 401, status);
    check('401 後自動清除登入狀態', sandbox.apiIsLoggedIn() === false);
    check('401 已通知訂閱者（expired）', events.indexOf('expired') !== -1, events);
    check('用戶快取已清除', !storage.get('ptt_auth_user_v1'));

    // ---------- 6. 未登入時不會誤用 API 課表 ----------
    check('登出後 apiIsLoggedIn() 為 false', sandbox.apiIsLoggedIn() === false);
    check('未登入時仍可讀取示範資料（DEMO_DATA）', !!sandbox.DEMO_DATA && !!sandbox.DEMO_DATA.schedules);

    // ---------- 7. main.js：已登入 → 課表來源自動切換到 D1 ----------
    const app = createSandbox(api.url);
    const register = await registerAccount(app, {
        username: 'student2@example.com',
        password: 'demo12345',
        displayName: '第二位'
    });
    app.sandbox.apiSetSession(register.token, register.user);
    app.load('scripts/main.js');
    app.load('scripts/modules/profile/profile.js');

    const result = await app.sandbox.applyClassSchedule(true);
    const appSchedule = JSON.parse(vm.runInContext('JSON.stringify(scheduleData)', app.sandbox));
    const appScheduleName = vm.runInContext('currentScheduleName', app.sandbox);
    const appLoadFailed = vm.runInContext('scheduleLoadFailed', app.sandbox);
    const promptNeeded = vm.runInContext('scheduleNeedsClassChoice()', app.sandbox);

    check('main.js 載入後已登入狀態不變', app.sandbox.apiIsLoggedIn());
    check('applyClassSchedule 回傳 API 課表', result && result.url === 'api:/timetable', result);
    check('課程集合名標示為 API 來源', appScheduleName === 'schedule:api:' + app.sandbox.apiCurrentUserId(), appScheduleName);
    check('source=user 時不顯示個人舊課表', (appSchedule[1] || []).length === 0, appSchedule);
    check('沒有載入失敗', appLoadFailed === false);
    check('已登入但未選班級時要求先選班級',
        result && result.classRequired === true && promptNeeded === false, result);
    check('第二位用戶亦已 seed 示範課表', api.state.timetables.filter(t => t.user_id === app.sandbox.apiCurrentUserId()).length === 40);

    // 登出 → 即時落回示範資料流程（apiOnAuthChange → initAuthBridge）
    app.sandbox.initAuth();
    app.sandbox.initDbBridge();
    app.sandbox.initAuthBridge();
    app.sandbox.authMockLogout();
    const backToDemo = await waitFor(() => vm.runInContext('currentScheduleName', app.sandbox).indexOf('schedule:api:') !== 0, 4000);
    check('登出後課表來源切回示範資料', backToDemo, vm.runInContext('currentScheduleName', app.sandbox));
    check('登出後 apiIsLoggedIn() 為 false', app.sandbox.apiIsLoggedIn() === false);

    api.state.class_timetables.push({
        id: 'guest-xin-1-1',
        class_name: '初二信',
        day_of_week: 1,
        period: 1,
        subject: '雲端訪客課表',
        teacher: '雲端老師',
        room: '',
        start_time: '08:05',
        end_time: '08:50',
        updated_at: ''
    });
    const guestResult = await app.sandbox.applyClassSchedule(true);
    const guestSchedule = JSON.parse(vm.runInContext('JSON.stringify(scheduleData)', app.sandbox));
    check('訪客優先讀雲端班級模板',
        guestResult && guestResult.source === 'class' &&
        (guestSchedule[1] || [])[0].subject === '雲端訪客課表', guestResult);
    check('雲端成功時不顯示離線模式',
        !/離線模式/.test(app.sandbox.document.getElementById('schedule-notice-text').textContent));

    app.load('scripts/modules/guestclass/guestclass.js');
    app.sandbox.guestClassSet('初二光');
    const emptyGuestResult = await app.sandbox.applyClassSchedule(true);
    const emptyGuestSchedule = JSON.parse(vm.runInContext('JSON.stringify(scheduleData)', app.sandbox));
    check('雲端班級模板為空時回退初二光示範課表',
        emptyGuestResult && emptyGuestResult.source === 'demo' &&
        emptyGuestResult.failed === false &&
        Object.values(emptyGuestSchedule).reduce((sum, list) => sum + list.length, 0) === 40,
        emptyGuestResult);
    check('空回應不會覆寫成空白課表',
        vm.runInContext(
            `hasScheduleContent(DB.get('schedule:junior2-guang'))`,
            app.sandbox
        ) === true);
    check('空回應顯示無資料提示而非離線模式',
        /暫無資料/.test(app.sandbox.document.getElementById('schedule-notice-text').textContent) &&
        !/離線模式/.test(app.sandbox.document.getElementById('schedule-notice-text').textContent));

    const originalGuestLoad = app.sandbox.dbLoadGuestClassSchedule;
    app.sandbox.dbLoadGuestClassSchedule = async () => {
        const error = new Error('模擬 HTTP 404');
        error.status = 404;
        throw error;
    };
    const failedGuestResult = await app.sandbox.applyClassSchedule(true);
    app.sandbox.dbLoadGuestClassSchedule = originalGuestLoad;
    const failedGuestSchedule = JSON.parse(vm.runInContext('JSON.stringify(scheduleData)', app.sandbox));
    check('API 404 時無縫回退示範課表',
        failedGuestResult && failedGuestResult.source === 'demo' &&
        failedGuestResult.failed === false &&
        Object.values(failedGuestSchedule).reduce((sum, list) => sum + list.length, 0) === 40,
        failedGuestResult);
    const failedGuestNotice = app.sandbox.document.getElementById('schedule-notice-text')?.textContent || '';
    const failedGuestLoadState = vm.runInContext('scheduleLoadFailed', app.sandbox);
    check('404 回退不顯示課表失敗提示',
        failedGuestLoadState === false &&
        !/無法載入|載入失敗|HTTP 404/.test(failedGuestNotice),
        { scheduleLoadFailed: failedGuestLoadState, notice: failedGuestNotice });
    check('404 回退顯示找不到資料而非離線模式',
        /找不到雲端班級課表/.test(failedGuestNotice) &&
        !/離線模式/.test(failedGuestNotice), failedGuestNotice);

    app.sandbox.dbLoadGuestClassSchedule = async () => {
        const error = new Error('Failed to fetch');
        error.status = 0;
        error.code = 'NETWORK_ERROR';
        throw error;
    };
    const networkGuestResult = await app.sandbox.applyClassSchedule(true);
    app.sandbox.dbLoadGuestClassSchedule = originalGuestLoad;
    check('真正網絡錯誤時才顯示離線模式',
        networkGuestResult && networkGuestResult.failed === false &&
        /離線模式/.test(app.sandbox.document.getElementById('schedule-notice-text').textContent));

    const guestPromptApp = createSandbox(api.url);
    guestPromptApp.load('scripts/modules/profile/profile.js');
    guestPromptApp.load('scripts/modules/guestclass/guestclass.js');
    check('首次訪客需要顯示班級引導', guestPromptApp.sandbox.guestClassShouldPrompt() === true);
    guestPromptApp.sandbox.guestClassRenderOptions();
    guestPromptApp.sandbox.document.getElementById('guest-class-select').value = '初二正';
    await guestPromptApp.sandbox.guestClassSubmit();
    check('訪客確認後保存 ptt_guest_class',
        guestPromptApp.sandbox.localStorage.getItem('ptt_guest_class') === '初二正');
    check('訪客確認後記錄已看提示',
        guestPromptApp.sandbox.localStorage.getItem('ptt_has_seen_class_prompt') === 'true' &&
        guestPromptApp.sandbox.guestClassShouldPrompt() === false);

    const guestDismissApp = createSandbox(api.url);
    guestDismissApp.load('scripts/modules/profile/profile.js');
    guestDismissApp.load('scripts/modules/guestclass/guestclass.js');
    guestDismissApp.sandbox.guestClassDismiss();
    check('訪客稍後再說後不再提示',
        guestDismissApp.sandbox.localStorage.getItem('ptt_has_seen_class_prompt') === 'true' &&
        guestDismissApp.sandbox.localStorage.getItem('ptt_guest_class') === '初二正' &&
        guestDismissApp.sandbox.guestClassShouldPrompt() === false);

    // ---------- 8. 管理員後台：新增 / 刪除全局事件 + 月曆整合 ----------
    const adminApp = createSandbox(api.url);
    const adminEl = id => adminApp.sandbox.document.getElementById(id);

    const adminReg = await registerAccount(adminApp, {
        username: 'admin@example.com',
        password: 'demo12345',
        displayName: '管理員'
    });
    adminApp.sandbox.apiSetSession(adminReg.token, adminReg.user);
    check('新註冊用戶 role 為 user', adminApp.sandbox.apiCurrentUser().role === 'user');

    api.state.users.find(u => u.username === 'admin@example.com').role = 'admin';
    await adminApp.sandbox.apiRequest('/api/me').then(payload => adminApp.sandbox.apiUpdateUser(payload.user));
    check('/api/me 反映 admin 角色', adminApp.sandbox.apiCurrentUser().role === 'admin');

    adminApp.load('scripts/modules/calendar/calendar.js');
    adminApp.load('scripts/modules/admin/admin.js');
    adminApp.sandbox.initAdmin();
    check('adminIsAdmin() 為 true', adminApp.sandbox.adminIsAdmin() === true);
    check('設定頁顯示管理後台入口', adminApp.sandbox.adminSyncEntryVisibility() === true &&
        adminEl('settings-admin-card').hidden === false);

    adminApp.sandbox.adminOpenPanel();
    check('後台面板已開啟', adminEl('admin-overlay').classList.contains('active'));

    adminEl('admin-type').value = 'holiday';
    adminEl('admin-title').value = '國慶假期';
    adminEl('admin-date').value = '2026-10-01';
    adminEl('admin-end-date').value = '2026-10-03';
    adminEl('admin-class').value = '';
    adminApp.sandbox.adminSubmit();

    const createdInUi = await waitFor(() => api.state.global_events.length === 1, 5000);
    check('後台表單成功新增事件', createdInUi, api.state.global_events);
    check('新增後表單已重設', adminEl('admin-title').value === '');
    check('新增後月曆已載入全局事件',
        await waitFor(() => vm.runInContext('calendarGlobalEvents.length', adminApp.sandbox) === 1, 5000));
    check('月曆事件類型對應為假期',
        vm.runInContext("calendarGlobalEvents[0] && calendarGlobalEvents[0].type", adminApp.sandbox) === 'holiday');
    check('end_date 令連續假期每天都命中',
        vm.runInContext("calendarDayEvents('2026-10-02').length", adminApp.sandbox) === 1);

    const eventId = api.state.global_events[0].id;
    adminApp.sandbox.adminEditEvent(eventId);
    check('編輯按鈕會把事件資料填入表單',
        adminEl('admin-title').value === '國慶假期' &&
        adminEl('admin-type').value === 'holiday' &&
        adminEl('admin-date').value === '2026-10-01' &&
        adminEl('admin-end-date').value === '2026-10-03');
    check('編輯模式更新標題與按鈕文字',
        adminEl('admin-event-form-title').textContent === '編輯事件' &&
        adminEl('admin-submit').textContent === '儲存修改' &&
        adminEl('admin-edit-cancel').hidden === false);

    adminApp.sandbox.adminCancelEdit();
    check('取消編輯會恢復新增模式',
        adminEl('admin-event-form-title').textContent === '新增事件' &&
        adminEl('admin-submit').textContent === '新增事件' &&
        adminEl('admin-edit-cancel').hidden === true &&
        adminEl('admin-title').value === '');
    adminApp.sandbox.adminEditEvent(eventId);

    adminEl('admin-title').value = '國慶假期（更新）';
    adminEl('admin-date').value = '2026-10-02';
    adminEl('admin-end-date').value = '2026-10-04';
    adminEl('admin-class').value = 'D1A';
    adminApp.sandbox.adminSubmit();
    check('後台成功更新事件',
        await waitFor(() => api.state.global_events[0].title === '國慶假期（更新）', 5000));
    check('PUT 更新日期、結束日期與班級',
        api.state.global_events[0].date === '2026-10-02' &&
        api.state.global_events[0].end_date === '2026-10-04' &&
        api.state.global_events[0].target_class === 'D1A');
    check('更新後月曆同步新標題',
        await waitFor(() => vm.runInContext(
            "calendarGlobalEvents[0] && calendarGlobalEvents[0].title",
            adminApp.sandbox
        ) === '國慶假期（更新）', 5000));
    check('更新成功後表單恢復新增模式',
        await waitFor(() =>
            adminEl('admin-event-form-title').textContent === '新增事件' &&
            adminEl('admin-submit').textContent === '新增事件' &&
            adminEl('admin-edit-cancel').hidden === true &&
            adminEl('admin-title').value === '', 5000));

    adminApp.sandbox.confirm = () => true;
    adminApp.sandbox.adminDeleteEvent(eventId);
    check('後台成功刪除事件', await waitFor(() => api.state.global_events.length === 0, 5000));
    check('刪除後月曆同步清空',
        await waitFor(() => vm.runInContext('calendarGlobalEvents.length', adminApp.sandbox) === 0, 5000));

    api.state.users.find(u => u.username === 'admin@example.com').role = 'user';
    await adminApp.sandbox.apiRequest('/api/me').then(payload => adminApp.sandbox.apiUpdateUser(payload.user));
    check('降權後 adminIsAdmin() 為 false', adminApp.sandbox.adminIsAdmin() === false);
    check('降權後隱藏管理後台入口', adminApp.sandbox.adminSyncEntryVisibility() === false);
    check('降權後自動關閉後台面板', adminEl('admin-overlay').classList.contains('active') === false);

    // ---------- 9. 用戶班別：首次提示 → 儲存 → 月曆按班別過濾 ----------
    const classApp = createSandbox(api.url);
    const classEl = id => classApp.sandbox.document.getElementById(id);

    const classReg = await registerAccount(classApp, {
        username: 'student3@example.com',
        password: 'demo12345',
        displayName: '第三位'
    });
    classApp.sandbox.apiSetSession(classReg.token, classReg.user);
    check('新用戶 class_name 為 null', classApp.sandbox.apiCurrentUser().class_name === null);

    classApp.load('scripts/modules/calendar/calendar.js');
    classApp.load('scripts/modules/userclass/userclass.js');
    classApp.sandbox.initUserClass();
    check('未設定班別時自動彈出選擇面板', classApp.sandbox.userClassMaybePrompt() === true &&
        classEl('user-class-overlay').classList.contains('active'));

    const classUserId = classApp.sandbox.apiCurrentUserId();
    const classApiScheduleName = classApp.sandbox.dbApiScheduleName(classUserId);
    classApp.sandbox.dbRegisterApiSchedule(classUserId);
    vm.runInContext(
        `DB.set(${JSON.stringify(classApiScheduleName)}, ${JSON.stringify({
            1: [{ period: 1, start: '', end: '', subject: '舊個人課表', teacher: '舊老師', room: '' }]
        })})`,
        classApp.sandbox
    );
    classApp.sandbox.localStorage.setItem('ptt_seeded_v1_' + classUserId, '1');

    classEl('user-class-select').value = 'D1A';
    classApp.sandbox.userClassSubmit();
    const classSaved = await waitFor(() => {
        const row = api.state.users.find(u => u.username === 'student3@example.com');
        return row && row.class_name === 'D1A';
    }, 5000);
    check('班別已寫入 D1', classSaved, api.state.users.find(u => u.username === 'student3@example.com'));
    check('本地快取同步更新', vm.runInContext('userClassCurrent()', classApp.sandbox) === 'D1A');
    check('切班時已清空舊 API 課表快取',
        vm.runInContext(`DB.readStored(${JSON.stringify(classApiScheduleName)})`, classApp.sandbox) === null &&
        classApp.sandbox.localStorage.getItem('ptt_seeded_v1_' + classUserId) === null);
    check('儲存後面板自動關閉', classEl('user-class-overlay').classList.contains('active') === false);
    check('已有班別不再自動提示', classApp.sandbox.userClassMaybePrompt() === false);

    // 月曆：帶 ?class=D1A → 只取全校 + D1A
    api.state.global_events.push(
        { id: 'ev-school', type: 'event', title: '全校活動', date: '2026-12-01', end_date: null, target_class: null, created_by: 'x', created_at: '' },
        { id: 'ev-a', type: 'exam', title: 'D1A 測驗', date: '2026-12-02', end_date: null, target_class: 'D1A', created_by: 'x', created_at: '' },
        { id: 'ev-b', type: 'exam', title: 'D1B 測驗', date: '2026-12-03', end_date: null, target_class: 'D1B', created_by: 'x', created_at: '' }
    );
    await classApp.sandbox.calendarRefreshGlobalEvents();
    const classTitles = vm.runInContext('calendarGlobalEvents.map(e => e.title)', classApp.sandbox);
    check('月曆只顯示全校 + 自己班別的事件',
        classTitles.indexOf('全校活動') !== -1 &&
        classTitles.indexOf('D1A 測驗') !== -1 &&
        classTitles.indexOf('D1B 測驗') === -1, classTitles);

    // ---------- 9b. 月曆回退策略：API 失敗 ≠ 顯示示範事件 ----------
    // 用連唔到的 API 位址模擬後端失效，驗證前端唔會靜靜地回退成 demo-data.js 的示範事件。
    const offlineApp = createSandbox('http://127.0.0.1:1');
    const offlineErrors = [];
    const offlineConsole = offlineApp.sandbox.console;
    offlineApp.sandbox.console = {
        log: offlineConsole.log.bind(offlineConsole),
        warn: offlineConsole.warn.bind(offlineConsole),
        error: (...args) => offlineErrors.push(args.map(String).join(' '))
    };
    offlineApp.load('scripts/modules/calendar/calendar.js');
    await offlineApp.sandbox.initCalendar();
    check('enableDemoEvents 預設關閉：API 失敗時不會載入示範事件',
        vm.runInContext('calendarEvents.length', offlineApp.sandbox) === 0,
        vm.runInContext('calendarEvents.length', offlineApp.sandbox));
    check('API 失敗時全局事件為空（唔會用示範資料頂替）',
        vm.runInContext('calendarGlobalEvents.length', offlineApp.sandbox) === 0);
    check('API 失敗會印出明確的 Console 錯誤',
        offlineErrors.some(line => line.indexOf('無法載入全局事件，請檢查後端 API') !== -1), offlineErrors);
    check('API 失敗時顯示離線模式提示，但不載入示範事件',
        offlineApp.sandbox.document.getElementById('calendar-demo-notice').hidden === false &&
        /離線模式/.test(offlineApp.sandbox.document.getElementById('calendar-demo-notice').textContent));

    // 打開示範開關：未登入訪客可以見到示範事件，但必須有 UI 提示
    const guestDemoApp = createSandbox('http://127.0.0.1:1');
    guestDemoApp.sandbox.APP_CONFIG.enableDemoEvents = true;
    guestDemoApp.load('scripts/modules/calendar/calendar.js');
    await guestDemoApp.sandbox.initCalendar();
    check('開啟示範開關後，未登入訪客可見示範事件',
        vm.runInContext('calendarEvents.length', guestDemoApp.sandbox) > 0);
    check('訪客顯示示範資料時，UI 提示會出現',
        guestDemoApp.sandbox.document.getElementById('calendar-demo-notice').hidden === false);

    // 已登入用戶：即使示範開關打開，都只可以睇 D1 的真實事件
    const loggedDemoApp = createSandbox('http://127.0.0.1:1');
    loggedDemoApp.sandbox.APP_CONFIG.enableDemoEvents = true;
    loggedDemoApp.sandbox.apiSetSession('fake-token', { id: 'u-demo', username: 'demo-user' });
    loggedDemoApp.load('scripts/modules/calendar/calendar.js');
    await loggedDemoApp.sandbox.initCalendar();
    check('已登入用戶即使開啟示範開關也不會顯示示範事件',
        vm.runInContext('calendarEvents.length', loggedDemoApp.sandbox) === 0);

    // ---------- 9c. 班級選擇：自訂下拉選單（唔再用原生 <select>） ----------
    const pickerApp = createSandbox(api.url);
    pickerApp.load('scripts/modules/profile/profile.js');
    pickerApp.load('scripts/modules/guestclass/guestclass.js');
    const pickerEl = id => pickerApp.sandbox.document.getElementById(id);

    pickerApp.sandbox.initGuestClass();
    pickerApp.sandbox.guestClassRenderOptions();

    // index.html：兩個班級選擇器都唔可以再用原生 <select>
    const indexHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
    check('班級選擇器唔再使用原生 <select>（index.html）',
        !/<select[^>]*id="guest-class-select"/.test(indexHtml) &&
        !/<select[^>]*id="user-class-select"/.test(indexHtml) &&
        /<input[^>]*id="guest-class-select"/.test(indexHtml) &&
        /<input[^>]*id="user-class-select"/.test(indexHtml));
    check('自訂選單有渲染所有班級選項',
        pickerEl('guest-class-menu').innerHTML.indexOf('data-dropdown-value="初二正"') !== -1 &&
        pickerEl('guest-class-menu').innerHTML.indexOf('role="option"') !== -1,
        pickerEl('guest-class-menu').innerHTML.slice(0, 160));
    check('觸發按鈕顯示目前班級（訪客預設）',
        pickerEl('guest-class-value').textContent === '初二正',
        pickerEl('guest-class-value').textContent);
    check('下拉選單預設收起（aria-expanded = false）',
        pickerEl('guest-class-trigger').getAttribute('aria-expanded') === 'false');

    pickerApp.sandbox.dropdownOpen('guest-class-picker');
    check('展開後 aria-expanded = true，且隱藏 input 同步選取值',
        pickerEl('guest-class-trigger').getAttribute('aria-expanded') === 'true' &&
        pickerEl('guest-class-select').value === '初二正');
    pickerApp.sandbox.dropdownSelect('guest-class-picker', '初二望');
    check('揀選後：清單收起、隱藏 input 與按鈕文字同步更新',
        pickerEl('guest-class-trigger').getAttribute('aria-expanded') === 'false' &&
        pickerEl('guest-class-select').value === '初二望' &&
        pickerEl('guest-class-value').textContent === '初二望',
        pickerEl('guest-class-value').textContent);

    // ---------- 9d. 每日課表：今天 / 明天 切換（日期 ↔ 課表必須對得上） ----------
    const dayApp = createSandbox(api.url);
    dayApp.load('scripts/main.js');
    const dayEl = id => dayApp.sandbox.document.getElementById(id);
    const weekNames = ['日', '一', '二', '三', '四', '五', '六'];

    // 每日唔同科目：切換日子之後課表一定要換內容
    vm.runInContext(`scheduleData = {
        1: [{ period: 1, subject: '週一專屬科', teacher: '周一師', start: '08:05', end: '08:50' }],
        2: [{ period: 1, subject: '週二專屬科', teacher: '周二師', start: '08:05', end: '08:50' }],
        3: [{ period: 1, subject: '週三專屬科', teacher: '周三師', start: '08:05', end: '08:50' }],
        4: [{ period: 1, subject: '週四專屬科', teacher: '周四師', start: '08:05', end: '08:50' }],
        5: [{ period: 1, subject: '週五專屬科', teacher: '周五師', start: '08:05', end: '08:50' }],
        6: [{ period: 1, subject: '週六專屬科', teacher: '周六師', start: '08:05', end: '08:50' }]
    }; holidaysData = [];`, dayApp.sandbox);

    const localKey = date => date.getFullYear() + '-' +
        String(date.getMonth() + 1).padStart(2, '0') + '-' +
        String(date.getDate()).padStart(2, '0');
    const subjectOf = date => weekNames[date.getDay()] === '日'
        ? '這天沒有課堂'
        : '週' + weekNames[date.getDay()] + '專屬科';

    const today = new Date();
    const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);

    dayApp.sandbox.scheduleSelectToday();
    check('按「今天」→ 選取日期＝今天',
        vm.runInContext('scheduleDateKey(getScheduleSelectedDate())', dayApp.sandbox) === localKey(today),
        vm.runInContext('scheduleDateKey(getScheduleSelectedDate())', dayApp.sandbox));
    check('按「今天」→ 標題＝是日課表',
        dayEl('schedule-title-text').textContent === '是日課表',
        dayEl('schedule-title-text').textContent);
    check('按「今天」→ 課表內容＝今天的課',
        dayEl('schedule-list-container').innerHTML.indexOf(subjectOf(today)) !== -1,
        dayEl('schedule-list-container').innerHTML.slice(0, 160));

    dayApp.sandbox.scheduleSelectTomorrow();
    check('按「明天」→ 選取日期＝明天',
        vm.runInContext('scheduleDateKey(getScheduleSelectedDate())', dayApp.sandbox) === localKey(tomorrow),
        vm.runInContext('scheduleDateKey(getScheduleSelectedDate())', dayApp.sandbox));
    check('按「明天」→ 標題＝明日課表',
        dayEl('schedule-title-text').textContent === '明日課表',
        dayEl('schedule-title-text').textContent);
    check('按「明天」→ 課表內容＝明天的課',
        dayEl('schedule-list-container').innerHTML.indexOf(subjectOf(tomorrow)) !== -1,
        dayEl('schedule-list-container').innerHTML.slice(0, 160));
    check('今天／明天係兩個唔同日子（日期文字同步）',
        localKey(today) !== localKey(tomorrow) &&
        dayEl('schedule-date-text').textContent.indexOf(
            (tomorrow.getMonth() + 1) + '月' + tomorrow.getDate() + '日') !== -1,
        dayEl('schedule-date-text').textContent);

    // ---------- 9e. 訪客未揀班級：預設班級必須有明確提示 ----------
    const hintApp = createSandbox(api.url);
    hintApp.load('scripts/modules/profile/profile.js');
    hintApp.load('scripts/modules/guestclass/guestclass.js');
    hintApp.load('scripts/main.js');
    const hintEl = id => hintApp.sandbox.document.getElementById(id);

    check('訪客未揀班級（ptt_guest_class 為空）', hintApp.sandbox.guestClassGet() === '');
    await hintApp.sandbox.applyGuestClassSchedule();
    check('正常網絡下空模板顯示無資料提示與兜底班級',
        hintEl('schedule-notice').classList.contains('is-on') &&
        hintEl('schedule-notice-text').textContent.indexOf('暫無資料') !== -1 &&
        hintEl('schedule-notice-text').textContent.indexOf('離線模式') === -1 &&
        vm.runInContext('currentScheduleClassName', hintApp.sandbox) === '初二正',
        hintEl('schedule-notice-text').textContent);
    hintApp.sandbox.renderSchedule();
    check('每日課表頁顯示目前班級（訪客預設）',
        hintEl('schedule-class-chip').hidden === false &&
        hintEl('schedule-class-chip').textContent.indexOf('訪客預設') !== -1,
        hintEl('schedule-class-chip').textContent);

    // ---------- 9f. 今天 / 明天 切換唔可以令課表跳動 ----------
    const animApp = createSandbox(api.url);
    animApp.load('scripts/main.js');
    const animEl = id => animApp.sandbox.document.getElementById(id);
    vm.runInContext(`scheduleData = {
        1: [{ period: 1, subject: '週一科', teacher: '甲', start: '08:05', end: '08:50' }],
        2: [{ period: 1, subject: '週二科', teacher: '乙', start: '08:05', end: '08:50' }]
    }; holidaysData = [];`, animApp.sandbox);
    // 用 spy 代替真嘅 animateCardsIn（沙盒冇 CSS 引擎，只驗證「有冇被叫」）
    vm.runInContext(
        'window.__animCount = 0; animateCardsIn = () => { window.__animCount += 1; };',
        animApp.sandbox);
    vm.runInContext("currentTab = 'page-schedule'", animApp.sandbox);

    animApp.sandbox.scheduleSelectToday();
    const animAfterFirst = vm.runInContext('window.__animCount', animApp.sandbox);
    animApp.sandbox.scheduleSelectTomorrow();
    animApp.sandbox.scheduleSelectToday();
    const animAfterMore = vm.runInContext('window.__animCount', animApp.sandbox);
    check('卡片入場動畫唔會喺切換今天 / 明天時重播',
        animAfterFirst <= 1 && animAfterMore === animAfterFirst,
        { first: animAfterFirst, more: animAfterMore });
    check('重繪後加上 .is-static（停用 CSS cardFadeIn，避免卡片再次由下往上彈）',
        animEl('schedule-list-container').classList.contains('is-static') === true);

    const scheduleCss = fs.readFileSync(path.join(repoRoot, 'styles/pages/schedule.css'), 'utf8');
    const chipRule = /\.schedule-chip\s*\{([^}]*)\}/.exec(scheduleCss);
    const chipActive = /\.schedule-chip:active\s*\{([^}]*)\}/.exec(scheduleCss);
    check('今天 / 明天 chip 有固定高度＋border-box（唔會因選中而改變尺寸）',
        !!chipRule && /height:\s*29px/.test(chipRule[1]) && /min-height:\s*29px/.test(chipRule[1]) &&
        /box-sizing:\s*border-box/.test(chipRule[1]));
    check('今天 / 明天 chip 嘅按下狀態唔會改變尺寸（唔用 transform / scale）',
        !chipActive || !/transform|scale/.test(chipActive[1]));
    check('chip 嘅 transition 只作用於非佈局屬性',
        !!chipRule && !/transition:[^;]*\b(transform|width|height|padding|margin)\b/.test(chipRule[1]) &&
        /transition:\s*background-color/.test(chipRule[1]));
    const animCss = fs.readFileSync(path.join(repoRoot, 'styles/components/animations.css'), 'utf8');
    check('animations.css 有 .schedule-list.is-static 停用卡片入場動畫',
        /\.schedule-list\.is-static\s+\.class-card/.test(animCss));

    // ---------- 10. 週覽：手機版老師簡稱（全名／簡稱同時輸出，由 CSS 切換） ----------
    const weeklyApp = createSandbox(api.url);
    weeklyApp.load('scripts/modules/weekly/weekly.js');
    weeklyApp.sandbox.scheduleData = {
        1: [
            { period: 1, start: '08:05', end: '08:50', subject: '中文', teacher: '陳老師' },
            { period: 2, start: '09:00', end: '09:40', subject: '綜合科學', teacher: '教師04/教師22' }
        ]
    };
    weeklyApp.sandbox.renderWeeklyGrid();
    const weeklyHtml = weeklyApp.sandbox.document.getElementById('weekly-grid-container').innerHTML;
    check('週覽輸出完整老師姓名',
        weeklyHtml.indexOf('>陳老師</span>') !== -1 &&
        weeklyHtml.indexOf('>教師04</span>') !== -1 &&
        weeklyHtml.indexOf('>教師22</span>') !== -1);
    check('週覽不再輸出首字簡稱', weeklyHtml.indexOf('teacher-name__short') === -1);
    check('簡稱保留 data-teacher 供點擊查課表',
        weeklyHtml.indexOf('data-teacher="教師04"') !== -1);
    check('多位老師不再輸出同一行分隔號',
        weeklyHtml.indexOf('teacher-sep') === -1, weeklyHtml);
    check('科目名照常輸出', weeklyHtml.indexOf('綜合科學') !== -1);
    check('左側時間欄顯示固定作息時間',
        weeklyHtml.indexOf('08:05-08:50') !== -1 &&
        weeklyHtml.indexOf('14:15-14:55') !== -1,
        weeklyHtml);
    const period5Index = weeklyHtml.indexOf('data-period="5"');
    const lunchIndex = weeklyHtml.indexOf('lunch-break-row');
    const period6Index = weeklyHtml.indexOf('data-period="6"');
    check('午休分隔行位於第 5 與第 6 節之間',
        period5Index !== -1 && lunchIndex !== -1 && period6Index !== -1 &&
        period5Index < lunchIndex && lunchIndex < period6Index &&
        weeklyHtml.indexOf('colspan="7"') !== -1 &&
        weeklyHtml.indexOf('lunch-break-pill') !== -1,
        weeklyHtml);
    vm.runInContext('weeklyTodayDay = () => 3', weeklyApp.sandbox);
    weeklyApp.sandbox.renderWeeklyGrid();
    const weeklyTodayHtml = weeklyApp.sandbox.document.getElementById('weekly-grid-container').innerHTML;
    check('週覽今天表頭已標記',
        weeklyTodayHtml.indexOf('data-day="3" class="weekly-day-head is-today"') !== -1,
        weeklyTodayHtml);
    check('週覽今天欄的每個節次都已標記',
        (weeklyTodayHtml.match(/is-today/g) || []).length === 8,
        (weeklyTodayHtml.match(/is-today/g) || []).length);
    const originalWeeklyTodayDay = weeklyApp.sandbox.weeklyTodayDay;
    weeklyApp.sandbox.weeklyTodayDay = () => { throw new Error('模擬週覽渲染錯誤'); };
    weeklyApp.sandbox.renderWeeklyGrid();
    check('週覽渲染拋錯時顯示優雅空狀態',
        /暫時無法載入資料，請檢查網絡/.test(
            weeklyApp.sandbox.document.getElementById('weekly-grid-container').innerHTML
        ));
    weeklyApp.sandbox.weeklyTodayDay = originalWeeklyTodayDay;

    const renderGuardApp = createSandbox(api.url);
    renderGuardApp.load('scripts/modules/calendar/calendar.js');
    renderGuardApp.load('scripts/modules/holidays/holidays.js');
    renderGuardApp.sandbox.calendarDayEvents = () => {
        throw new Error('模擬月曆渲染錯誤');
    };
    renderGuardApp.sandbox.renderCalendar();
    check('月曆渲染拋錯時顯示優雅空狀態',
        /暫時無法載入資料，請檢查網絡/.test(
            renderGuardApp.sandbox.document.getElementById('calendar-grid').innerHTML
        ));
    renderGuardApp.sandbox.loadHolidaysFromApi = async () => {
        throw new Error('模擬假期 API 失敗');
    };
    await renderGuardApp.sandbox.renderHolidays();
    check('假期 API 失敗時顯示優雅空狀態',
        /目前沒有可顯示的假期資料/.test(
            renderGuardApp.sandbox.document.getElementById('holidays-container').innerHTML
        ));

    // ---------- 10b. 週覽維持「課程總覽」；詳情卡只服務「今天 / 明天」 ----------
    // ① 週覽：點科目名 → 課程總覽（唔再彈詳情卡）
    const weeklySrc = fs.readFileSync(path.join(repoRoot, 'scripts/modules/weekly/weekly.js'), 'utf8');
    check('週覽：點科目名仍然開「課程總覽」',
        /closest\('\.subject-title'\)[\s\S]{0,120}openSubjectScheduleModal\(/.test(weeklySrc));
    check('週覽：已經冇「課堂詳情卡」綁定／函式',
        weeklySrc.indexOf('openCellDetailModal') === -1 &&
        weeklySrc.indexOf('weeklyCellDetailHtml') === -1 &&
        weeklySrc.indexOf('課程總覽') !== -1);
    check('週覽：老師名 → 全級總課表（功能保留）',
        /closest\('\.teacher-name'\)[\s\S]{0,600}showTeacherGlobalSchedule\(/.test(weeklySrc));

    // 登入用戶嘅個人雲端課表（schedule:api:<userId>）唔可以混入全級總課表。
    const globalApp = createSandbox(api.url);
    globalApp.load('scripts/modules/weekly/weekly.js');
    const apiUserId = '11111111-2222-4333-8444-555555555555';
    vm.runInContext(`
        DB.setMemory('classes', DEMO_DATA.classes);
        dbRegisterAllSchedules(DB.get('classes'));
        dbRegisterApiSchedule(${JSON.stringify(apiUserId)});
        currentScheduleName = ${JSON.stringify('schedule:api:' + apiUserId)};
        scheduleData = { 1: [{ period: 1, start: '', end: '', subject: '英文', teacher: '教師01', room: '' }] };
        DB.setMemory(currentScheduleName, scheduleData);
    `, globalApp.sandbox);
    const globalTargets = globalApp.sandbox.weeklyGlobalClassTargets();
    const globalTargetIds = globalTargets.map(target => target.classId);
    const expectedClassIds = vm.runInContext(
        'DEMO_DATA.classes.classes.map(cls => cls.id)', globalApp.sandbox);
    check('全級總課表只包含六個正式班級',
        globalTargets.length === expectedClassIds.length &&
        expectedClassIds.every(id => globalTargetIds.indexOf(id) !== -1),
        globalTargets);
    check('全級總課表排除個人雲端課表（唔會再出現 api:...）',
        globalTargets.every(target =>
            String(target.classId || '').indexOf('api:') !== 0 &&
            String(target.collection || '').indexOf('schedule:api:') !== 0 &&
            String(target.className || '').indexOf('雲端課表') === -1),
        globalTargets);
    vm.runInContext(`
        currentScheduleName = 'schedule:junior2-zheng';
        scheduleData = { 1: [{ period: 1, start: '', end: '', subject: '中文', teacher: '教師32', room: '' }] };
    `, globalApp.sandbox);
    const realClassTargets = globalApp.sandbox.weeklyGlobalClassTargets();
    check('真實目前班級仍然排全級總課表第一位',
        realClassTargets[0] && realClassTargets[0].classId === 'junior2-zheng', realClassTargets);

    // ② 今日 / 明日：點課堂卡 → 課堂詳情卡（＋備註）
    const detailApp = createSandbox(api.url);
    detailApp.load('scripts/modules/weekly/weekly.js');
    detailApp.load('scripts/main.js');
    const cardHtml = detailApp.sandbox.scheduleDetailCardHtml(
        { period: 1, subject: '中文2', teacher: '教師06', start: '08:05', end: '08:50', note: '小測第 3 課' }, 1, 1);
    check('詳情卡：第X節＋科目（大字）',
        cardHtml.indexOf('第1節') !== -1 && cardHtml.indexOf('中文2') !== -1, cardHtml.slice(0, 160));
    check('詳情卡：副標題顯示老師', cardHtml.indexOf('教師06') !== -1);
    check('詳情卡：顯示上課時間 08:05 ~ 08:50', cardHtml.indexOf('08:05 ~ 08:50') !== -1);
    check('詳情卡：屬性列表有 科目 / 老師 / 時間 / 備註',
        ['科目', '老師', '時間', '備註'].every(label => cardHtml.indexOf('>' + label + '<') !== -1));
    check('詳情卡：有備註時顯示備註內容', cardHtml.indexOf('小測第 3 課') !== -1);

    const noNoteHtml = detailApp.sandbox.scheduleDetailCardHtml(
        { period: 2, subject: '數學', teacher: '', start: '', end: '' }, 1, 2);
    check('詳情卡：冇備註 → 顯示「無」', noNoteHtml.indexOf('>無<') !== -1, noNoteHtml.slice(0, 160));
    check('詳情卡：冇 start/end → 用固定作息時間補上（09:00 ~ 09:40）',
        noNoteHtml.indexOf('09:00 ~ 09:40') !== -1);

    // ③ 每日課表嘅課堂卡要帶 data-day / data-period，點擊事件綁喺容器
    vm.runInContext(`scheduleData = {
        1: [{ period: 1, subject: '中文', teacher: '甲', start: '08:05', end: '08:50', note: '小測' }]
    }; holidaysData = []; currentTab = 'page-schedule';`, detailApp.sandbox);
    // ⚠ 一定要用沙盒 realm 嘅 Date：跨 realm 嘅 Date 過唔到 `arg instanceof Date`
    const mondayInSandbox = vm.runInContext('new Date(2026, 9, 12)', detailApp.sandbox);   // 2026-10-12 係週一
    detailApp.sandbox.renderSchedule(mondayInSandbox);
    const dayHtml = detailApp.sandbox.document.getElementById('schedule-list-container').innerHTML;
    check('每日課表嘅課堂卡帶 data-day / data-period',
        dayHtml.indexOf('data-day="1"') !== -1 && dayHtml.indexOf('data-period="1"') !== -1, dayHtml.slice(0, 200));
    const detailAppSrc = fs.readFileSync(path.join(repoRoot, 'scripts/main.js'), 'utf8');
    check('每日課表：點課堂卡會開課堂詳情卡（事件代理）',
        /bindScheduleListEvents\(\)/.test(detailAppSrc) &&
        /closest\('\.class-card\[data-day\]\[data-period\]'\)[\s\S]{0,160}openClassDetailCard\(/.test(detailAppSrc));
    check('每日課表：空堂 / 假期卡唔會有 data-period（唔會誤開詳情卡）',
        detailApp.sandbox.scheduleDetailEntry(1, 5) === null);

    const mappedEntry = JSON.parse(vm.runInContext(
        "JSON.stringify(dbScheduleFromApiEntries([{ day_of_week: 1, period: 1, subject: '中文2', " +
        "teacher: '鄭', start_time: '08:05', end_time: '08:50', note: '小測第 3 課' }])[1][0])",
        detailApp.sandbox));
    check('D1 嘅 note / start_time / end_time 會帶入 scheduleData',
        mappedEntry.note === '小測第 3 課' && mappedEntry.start === '08:05' && mappedEntry.end === '08:50',
        mappedEntry);

    const adminSrc = fs.readFileSync(path.join(repoRoot, 'scripts/modules/admin/admin.js'), 'utf8');
    check('管理後台單格編輯器有「備註」欄位（輸入＋讀寫）',
        /id="admin-cell-note"/.test(indexHtml) &&
        adminSrc.indexOf("'admin-cell-note'") !== -1 &&
        /note: cell\.note \|\| null/.test(adminSrc));

    // ---------- 10c. 切換今天 / 明天唔可以令文件高度縮水（唔可以「跳一下」） ----------
    const jumpApp = createSandbox(api.url);
    jumpApp.load('scripts/modules/weekly/weekly.js');
    jumpApp.load('scripts/main.js');
    vm.runInContext(`scheduleData = {
        1: [1,2,3,4,5,6,7].map(p => ({ period: p, subject: '科' + p, teacher: '師', start: '', end: '' })),
        2: [1,2,3].map(p => ({ period: p, subject: '科' + p, teacher: '師', start: '', end: '' }))
    }; holidaysData = []; currentTab = 'page-schedule';
    currentScheduleName = 'schedule:junior2-zheng';`, jumpApp.sandbox);

    const jumpList = jumpApp.sandbox.document.getElementById('schedule-list-container');
    let fakeListHeight = 720;                 // 模擬「7 節日」量到 720px
    jumpList.getBoundingClientRect = () => ({ height: fakeListHeight, top: 0, left: 0, right: 0, bottom: fakeListHeight, width: 400 });
    const mondayDate = vm.runInContext('new Date(2026, 9, 12)', jumpApp.sandbox);   // 週一（7 節）
    const tuesdayDate = vm.runInContext('new Date(2026, 9, 13)', jumpApp.sandbox);  // 週二（3 節）

    jumpApp.sandbox.renderSchedule(mondayDate);
    check('7 節日：清單鎖住實測高度', jumpList.style.minHeight === '720px', jumpList.style.minHeight);

    fakeListHeight = 310;                      // 模擬「3 節日」內容較矮
    jumpApp.sandbox.renderSchedule(tuesdayDate);
    check('切去較少課節嘅日子：清單最小高度唔會縮水（文件高度保持不變）',
        jumpList.style.minHeight === '720px', jumpList.style.minHeight);

    fakeListHeight = 800;                      // 遇到更高嘅一日
    jumpApp.sandbox.renderSchedule(mondayDate);
    check('遇到更高嘅一日會更新最小高度', jumpList.style.minHeight === '800px', jumpList.style.minHeight);

    vm.runInContext("currentScheduleName = 'schedule:junior2-wang'", jumpApp.sandbox);
    fakeListHeight = 500;
    jumpApp.sandbox.renderSchedule(mondayDate);
    check('換班級後重新量度最小高度', jumpList.style.minHeight === '500px', jumpList.style.minHeight);

    const mainSrc = fs.readFileSync(path.join(repoRoot, 'scripts/main.js'), 'utf8');
    check('課表頁按鈕列有固定高度（唔會因選中而變高）',
        /\.schedule-datebar\s*\{[^}]*min-height:\s*29px/s.test(
            fs.readFileSync(path.join(repoRoot, 'styles/pages/schedule.css'), 'utf8')));

    let subjectModalHtml = '';
    weeklyApp.sandbox.openWeeklyModal = html => { subjectModalHtml = html; };
    weeklyApp.sandbox.scheduleData = {
        1: [{ period: 1, start: '', end: '', subject: '中文', teacher: '陳老師', room: 'A101' }],
        2: [{ period: 1, start: '', end: '', subject: '中文', teacher: '', room: '' }],
        3: [{ period: 1, start: '', end: '', subject: '中文', teacher: '教師11、教師12', room: '' }]
    };
    weeklyApp.sandbox.openSubjectScheduleModal('中文');
    check('科目總覽有教室時顯示教室', subjectModalHtml.indexOf('教室：A101') !== -1, subjectModalHtml);
    check('科目總覽無教室的課不輸出教室列',
        (subjectModalHtml.match(/info-modal-item-room/g) || []).length === 1, subjectModalHtml);
    check('科目總覽缺少時間時不輸出 ~ 佔位',
        subjectModalHtml.indexOf('~') === -1, subjectModalHtml);
    check('科目總覽無老師時不輸出 — 佔位',
        subjectModalHtml.indexOf('—') === -1, subjectModalHtml);
    check('課程總覽多位老師分行顯示',
        (subjectModalHtml.match(/info-modal-item-subject/g) || []).length === 3 &&
        subjectModalHtml.indexOf('>教師11</div>') !== -1 &&
        subjectModalHtml.indexOf('>教師12</div>') !== -1 &&
        subjectModalHtml.indexOf('教師112') === -1,
        subjectModalHtml);

    // ---------- 10-1. 關於我們：AI 開發工具位於致敬標語之前 ----------
    const aboutApp = createSandbox(api.url);
    aboutApp.load('scripts/modules/profile/profile-content.js');
    aboutApp.load('scripts/modules/profile/profile.js');
    const aboutHtml = aboutApp.sandbox.profileDetailAboutHtml();
    const aiToolsIndex = aboutHtml.indexOf('AI 開發工具');
    const deepSeekIndex = aboutHtml.indexOf('>DeepSeek</span>');
    const codexIndex = aboutHtml.indexOf('>Codex</span>');
    check('關於我們包含 AI 開發工具標題', aiToolsIndex !== -1, aboutHtml);
    check('關於我們並排顯示 DeepSeek 與 Codex',
        deepSeekIndex !== -1 && codexIndex !== -1 && aiToolsIndex < deepSeekIndex && deepSeekIndex < codexIndex,
        aboutHtml);
    check('AI 開發工具包含品牌 Logo 與回退機制',
        aboutHtml.includes('cdn.simpleicons.org/deepseek/white') &&
        aboutHtml.includes('src="assets/images/ai/codex-transparent.webp"') &&
        (aboutHtml.match(/onerror=/g) || []).length === 2,
        aboutHtml);
    check('關於我們已移除致敬標語',
        aboutHtml.indexOf('detail-tribute') === -1,
        aboutHtml);

    check('邀請連結移除 query 參數',
        aboutApp.sandbox.profileInviteUrl() === 'https://pcmstimetable.com',
        aboutApp.sandbox.profileInviteUrl());
    let copiedInvite = '';
    aboutApp.sandbox.navigator = {
        clipboard: {
            writeText: async value => { copiedInvite = value; }
        }
    };
    aboutApp.sandbox.isSecureContext = true;
    await aboutApp.sandbox.profileCopyInvite();
    check('複製邀請內容包含完整文案與純網址',
        copiedInvite === '我正在使用「我的課表」來管理我的課表和考試，邀請你也來試試！👉 https://pcmstimetable.com',
        copiedInvite);
    check('顯示與偏好子頁標題已更新',
        vm.runInContext('PROFILE_DETAIL_PAGES.privacy.title', aboutApp.sandbox) === '顯示與偏好');
    const startupHtml = aboutApp.sandbox.profileDetailStartupHtml();
    check('預設啟動頁包含底部導航選項',
        startupHtml.indexOf('>課表<') !== -1 &&
        startupHtml.indexOf('課表（週覽）') === -1 &&
        startupHtml.indexOf('倒數') !== -1 &&
        startupHtml.indexOf('假期') !== -1 &&
        startupHtml.indexOf('月曆') !== -1,
        startupHtml);
    check('未設定時預設啟動頁為週覽',
        aboutApp.sandbox.defaultTabPreference() === 'weekly' &&
        aboutApp.sandbox.defaultTabPageId() === 'page-weekly');
    aboutApp.sandbox.profileSetDefaultTab('countdown');
    check('預設啟動頁偏好可保存',
        aboutApp.sandbox.localStorage.getItem('ptt_default_tab') === 'countdown' &&
        aboutApp.sandbox.defaultTabPageId() === 'page-realtime');
    check('App 版本統一為 Beta 1.0.0',
        aboutApp.sandbox.profileAppVersion() === 'Beta 1.0.0' &&
        aboutHtml.includes('版本 Beta 1.0.0'),
        aboutApp.sandbox.profileAppVersion());
    const legalHtml = aboutApp.sandbox.profileDetailLegalHtml();
    check('法律與隱私頁包含四個 Tab',
        (legalHtml.match(/class="legal-tab"/g) || []).length === 4 &&
        (legalHtml.match(/class="legal-panel"/g) || []).length === 4,
        legalHtml);
    check('法律與隱私內容符合目前服務情況',
        legalHtml.includes('PBKDF2') &&
        legalHtml.includes('Cloudflare D1') &&
        legalHtml.includes('Resend') &&
        legalHtml.includes('Open-Meteo') &&
        legalHtml.includes('並非任何學校或政府機關的正式公告') &&
        legalHtml.includes('署名為 PCMSTimetable') &&
        !legalHtml.includes('pcmstimetable'),
        legalHtml);
    check('法律與隱私已移除舊獨立頁面',
        vm.runInContext("Object.keys(PROFILE_DETAIL_PAGES).filter(key => key.indexOf('doc-') === 0).length", aboutApp.sandbox) === 0 &&
        !legalHtml.includes('RayCheungCheung'),
        legalHtml);
    const faqHtml = aboutApp.sandbox.profileDetailFaqHtml();
    check('常見問題包含搜尋框與無結果提示',
        faqHtml.includes('id="faq-search-input"') &&
        faqHtml.includes('placeholder="搜尋問題..."') &&
        faqHtml.includes('id="faq-empty"'),
        faqHtml);
    check('常見問題已擴充至 13 條',
        (faqHtml.match(/data-faq-item/g) || []).length === 13 &&
        faqHtml.includes('為什麼收不到驗證碼？') &&
        faqHtml.includes('如何登出帳號？') &&
        faqHtml.includes('天氣和暴雨警告的資料來自哪裡？') &&
        faqHtml.includes('為什麼沒有「老師拖堂排行榜」了？') &&
        faqHtml.includes('如何把 App 安裝到手機桌面？') &&
        faqHtml.includes('忘記密碼怎麼辦？'),
        faqHtml);

    // ---------- 11. 管理員「課表調整」：改班級課表 → 學生自動同步 ----------
    const ttApp = createSandbox(api.url);
    const ttEl = id => ttApp.sandbox.document.getElementById(id);

    // profile.js 未載入，直接提供班級清單（真實情況由 demo-data 的 classes 提供）
    ttApp.sandbox.demoGetClassList = () => ([
        { id: 'demo-a', name: '示範一班', code: 'D1A' },
        { id: 'demo-b', name: '示範二班', code: 'D1B' }
    ]);
    ttApp.sandbox.demoClassCode = cls => String(cls && cls.code ? cls.code : '').trim().toUpperCase();

    const ttAdminReg = await registerAccount(ttApp, {
        username: 'ttadmin@example.com',
        password: 'demo12345',
        displayName: '課表管理員'
    });
    ttApp.sandbox.apiSetSession(ttAdminReg.token, ttAdminReg.user);
    api.state.users.find(u => u.username === 'ttadmin@example.com').role = 'admin';
    await ttApp.sandbox.apiRequest('/api/me').then(payload => ttApp.sandbox.apiUpdateUser(payload.user));

    ttApp.load('scripts/modules/admin/admin.js');
    ttApp.sandbox.initAdmin();
    ttApp.sandbox.adminOpenPanel();
    check('管理後台有三個分頁',
        !!ttEl('admin-tab-events') &&
        !!ttEl('admin-tab-timetable') &&
        !!ttEl('admin-tab-feedback'));
    check('預設停在活動管理', ttEl('admin-pane-events').classList.contains('is-on') &&
        ttEl('admin-pane-timetable').classList.contains('is-on') === false &&
        ttEl('admin-pane-feedback').classList.contains('is-on') === false);

    ttApp.sandbox.adminSetTab('timetable');
    check('切換到課表調整', ttEl('admin-pane-timetable').classList.contains('is-on'));
    check('班級下拉由 demo 班級清單產生', ttEl('admin-tt-class').value === 'D1A');

    const prefilled = await waitFor(() => vm.runInContext('Object.keys(adminTimetableCells).length', ttApp.sandbox) > 0, 5000);
    check('未有模板時以示範課表作起點', prefilled,
        vm.runInContext('Object.keys(adminTimetableCells).length', ttApp.sandbox));
    check('提示文字說明載入了示範課表',
        /示範課表作起點/.test(ttEl('admin-tt-hint').textContent), ttEl('admin-tt-hint').textContent);
    check('網格已渲染格子', /admin-tt-cell/.test(ttEl('admin-tt-grid').innerHTML));
    check('格子顯示科目與老師',
        ttEl('admin-tt-grid').innerHTML.indexOf('留空課程') !== -1 &&
        ttEl('admin-tt-grid').innerHTML.indexOf('教師01') !== -1);

    // 點擊格子 → 編輯 → 確定
    ttApp.sandbox.adminOpenCellEditor(1, 1);
    check('點擊格子彈出編輯框', ttEl('admin-cell-overlay').classList.contains('active'));
    check('編輯框預填原有科目', ttEl('admin-cell-subject').value === '留空課程', ttEl('admin-cell-subject').value);

    ttEl('admin-cell-subject').value = '數學（調動）';
    ttEl('admin-cell-teacher').value = '李老師';
    ttEl('admin-cell-room').value = 'B202';
    ttApp.sandbox.adminSaveCell();
    check('編輯框已關閉', ttEl('admin-cell-overlay').classList.contains('active') === false);
    check('格子已更新',
        vm.runInContext("adminTimetableCells['1:1'].subject", ttApp.sandbox) === '數學（調動）' &&
        vm.runInContext("adminTimetableCells['1:1'].room", ttApp.sandbox) === 'B202');

    // 儲存整班課表
    ttApp.sandbox.adminSaveClassTimetable();
    const savedToDb = await waitFor(() => api.state.class_timetables.some(r => r.class_name === 'D1A'), 5000);
    check('班級課表已寫入 D1', savedToDb, api.state.class_timetables.length);
    check('儲存成功提示', await waitFor(() => /已更新班級課表/.test(ttEl('admin-alert').textContent), 3000),
        ttEl('admin-alert').textContent);
    check('D1 內容包含調動後的科目',
        api.state.class_timetables.some(r => r.subject === '數學（調動）' && r.teacher === '李老師'),
        api.state.class_timetables.filter(r => r.class_name === 'D1A' && r.day_of_week === 1 && r.period === 1));

    // ---------- 11b. 管理員「回饋管理」：查看回饋 → 更新狀態 → 寄送回覆 ----------
    api.state.feedback.push({
        id: 'feedback-ui-bug',
        email: 'bug-reporter@example.com',
        type: 'bug',
        content: '<script>alert(1)</script>\n登入後課表顯示錯誤',
        status: 'open',
        reply_content: null,
        replied_by: null,
        replied_at: null,
        created_at: '2026-12-29T08:00:00.000Z'
    });

    check('adminSetTab 支援回饋管理', ttApp.sandbox.adminSetTab('feedback') === 'feedback');
    check('切換到回饋管理', ttEl('admin-pane-feedback').classList.contains('is-on') &&
        ttEl('admin-pane-timetable').classList.contains('is-on') === false);
    check('回饋表單預設收起', ttEl('admin-feedback-form').hidden === true);

    const feedbackListLoaded = await waitFor(() =>
        ttEl('admin-feedback-list').innerHTML.includes('bug-reporter@example.com'), 5000);
    check('回饋列表由 API 載入', feedbackListLoaded, ttEl('admin-feedback-list').innerHTML);
    const feedbackListHtml = ttEl('admin-feedback-list').innerHTML;
    check('回饋列表顯示類型、狀態與內容',
        feedbackListHtml.includes('Bug 回饋') &&
        feedbackListHtml.includes('待處理') &&
        feedbackListHtml.includes('登入後課表顯示錯誤'),
        feedbackListHtml);
    check('回饋列表已 escape 使用者內容',
        feedbackListHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;') &&
        !feedbackListHtml.includes('<script>alert(1)</script>'),
        feedbackListHtml);

    ttApp.sandbox.adminSelectFeedback('feedback-ui-bug');
    check('選取回饋後展開回覆表單',
        ttEl('admin-feedback-form').hidden === false &&
        ttEl('admin-feedback-status').value === 'open' &&
        /bug-reporter@example\.com/.test(ttEl('admin-feedback-target').textContent),
        ttEl('admin-feedback-target').textContent);

    ttEl('admin-feedback-status').value = 'fixed';
    ttEl('admin-feedback-message').value = '   ';
    ttApp.sandbox.adminSubmitFeedbackReply();
    check('空白回覆會被前端攔截',
        /請輸入回覆內容/.test(ttEl('admin-alert').textContent),
        ttEl('admin-alert').textContent);

    ttEl('admin-feedback-message').value = '已修正登入問題';
    ttApp.sandbox.adminUpdateFeedbackCount();
    check('回覆字數計數更新',
        ttEl('admin-feedback-count').textContent === '7 / 2000',
        ttEl('admin-feedback-count').textContent);

    const originalFetchForReply = globalThis.fetch;
    let adminFeedbackMail = null;
    globalThis.fetch = async (url, options) => {
        if (String(url) === 'https://api.resend.com/emails') {
            adminFeedbackMail = JSON.parse(options.body);
            return new Response(JSON.stringify({ id: 'frontend-admin-reply-test' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        return originalFetchForReply(url, options);
    };
    ttApp.sandbox.fetch = originalFetchForReply;

    try {
        ttEl('admin-feedback-message').value = '已修正登入問題 <script>alert(2)</script>\n請重新整理。';
        ttApp.sandbox.adminSubmitFeedbackReply();
        check('回覆寄送中按鈕顯示寄送中',
            ttEl('admin-feedback-submit').disabled === true &&
            ttEl('admin-feedback-submit').textContent === '寄送中…',
            ttEl('admin-feedback-submit').textContent);

        const replySent = await waitFor(() => adminFeedbackMail &&
            api.state.feedback.some(item => item.id === 'feedback-ui-bug' && item.status === 'fixed'), 5000);
        check('前端回覆送到 Worker/Resend', replySent, adminFeedbackMail);
        check('回覆寄件者使用 @pcmstimetable.com 後綴',
            adminFeedbackMail && /@pcmstimetable\.com$/.test(adminFeedbackMail.from || ''),
            adminFeedbackMail && adminFeedbackMail.from);
        check('回覆寄給回報者並 reply_to 管理員',
            adminFeedbackMail &&
            adminFeedbackMail.to === 'bug-reporter@example.com' &&
            adminFeedbackMail.reply_to === 'admin-one@example.com',
            adminFeedbackMail);
        check('回覆 HTML 已 escape 管理員訊息',
            adminFeedbackMail &&
            adminFeedbackMail.html.includes('&lt;script&gt;alert(2)&lt;/script&gt;') &&
            !adminFeedbackMail.html.includes('<script>alert(2)</script>') &&
            adminFeedbackMail.html.includes('<br>請重新整理。'),
            adminFeedbackMail);
        check('回覆成功後表單收起',
            await waitFor(() => ttEl('admin-feedback-form').hidden === true, 1000));
        check('回覆成功顯示綠色提示',
            /已寄送回覆/.test(ttEl('admin-alert').textContent),
            ttEl('admin-alert').textContent);
        const updatedFeedbackHtml = ttEl('admin-feedback-list').innerHTML;
        check('回饋列表即時更新狀態與回覆',
            updatedFeedbackHtml.includes('已修復') &&
            updatedFeedbackHtml.includes('已修正登入問題') &&
            !updatedFeedbackHtml.includes('<script>alert(2)</script>'),
            updatedFeedbackHtml);
    } finally {
        globalThis.fetch = originalFetchForReply;
        ttApp.sandbox.fetch = originalFetchForReply;
    }

    // ---------- 12. 普通學生（同班）登入後讀到調整後的課表 ----------
    const studentApp = createSandbox(api.url);
    const studentReg2 = await registerAccount(studentApp, {
        username: 'sync-student@example.com',
        password: 'demo12345',
        displayName: '同步測試生'
    });
    studentApp.sandbox.apiSetSession(studentReg2.token, studentReg2.user);
    await studentApp.sandbox.apiRequest('/api/user/class', {
        method: 'PUT',
        body: { class_name: 'D1A' }
    }).then(payload => {
        const user = studentApp.sandbox.apiCurrentUser() || {};
        studentApp.sandbox.apiUpdateUser(Object.assign({}, user, { class_name: payload.class_name }));
    });

    const studentUserId = studentApp.sandbox.apiCurrentUserId();
    const studentApiScheduleName = studentApp.sandbox.dbApiScheduleName(studentUserId);
    studentApp.sandbox.dbRegisterApiSchedule(studentUserId);
    vm.runInContext(
        `DB.set(${JSON.stringify(studentApiScheduleName)}, ${JSON.stringify({
            1: [{ period: 1, start: '', end: '', subject: '舊個人課表', teacher: '舊老師', room: '' }]
        })})`,
        studentApp.sandbox
    );

    const studentLoaded = await studentApp.sandbox.dbLoadApiSchedule(
        studentUserId, { action: 'sync-test', withMeta: true });
    const studentSchedule = studentLoaded.schedule;
    check('API 明確標示班級模板來源',
        studentLoaded.source === 'class' && studentLoaded.className === 'D1A', studentLoaded);
    check('班級模板無條件覆寫舊本機課表',
        (vm.runInContext(`DB.get(${JSON.stringify(studentApiScheduleName)})`, studentApp.sandbox)[1] || [])[0].subject === '數學（調動）',
        vm.runInContext(`DB.get(${JSON.stringify(studentApiScheduleName)})`, studentApp.sandbox));
    const mondayFirst = (studentSchedule[1] || []).find(item => item.period === 1);
    check('學生讀到管理員調整後的課表',
        mondayFirst && mondayFirst.subject === '數學（調動）' && mondayFirst.teacher === '李老師', mondayFirst);
    check('學生課表沿用班級模板的時間欄位',
        mondayFirst && mondayFirst.start === '' && mondayFirst.end === '', mondayFirst);
    check('學生課表節數與班級模板一致',
        (studentSchedule[1] || []).length ===
        api.state.class_timetables.filter(r => r.class_name === 'D1A' && r.day_of_week === 1).length);
} finally {
    await api.close();
}

console.log(failures === 0 ? '\nALL PASS' : '\n' + failures + ' FAILED');
process.exit(failures === 0 ? 0 : 1);
