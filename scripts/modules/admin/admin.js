// ============================================================
// 管理員後台 —— 全局月曆事件（考試 / 假期 / 活動）
//
//   · 只有 role === 'admin' 的登入用戶才見到「管理後台」入口（設定頁）
//   · 所有請求一律經 api.js（自動帶 Bearer token）
//   · 新增 / 刪除後即時重新載入月曆上的全局事件
//   · 唔引入任何第三方 UI 庫；樣式見 admin.css
//
// 依賴：api.js（apiRequest / apiCurrentUser / apiOnAuthChange）、icons.js（icon）、
//       profile.js（demoGetClassList / demoClassCode，只作班級下拉選單）
// ============================================================

const ADMIN_TYPE_LABELS = { exam: '考試', holiday: '假期', event: '活動' };
const ADMIN_TYPE_ICONS = { exam: 'clipboard', holiday: 'palmtree', event: 'target' };
const ADMIN_FEEDBACK_TYPE_LABELS = { bug: 'Bug 回饋', feature: '功能建議', other: '其他' };
const ADMIN_FEEDBACK_TYPE_ICONS = { bug: 'alert', feature: 'sparkles', other: 'chat' };
const ADMIN_FEEDBACK_STATUS_LABELS = {
    open: '待處理',
    in_progress: '修復中',
    fixed: '已修復',
    closed: '已結案'
};
const ADMIN_FEEDBACK_REPLY_MAX = 2000;

let adminEvents = [];
let adminBusy = false;
let adminEditingEventId = '';

// 回饋管理
let adminFeedback = [];
let adminFeedbackLoaded = false;
let adminFeedbackLoading = false;
let adminFeedbackBusy = false;
let adminFeedbackSelectedId = '';

// 課表調整（班級課表模板）
const ADMIN_TT_DAYS = [1, 2, 3, 4, 5, 6];
const ADMIN_TT_PERIODS = [1, 2, 3, 4, 5, 6, 7];
const ADMIN_TT_DAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'];
let adminTimetableClass = '';
let adminTimetableCells = {};      // 'day:period' → { subject, teacher, room, start_time, end_time, note }
let adminTimetableEditing = null;  // { day, period }
let adminTimetableLoaded = false;
let adminTimetableBusy = false;

/* ================= 權限與入口 ================= */

function adminIsAdmin() {
    if (typeof apiCurrentUser !== 'function') return false;
    const user = apiCurrentUser();
    return !!(user && user.role === 'admin');
}

/** 依登入身份顯示 / 隱藏設定頁的「管理後台」入口 */
function adminSyncEntryVisibility() {
    const visible = adminIsAdmin();
    ['settings-admin-group', 'settings-admin-card'].forEach(id => {
        const node = document.getElementById(id);
        if (!node) return;
        node.hidden = !visible;
        node.style.display = visible ? '' : 'none';
    });
    // 登出或降權時，立即收起已開啟的後台
    if (!visible) {
        if (typeof adminClosePanel === 'function') adminClosePanel();
        adminFeedback = [];
        adminFeedbackLoaded = false;
        adminResetFeedbackReplyForm();
    }
    return visible;
}

/* ================= 小工具 ================= */

function adminEscape(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function adminFieldValue(id) {
    const field = document.getElementById(id);
    return field ? String(field.value || '') : '';
}

function adminAlert(message, type) {
    const box = document.getElementById('admin-alert');
    if (!box) return;
    box.textContent = message || '';
    box.className = 'admin-alert' + (message ? ' is-on is-' + (type || 'error') : '');
}

function adminSetBusy(busy) {
    adminBusy = !!busy;
    const submit = document.getElementById('admin-submit');
    if (!submit) return;
    submit.disabled = adminBusy;
    submit.textContent = adminBusy
        ? '處理中…'
        : (adminEditingEventId ? '儲存修改' : '新增事件');
}

function adminToday() {
    const now = new Date();
    return now.getFullYear() + '-' +
        String(now.getMonth() + 1).padStart(2, '0') + '-' +
        String(now.getDate()).padStart(2, '0');
}

/* ================= 班級下拉選單 ================= */

function adminClassOptions() {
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

function adminRenderClassOptions() {
    const select = document.getElementById('admin-class');
    if (!select) return;
    const current = String(select.value || '');
    const options = adminClassOptions();
    select.innerHTML = '<option value="">全校（所有班級）</option>' +
        options.map(item =>
            '<option value="' + adminEscape(item.value) + '">' + adminEscape(item.label) + '</option>'
        ).join('');
    select.value = current;
}

/* ================= 面板開關 ================= */

function adminOpenPanel() {
    if (!adminIsAdmin()) {
        if (typeof profileToast === 'function') profileToast('需要管理員權限');
        return;
    }
    const overlay = document.getElementById('admin-overlay');
    if (!overlay) return;

    adminAlert('');
    adminRenderClassOptions();
    adminResetForm();
    // 每次開啟都由「活動管理」開始；課表分頁會在切換時才載入
    adminTimetableLoaded = false;
    adminFeedbackLoaded = false;
    adminResetFeedbackReplyForm();
    adminSetTab('events');
    adminRenderTtClassOptions();
    overlay.classList.add('active');
    adminLoadEvents();
}

function adminClosePanel(event) {
    if (event && event.target !== event.currentTarget) return;
    const overlay = document.getElementById('admin-overlay');
    if (overlay) overlay.classList.remove('active');
    adminAlert('');
}

function adminResetForm() {
    adminEditingEventId = '';
    const title = document.getElementById('admin-title');
    const type = document.getElementById('admin-type');
    const date = document.getElementById('admin-date');
    const endDate = document.getElementById('admin-end-date');
    const cls = document.getElementById('admin-class');
    if (title) title.value = '';
    if (type) type.value = 'event';
    if (date) date.value = adminToday();
    if (endDate) endDate.value = '';
    if (cls) cls.value = '';
    adminUpdateEventFormMode();
}

function adminUpdateEventFormMode() {
    const editing = !!adminEditingEventId;
    const formTitle = document.getElementById('admin-event-form-title');
    const cancel = document.getElementById('admin-edit-cancel');
    if (formTitle) formTitle.textContent = editing ? '編輯事件' : '新增事件';
    if (cancel) cancel.hidden = !editing;
    adminSetBusy(adminBusy);
}

/* ================= 事件列表 ================= */

async function adminLoadEvents() {
    adminRenderList([], '載入中…');
    try {
        const payload = await apiRequest('/api/events');
        adminEvents = (payload && Array.isArray(payload.events)) ? payload.events : [];
        adminRenderList(adminEvents);
    } catch (error) {
        adminEvents = [];
        adminRenderList([], '無法載入事件，請檢查網絡。');
        adminAlert(error && error.message ? error.message : '載入事件失敗。');
    }
}

function adminRenderList(events, emptyText) {
    const list = document.getElementById('admin-list');
    if (!list) return;

    const rows = Array.isArray(events) ? events : [];
    if (!rows.length) {
        list.innerHTML = '<div class="admin-empty">' + adminEscape(emptyText || '尚未有任何事件') + '</div>';
        return;
    }

    list.innerHTML = rows.map(ev => {
        const type = ADMIN_TYPE_LABELS[ev.type] ? ev.type : 'event';
        const badgeIcon = ADMIN_TYPE_ICONS[type];
        const range = (ev.end_date && ev.end_date !== ev.date)
            ? (ev.date + ' → ' + ev.end_date)
            : String(ev.date || '');
        const scope = ev.target_class ? String(ev.target_class) : '全校';
        const meta = ADMIN_TYPE_LABELS[type] + ' · ' + range + ' · ' + scope;
        const id = String(ev.id == null ? '' : ev.id);
        const editingClass = adminEditingEventId === id ? ' is-editing' : '';
        return '<div class="admin-item' + editingClass + '">' +
            '<span class="admin-item__badge ' + type + '">' +
            (typeof icon === 'function' ? icon(badgeIcon, { size: 18 }) : '') +
            '</span>' +
            '<span class="admin-item__main">' +
            '<span class="admin-item__title">' + adminEscape(ev.title) + '</span>' +
            '<span class="admin-item__meta">' + adminEscape(meta) + '</span>' +
            '</span>' +
            '<span class="admin-item__actions">' +
            '<button class="admin-edit" type="button" aria-label="編輯事件" title="編輯事件" ' +
            'onclick="adminEditEvent(this.getAttribute(\'data-id\'))" data-id="' + adminEscape(id) + '">' +
            (typeof icon === 'function' ? icon('pencil', { size: 17 }) : '編輯') +
            '</button>' +
            '<button class="admin-delete" type="button" aria-label="刪除事件" ' +
            'onclick="adminDeleteEvent(this.getAttribute(\'data-id\'))" data-id="' + adminEscape(id) + '">' +
            (typeof icon === 'function' ? icon('trash', { size: 17 }) : '刪除') +
            '</button>' +
            '</span>' +
            '</div>';
    }).join('');
}

/* ================= 新增 / 編輯 / 刪除 ================= */

function adminEditEvent(id) {
    const event = adminEvents.find(item => String(item.id) === String(id));
    if (!event) return;

    adminEditingEventId = String(event.id);
    const values = {
        'admin-type': ADMIN_TYPE_LABELS[event.type] ? event.type : 'event',
        'admin-title': event.title || '',
        'admin-date': event.date || '',
        'admin-end-date': event.end_date || '',
        'admin-class': event.target_class || ''
    };
    Object.keys(values).forEach(fieldId => {
        const field = document.getElementById(fieldId);
        if (field) field.value = values[fieldId];
    });

    adminAlert('');
    adminUpdateEventFormMode();
    adminRenderList(adminEvents);

    const form = document.getElementById('admin-form');
    if (form && typeof form.scrollIntoView === 'function') {
        form.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

function adminCancelEdit() {
    adminResetForm();
    adminAlert('');
    adminRenderList(adminEvents);
}

function adminSubmit() {
    if (adminBusy) return;

    const type = adminFieldValue('admin-type') || 'event';
    const title = adminFieldValue('admin-title').trim();
    const date = adminFieldValue('admin-date');
    const endDate = adminFieldValue('admin-end-date');
    const targetClass = adminFieldValue('admin-class');

    if (!title) {
        adminAlert('請輸入事件標題。');
        return;
    }
    if (!date) {
        adminAlert('請選擇日期。');
        return;
    }
    if (endDate && endDate < date) {
        adminAlert('結束日期不可以早於開始日期。');
        return;
    }

    const editingId = adminEditingEventId;
    const editing = !!editingId;
    const endpoint = editing
        ? '/api/admin/events/' + encodeURIComponent(editingId)
        : '/api/admin/events';
    const method = editing ? 'PUT' : 'POST';

    adminSetBusy(true);
    adminAlert('');

    apiRequest(endpoint, {
        method: method,
        body: {
            type: type,
            title: title,
            date: date,
            end_date: endDate || null,
            target_class: targetClass || null
        }
    }).then(async () => {
        const message = editing ? '已更新事件' : '已新增事件';
        adminAlert(message, 'ok');
        adminResetForm();
        await adminLoadEvents();
        await adminRefreshRelatedData();
        if (typeof profileToast === 'function') profileToast(message);
    }).catch(error => {
        adminAlert(error && error.message
            ? error.message
            : (editing ? '更新事件失敗。' : '新增事件失敗。'));
    }).then(() => {
        adminSetBusy(false);
    });
}

function adminDeleteEvent(id) {
    if (!id) return;
    const target = adminEvents.find(item => String(item.id) === String(id));
    const label = target ? target.title : '此事件';
    if (typeof confirm === 'function' && !confirm('確定刪除「' + label + '」？')) return;

    apiRequest('/api/admin/events/' + encodeURIComponent(id), { method: 'DELETE' })
        .then(async () => {
            adminAlert('已刪除事件', 'ok');
            if (adminEditingEventId === String(id)) adminResetForm();
            await adminLoadEvents();
            await adminRefreshRelatedData();
            if (typeof profileToast === 'function') profileToast('已刪除事件');
        })
        .catch(error => {
            adminAlert(error && error.message ? error.message : '刪除事件失敗。');
        });
}

/** 管理員改動後，即時把月曆上的全局事件更新（calendar.js 提供） */
async function adminRefreshCalendar() {
    if (typeof calendarRefreshGlobalEvents !== 'function') return;
    try {
        await calendarRefreshGlobalEvents();
    } catch (error) {
        console.warn('[Admin] 重新載入月曆事件失敗：', error);
    }
}

/** 管理員新增、修改或刪除後，同步月曆、假期頁、課表假期覆蓋與倒數。 */
async function adminRefreshRelatedData() {
    await adminRefreshCalendar();
    if (typeof loadHolidaysFromApi !== 'function') return;
    try {
        await loadHolidaysFromApi({ force: true });
        if (typeof renderHolidays === 'function') await renderHolidays();
    } catch (error) {
        console.warn('[Admin] 重新載入假期資料失敗：', error);
    }
}

/* ================= 回饋管理 ================= */

function adminFeedbackTypeLabel(type) {
    return ADMIN_FEEDBACK_TYPE_LABELS[type] || ADMIN_FEEDBACK_TYPE_LABELS.other;
}

function adminFeedbackStatusLabel(status) {
    return ADMIN_FEEDBACK_STATUS_LABELS[status] || ADMIN_FEEDBACK_STATUS_LABELS.open;
}

function adminFormatDateTime(value) {
    const raw = String(value || '');
    const date = new Date(raw);
    if (!raw || Number.isNaN(date.getTime())) return raw;
    const pad = number => String(number).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
        ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function adminRenderFeedbackList(items, emptyText) {
    const list = document.getElementById('admin-feedback-list');
    if (!list) return;

    const rows = Array.isArray(items) ? items : [];
    if (!rows.length) {
        list.innerHTML = '<div class="admin-empty">' +
            adminEscape(emptyText || '尚未收到任何回饋。') + '</div>';
        return;
    }

    list.innerHTML = rows.map(item => {
        const id = String(item.id == null ? '' : item.id);
        const type = ADMIN_FEEDBACK_TYPE_LABELS[item.type] ? item.type : 'other';
        const status = ADMIN_FEEDBACK_STATUS_LABELS[item.status] ? item.status : 'open';
        const typeIcon = ADMIN_FEEDBACK_TYPE_ICONS[type] || 'chat';
        const selected = adminFeedbackSelectedId === id;
        const created = adminFormatDateTime(item.created_at);
        const repliedAt = adminFormatDateTime(item.replied_at);
        const reply = item.reply_content
            ? '<div class="admin-feedback-reply">' +
                '<div class="admin-feedback-reply__label">上次回覆' +
                (repliedAt ? ' · ' + adminEscape(repliedAt) : '') + '</div>' +
                '<div class="admin-feedback-reply__text">' +
                adminEscape(item.reply_content).replace(/\r?\n/g, '<br>') + '</div>' +
            '</div>'
            : '';
        return '<article class="admin-feedback-item' + (selected ? ' is-selected' : '') + '">' +
            '<div class="admin-feedback-item__head">' +
                '<span class="admin-feedback-type type-' + type + '">' +
                    (typeof icon === 'function' ? icon(typeIcon, { size: 14 }) : '') +
                    '<span>' + adminEscape(adminFeedbackTypeLabel(type)) + '</span>' +
                '</span>' +
                '<span class="admin-feedback-status status-' + status + '">' +
                    adminEscape(adminFeedbackStatusLabel(status)) +
                '</span>' +
            '</div>' +
            '<div class="admin-feedback-meta">' +
                '<span class="admin-feedback-email">' + adminEscape(item.email) + '</span>' +
                (created ? '<span class="admin-feedback-date">' + adminEscape(created) + '</span>' : '') +
            '</div>' +
            '<div class="admin-feedback-content">' +
                adminEscape(item.content).replace(/\r?\n/g, '<br>') +
            '</div>' +
            reply +
            '<div class="admin-feedback-actions">' +
                '<button class="admin-feedback-reply-btn" type="button" ' +
                    'onclick="adminSelectFeedback(this.getAttribute(\'data-id\'))" ' +
                    'data-id="' + adminEscape(id) + '">' +
                    (selected ? '正在回覆' : '回覆 / 更新狀態') +
                '</button>' +
            '</div>' +
        '</article>';
    }).join('');
}

async function adminLoadFeedback(force) {
    if (adminFeedbackLoading) return;
    if (!force && adminFeedbackLoaded) {
        adminRenderFeedbackList(adminFeedback);
        return;
    }
    if (!adminIsAdmin()) {
        adminFeedback = [];
        adminFeedbackLoaded = false;
        adminRenderFeedbackList([], '需要管理員權限。');
        return;
    }

    adminFeedbackLoading = true;
    adminRenderFeedbackList([], '載入中…');
    adminAlert('');

    try {
        const payload = await apiRequest('/api/admin/feedback');
        adminFeedback = (payload && Array.isArray(payload.feedback)) ? payload.feedback : [];
        adminFeedbackLoaded = true;
        if (adminFeedbackSelectedId &&
            !adminFeedback.some(item => String(item.id) === adminFeedbackSelectedId)) {
            adminResetFeedbackReplyForm();
        }
        adminRenderFeedbackList(adminFeedback);
    } catch (error) {
        adminFeedback = [];
        adminFeedbackLoaded = false;
        adminRenderFeedbackList([], '無法載入回饋，請檢查網絡。');
        adminAlert(error && error.message ? error.message : '載入回饋失敗。');
    } finally {
        adminFeedbackLoading = false;
    }
}

function adminUpdateFeedbackCount() {
    const count = document.getElementById('admin-feedback-count');
    if (!count) return;
    const length = Array.from(adminFieldValue('admin-feedback-message')).length;
    count.textContent = length + ' / ' + ADMIN_FEEDBACK_REPLY_MAX;
}

function adminSetFeedbackBusy(busy) {
    adminFeedbackBusy = !!busy;
    const submit = document.getElementById('admin-feedback-submit');
    if (!submit) return;
    submit.disabled = adminFeedbackBusy;
    submit.textContent = adminFeedbackBusy ? '寄送中…' : '寄送回覆';
}

function adminResetFeedbackReplyForm() {
    adminFeedbackSelectedId = '';
    const form = document.getElementById('admin-feedback-form');
    const title = document.getElementById('admin-feedback-form-title');
    const target = document.getElementById('admin-feedback-target');
    const status = document.getElementById('admin-feedback-status');
    const message = document.getElementById('admin-feedback-message');
    if (form) form.hidden = true;
    if (title) title.textContent = '回覆回饋';
    if (target) target.textContent = '';
    if (status) status.value = 'open';
    if (message) message.value = '';
    adminUpdateFeedbackCount();
    adminSetFeedbackBusy(false);
}

function adminSelectFeedback(id) {
    const item = adminFeedback.find(entry => String(entry.id) === String(id));
    if (!item) return;
    if (!adminIsAdmin()) {
        adminAlert('需要管理員權限。');
        return;
    }

    adminFeedbackSelectedId = String(item.id);
    const form = document.getElementById('admin-feedback-form');
    const title = document.getElementById('admin-feedback-form-title');
    const target = document.getElementById('admin-feedback-target');
    const status = document.getElementById('admin-feedback-status');
    const message = document.getElementById('admin-feedback-message');
    const type = ADMIN_FEEDBACK_TYPE_LABELS[item.type] ? item.type : 'other';
    const currentStatus = ADMIN_FEEDBACK_STATUS_LABELS[item.status] ? item.status : 'open';
    const created = adminFormatDateTime(item.created_at);

    if (title) title.textContent = '回覆給 ' + (item.email || '使用者');
    if (target) {
        target.textContent = adminFeedbackTypeLabel(type) + ' · ' +
            (item.email || '未知 Email') + (created ? ' · ' + created : '');
    }
    if (status) status.value = currentStatus;
    if (message) message.value = item.reply_content || '';
    adminUpdateFeedbackCount();
    adminSetFeedbackBusy(false);
    adminAlert('');
    if (form) form.hidden = false;
    adminRenderFeedbackList(adminFeedback);
    if (form && typeof form.scrollIntoView === 'function') {
        form.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

function adminCancelFeedbackReply() {
    adminResetFeedbackReplyForm();
    adminAlert('');
    adminRenderFeedbackList(adminFeedback);
}

function adminSubmitFeedbackReply() {
    if (adminFeedbackBusy) return;
    if (!adminIsAdmin()) {
        adminAlert('需要管理員權限。');
        return;
    }

    const id = adminFeedbackSelectedId;
    if (!id) {
        adminAlert('請先選擇一則回饋。');
        return;
    }

    const status = adminFieldValue('admin-feedback-status');
    const message = adminFieldValue('admin-feedback-message').replace(/\r\n/g, '\n').trim();
    if (!ADMIN_FEEDBACK_STATUS_LABELS[status]) {
        adminAlert('請選擇有效的修復狀態。');
        return;
    }
    if (!message) {
        adminAlert('請輸入回覆內容。');
        return;
    }
    if (Array.from(message).length > ADMIN_FEEDBACK_REPLY_MAX) {
        adminAlert('回覆內容不可超過 ' + ADMIN_FEEDBACK_REPLY_MAX + ' 字。');
        return;
    }

    adminSetFeedbackBusy(true);
    adminAlert('');

    apiRequest('/api/admin/feedback/' + encodeURIComponent(id) + '/reply', {
        method: 'POST',
        body: { status: status, message: message }
    }).then(payload => {
        const updated = payload && payload.feedback ? payload.feedback : null;
        if (updated) {
            const index = adminFeedback.findIndex(item => String(item.id) === String(updated.id || id));
            if (index >= 0) adminFeedback[index] = Object.assign({}, adminFeedback[index], updated);
            else adminFeedback.unshift(updated);
        }
        const notice = (payload && payload.message) || '已寄送回覆給使用者。';
        adminResetFeedbackReplyForm();
        adminRenderFeedbackList(adminFeedback);
        adminAlert(notice, 'ok');
        if (typeof profileToast === 'function') profileToast('已寄送回饋回覆');
    }).catch(error => {
        adminAlert(error && error.message ? error.message : '寄送回覆失敗。');
    }).then(() => {
        adminSetFeedbackBusy(false);
    });
}

/* ================= 分頁：活動管理 / 課表調整 / 回饋管理 ================= */

function adminSetTab(tab) {
    const target = (tab === 'timetable' || tab === 'feedback') ? tab : 'events';
    const tabs = {
        events: 'admin-tab-events',
        timetable: 'admin-tab-timetable',
        feedback: 'admin-tab-feedback'
    };
    const panes = {
        events: 'admin-pane-events',
        timetable: 'admin-pane-timetable',
        feedback: 'admin-pane-feedback'
    };

    Object.keys(tabs).forEach(key => {
        const button = document.getElementById(tabs[key]);
        if (button) {
            button.classList.toggle('is-on', key === target);
            button.setAttribute('aria-selected', key === target ? 'true' : 'false');
        }
        const pane = document.getElementById(panes[key]);
        if (pane) pane.classList.toggle('is-on', key === target);
    });

    if (target === 'timetable' && !adminTimetableLoaded) {
        adminRenderTtClassOptions();
        if (adminTimetableClass) adminLoadClassTimetable(adminTimetableClass);
    }
    if (target === 'feedback' && !adminFeedbackLoaded) {
        adminLoadFeedback();
    }
    return target;
}

/* ================= 課表調整 ================= */

function adminTtHint(message) {
    const node = document.getElementById('admin-tt-hint');
    if (node) node.textContent = message || '';
}

function adminRenderTtClassOptions() {
    const select = document.getElementById('admin-tt-class');
    if (!select) return;
    const options = adminClassOptions();
    const current = String(select.value || adminTimetableClass || '');

    select.innerHTML = options.length
        ? options.map(item =>
            '<option value="' + adminEscape(item.value) + '">' + adminEscape(item.label) + '</option>'
        ).join('')
        : '<option value="">（沒有可用班級）</option>';

    if (current) select.value = current;
    adminTimetableClass = String(select.value || '');
}

function adminCellsFromEntries(entries) {
    const cells = {};
    (Array.isArray(entries) ? entries : []).forEach(item => {
        if (!item || !item.subject) return;
        cells[item.day_of_week + ':' + item.period] = {
            subject: String(item.subject),
            teacher: item.teacher || '',
            room: item.room || '',
            start_time: item.start_time || '',
            end_time: item.end_time || '',
            note: item.note || ''
        };
    });
    return cells;
}

/**
 * 班級未設定模板時，用 data/demo-data.js 的示範課表做編輯起點：
 * 管理員可以「由現況改」，而唔需要由空白開始輸入整週。
 */
function adminCellsFromDemo(className) {
    const demo = (typeof window !== 'undefined' && window.DEMO_DATA) ? window.DEMO_DATA : {};
    const classList = (demo.classes && Array.isArray(demo.classes.classes)) ? demo.classes.classes : [];
    const cls = classList.find(item => {
        const code = (typeof demoClassCode === 'function') ? demoClassCode(item) : (item.code || '');
        return String(code) === String(className);
    });
    const schedules = demo.schedules || {};
    const key = (cls && cls.schedule) || (demo.classes && demo.classes.defaultSchedule) || 'demo:timetable';
    const raw = schedules[key] || schedules[Object.keys(schedules)[0]] || {};

    const cells = {};
    ADMIN_TT_DAYS.forEach(day => {
        const list = Array.isArray(raw[day]) ? raw[day] : (Array.isArray(raw[String(day)]) ? raw[String(day)] : []);
        list.forEach(item => {
            if (!item || !item.subject) return;
            cells[day + ':' + item.period] = {
                subject: String(item.subject),
                teacher: item.teacher || '',
                room: item.room || '',
                start_time: item.start || '',
                end_time: item.end || '',
                note: item.note || ''
            };
        });
    });
    return cells;
}

async function adminLoadClassTimetable(className) {
    const name = String(className || '');
    adminTimetableClass = name;
    adminTimetableLoaded = true;

    if (!name) {
        adminTimetableCells = {};
        adminRenderTimetableGrid();
        adminTtHint('請先選擇班級。');
        return;
    }

    adminTimetableCells = {};
    adminRenderTimetableGrid();
    adminTtHint('載入中…');
    adminAlert('');

    try {
        const payload = await apiRequest('/api/admin/timetable?class=' + encodeURIComponent(name));
        const entries = (payload && Array.isArray(payload.entries)) ? payload.entries : [];

        if (entries.length) {
            adminTimetableCells = adminCellsFromEntries(entries);
            adminTtHint(name + '：' + entries.length + ' 節。點擊格子修改，完成後按「儲存班級課表」。');
        } else {
            adminTimetableCells = adminCellsFromDemo(name);
            const count = Object.keys(adminTimetableCells).length;
            adminTtHint(name + ' 未設定專屬模板，已載入示範課表作起點' +
                (count ? '（' + count + ' 節）' : '') + '。修改後儲存即會套用到全班。');
        }
        adminRenderTimetableGrid();
    } catch (error) {
        adminTimetableCells = {};
        adminRenderTimetableGrid();
        adminTtHint('無法載入班級課表。');
        adminAlert(error && error.message ? error.message : '載入班級課表失敗。');
    }
}

function adminTimetableRowTime(period) {
    for (const day of ADMIN_TT_DAYS) {
        const cell = adminTimetableCells[day + ':' + period];
        if (cell && cell.start_time) {
            return cell.start_time + (cell.end_time ? '–' + cell.end_time : '');
        }
    }
    return '';
}

function adminRenderTimetableGrid() {
    const grid = document.getElementById('admin-tt-grid');
    if (!grid) return;

    let html = '<div class="admin-tt-head">時間</div>';
    ADMIN_TT_DAYS.forEach(day => {
        html += '<div class="admin-tt-head">週' + ADMIN_TT_DAY_NAMES[day] + '</div>';
    });

    ADMIN_TT_PERIODS.forEach(period => {
        const time = adminTimetableRowTime(period);
        html += '<div class="admin-tt-period">' +
            '<span class="admin-tt-period__n">第' + period + '節</span>' +
            (time ? '<span class="admin-tt-period__t">' + adminEscape(time) + '</span>' : '') +
            '</div>';

        ADMIN_TT_DAYS.forEach(day => {
            const cell = adminTimetableCells[day + ':' + period];
            const subject = (cell && cell.subject) ? String(cell.subject) : '';
            const teacher = (cell && cell.teacher) ? String(cell.teacher) : '';
            const attrs = 'data-day="' + day + '" data-period="' + period + '" ' +
                'onclick="adminOpenCellEditor(' + day + ',' + period + ')"';

            if (!subject) {
                html += '<button class="admin-tt-cell is-empty" type="button" ' + attrs + '>' +
                    '<span class="admin-tt-empty">＋</span></button>';
                return;
            }

            html += '<button class="admin-tt-cell" type="button" ' + attrs + '>' +
                '<span class="admin-tt-subject">' + adminEscape(subject) + '</span>' +
                (teacher ? '<span class="admin-tt-teacher">' + adminEscape(teacher) + '</span>' : '') +
                '</button>';
        });
    });

    grid.innerHTML = html;
}

/* ---------- 單格編輯 ---------- */

function adminCellAlert(message) {
    const box = document.getElementById('admin-cell-alert');
    if (!box) return;
    box.textContent = message || '';
    box.className = 'admin-alert' + (message ? ' is-on is-error' : '');
}

function adminOpenCellEditor(day, period) {
    const dayNumber = Number(day);
    const periodNumber = Number(period);
    adminTimetableEditing = { day: dayNumber, period: periodNumber };

    const cell = adminTimetableCells[dayNumber + ':' + periodNumber] || {};
    const values = {
        'admin-cell-subject': cell.subject || '',
        'admin-cell-teacher': cell.teacher || '',
        'admin-cell-room': cell.room || '',
        'admin-cell-note': cell.note || ''
    };
    Object.keys(values).forEach(id => {
        const input = document.getElementById(id);
        if (input) input.value = values[id];
    });

    const title = document.getElementById('admin-cell-title');
    if (title) {
        title.textContent = '編輯：週' + ADMIN_TT_DAY_NAMES[dayNumber] + ' 第' + periodNumber + '節';
    }

    adminCellAlert('');
    const overlay = document.getElementById('admin-cell-overlay');
    if (overlay) overlay.classList.add('active');
}

function adminCloseCellEditor(event) {
    if (event && event.target !== event.currentTarget) return;
    adminTimetableEditing = null;
    const overlay = document.getElementById('admin-cell-overlay');
    if (overlay) overlay.classList.remove('active');
    adminCellAlert('');
}

function adminSaveCell() {
    const editing = adminTimetableEditing;
    if (!editing) return;

    const subject = adminFieldValue('admin-cell-subject').trim();
    if (!subject) {
        adminCellAlert('請輸入科目名稱；如要刪除這一格請按「清空」。');
        return;
    }

    const key = editing.day + ':' + editing.period;
    const previous = adminTimetableCells[key] || {};
    adminTimetableCells[key] = {
        subject: subject,
        teacher: adminFieldValue('admin-cell-teacher').trim(),
        room: adminFieldValue('admin-cell-room').trim(),
        start_time: previous.start_time || '',
        end_time: previous.end_time || '',
        note: adminFieldValue('admin-cell-note').trim()
    };

    adminCloseCellEditor();
    adminRenderTimetableGrid();
}

function adminClearCell() {
    const editing = adminTimetableEditing;
    if (!editing) return;
    delete adminTimetableCells[editing.day + ':' + editing.period];
    adminCloseCellEditor();
    adminRenderTimetableGrid();
}

/* ---------- 儲存整班課表 ---------- */

function adminSaveClassTimetable() {
    if (adminTimetableBusy) return;

    const className = adminTimetableClass || adminFieldValue('admin-tt-class');
    if (!className) {
        adminAlert('請先選擇班級。');
        return;
    }

    const entries = [];
    ADMIN_TT_DAYS.forEach(day => {
        ADMIN_TT_PERIODS.forEach(period => {
            const cell = adminTimetableCells[day + ':' + period];
            if (!cell || !cell.subject) return;
            entries.push({
                day_of_week: day,
                period: period,
                subject: cell.subject,
                teacher: cell.teacher || '',
                room: cell.room || '',
                start_time: cell.start_time || null,
                end_time: cell.end_time || null,
                note: cell.note || null
            });
        });
    });

    adminTimetableBusy = true;
    const button = document.getElementById('admin-tt-save');
    if (button) {
        button.disabled = true;
        button.textContent = '儲存中…';
    }
    adminAlert('');

    apiRequest('/api/admin/timetable', {
        method: 'POST',
        body: { class_name: className, entries: entries }
    }).then(payload => {
        const saved = (payload && typeof payload.saved === 'number') ? payload.saved : entries.length;
        adminAlert('已更新班級課表（' + saved + ' 節）', 'ok');
        adminTtHint(className + '：已儲存 ' + saved + ' 節。學生下次載入課表就會同步。');
        if (typeof profileToast === 'function') profileToast('已更新班級課表');

        // 同一個瀏覽器若正好登入該班帳號，立即作廢舊快取並重載模板。
        const user = (typeof apiCurrentUser === 'function') ? apiCurrentUser() : null;
        if (user && String(user.class_name || '') === String(className)) {
            if (typeof dbInvalidateApiScheduleCache === 'function') {
                dbInvalidateApiScheduleCache(user.id);
            }
            if (typeof applyClassSchedule === 'function') {
                applyClassSchedule(true, { refresh: true }).catch(error => {
                    console.warn('[Admin] 課表已儲存，但前台重新載入失敗：', error);
                });
            }
        }
    }).catch(error => {
        adminAlert(error && error.message ? error.message : '儲存班級課表失敗。');
    }).then(() => {
        adminTimetableBusy = false;
        const node = document.getElementById('admin-tt-save');
        if (node) {
            node.disabled = false;
            node.textContent = '儲存班級課表';
        }
    });
}

/* ================= 初始化 ================= */

function initAdmin() {
    adminSyncEntryVisibility();

    const feedbackForm = document.getElementById('admin-feedback-form');
    if (feedbackForm) {
        feedbackForm.addEventListener('submit', event => {
            event.preventDefault();
            adminSubmitFeedbackReply();
        });
    }
    adminUpdateFeedbackCount();

    const form = document.getElementById('admin-form');
    if (form) {
        form.addEventListener('submit', event => {
            event.preventDefault();
            adminSubmit();
        });
    }

    const overlay = document.getElementById('admin-overlay');
    if (overlay) {
        overlay.addEventListener('click', event => {
            if (event.target === overlay) adminClosePanel();
        });
    }

    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        const cellBox = document.getElementById('admin-cell-overlay');
        if (cellBox && cellBox.classList.contains('active')) {
            adminCloseCellEditor();
            return;
        }
        const panel = document.getElementById('admin-overlay');
        if (panel && panel.classList.contains('active')) adminClosePanel();
    });

    // 課表調整：切換班級即載入該班模板
    const ttClass = document.getElementById('admin-tt-class');
    if (ttClass) {
        ttClass.addEventListener('change', () => adminLoadClassTimetable(ttClass.value));
    }

    const cellOverlay = document.getElementById('admin-cell-overlay');
    if (cellOverlay) {
        cellOverlay.addEventListener('click', event => {
            if (event.target === cellOverlay) adminCloseCellEditor();
        });
    }

    // 登入 / 登出 / 角色更新 → 即時顯示或收起入口
    if (typeof apiOnAuthChange === 'function') {
        apiOnAuthChange(() => adminSyncEntryVisibility());
    }
}
