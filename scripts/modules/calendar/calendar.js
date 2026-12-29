// ================= 功能 8：日曆系統（唯讀） =================
// 事件有兩個來源：
//   ① 本機集合 'events'（data/demo-data.js）—— *離線示範* 事件，預設關閉
//      （app-config.js: enableDemoEvents = false），只在未登入訪客 + 開關開啟時
//      才顯示，並且一定連同「目前顯示離線示範資料」提示一齊出現。
//   ② Cloudflare D1 的全局事件（GET /api/events）—— 管理員在「管理後台」維護的
//      考試、假期與活動；已登入與未登入用戶都會看到（唯讀）
// 回退策略：②失敗時只記錄 Console 錯誤（console.error），**唔會**改用示範事件，
//   否則會令人以為真實資料仍然存在（正是今次修正嘅問題）。
// 使用者「唔可以新增或刪除」本機事件：
//   · 點擊日期格子只會檢視該日事件（原本會即時彈出新增視窗）
//   · 新增事件彈窗 #add-calendar-event-modal 及 saveCalendarEvent() 已整組刪除
// 要新增／修改示範事件，請改 data/demo-data.js 並把 enableDemoEvents 設為 true；
// 全局事件由管理員後台管理。
let calendarCurrentDate = new Date();
let calendarEvents = [];
let calendarGlobalEvents = [];
let calendarSelectedDate = null;
let calendarGlobalLoadFailed = false;
let calendarGlobalNetworkOffline = false;
// 目前顯示緊嘅本機事件係唔係來自示範資料檔（決定要唔要出離線示範提示）
let calendarEventsFromDemo = false;

// 事件資料統一由 DataManager（DB 集合 'events'）管理：
// localStorage → 示範資料（受 enableDemoEvents 控制）→ 空陣列
const CALENDAR_DB_NAME = 'events';

// ================= 初始化 =================
async function initCalendar() {
    await loadCalendarEvents();
    await loadGlobalCalendarEvents();

    // 本機集合改動後 → 即時重繪
    if (typeof DB !== 'undefined') {
        DB.subscribe(CALENDAR_DB_NAME, () => {
            // 同 loadCalendarEvents() 用同一套規則：示範資料唔可以經訂閱路徑漏出
            applyCalendarLocalEvents(DB.get(CALENDAR_DB_NAME), calendarEventsSource());
            renderCalendar();
        });
    }

    renderCalendar();
}

async function loadCalendarEvents() {
    try {
        await DB.load(CALENDAR_DB_NAME);
        applyCalendarLocalEvents(DB.get(CALENDAR_DB_NAME), calendarEventsSource());
    } catch (e) {
        console.error('無法載入本機事件資料（DB 集合 events）:', e);
        calendarEvents = [];
        calendarEventsFromDemo = false;
    }
    return calendarEvents;
}

/** DB 集合 'events' 今次嘅資料來源：'local' | 'mirror' | 'demo' | 'fallback' */
function calendarEventsSource() {
    return (typeof DB !== 'undefined' && typeof DB.source === 'function') ? DB.source(CALENDAR_DB_NAME) : '';
}

/**
 * 設定月曆嘅本機事件，並判斷係唔係示範資料。
 * 示範事件只准在「未登入訪客 + enableDemoEvents 開啟」時出現；
 * 已登入用戶一律當作冇本機事件，避免示範資料混入真實月曆。
 */
function applyCalendarLocalEvents(list, source) {
    const rows = Array.isArray(list) ? list : [];
    const fromDemo = source === 'demo' && rows.length > 0;

    if (fromDemo && !calendarDemoEventsVisibleForGuest()) {
        calendarEvents = [];
        calendarEventsFromDemo = false;
        return;
    }

    calendarEvents = rows;
    calendarEventsFromDemo = fromDemo;
}

/** 示範事件開關（app-config.js: enableDemoEvents；app-config.js 未載入＝關閉） */
function calendarDemoEventsEnabled() {
    return (typeof appConfigDemoEventsEnabled === 'function') ? appConfigDemoEventsEnabled() : false;
}

/** 只有未登入訪客才准睇示範事件（已登入用戶永遠以 D1 真實資料為準） */
function calendarDemoEventsVisibleForGuest() {
    if (!calendarDemoEventsEnabled()) return false;
    if (typeof apiIsLoggedIn === 'function' && apiIsLoggedIn()) return false;
    return true;
}

/**
 * 由 API 載入全局事件（考試 / 假期 / 活動）。
 * 失敗（未啟動 API、離線、後端出錯）＝ 明確錯誤：只記錄 Console 錯誤並顯示
 * 「冇全局事件」，**絕對唔會**偷偷回退到本機示範資料。
 */
async function loadGlobalCalendarEvents() {
    if (typeof apiRequest !== 'function') {
        console.error('無法載入全局事件，請檢查後端 API', 'API 客戶端（scripts/utils/api.js）未載入');
        calendarGlobalEvents = [];
        calendarGlobalLoadFailed = true;
        calendarGlobalNetworkOffline = false;
        return calendarGlobalEvents;
    }
    try {
        // 帶上用戶班別：後端會回傳「全校 + 該班級」的事件
        const classKey = calendarCurrentClassKey();
        const path = classKey
            ? '/api/events?class=' + encodeURIComponent(classKey)
            : '/api/events';
        const payload = await apiRequest(path);
        const list = (payload && Array.isArray(payload.events)) ? payload.events : [];
        calendarGlobalEvents = list.map(calendarMapGlobalEvent).filter(Boolean);
        calendarGlobalLoadFailed = false;
        calendarGlobalNetworkOffline = false;
    } catch (error) {
        // API 失敗唔可以靜默：清楚講明係後端 API 出問題，並且唔用示範資料頂替
        console.error('無法載入全局事件，請檢查後端 API', error);
        calendarGlobalEvents = [];
        calendarGlobalLoadFailed = true;
        calendarGlobalNetworkOffline = typeof apiIsOfflineError === 'function'
            ? apiIsOfflineError(error)
            : (typeof navigator !== 'undefined' && navigator.onLine === false);
    }
    return calendarGlobalEvents;
}

/** 管理員新增 / 刪除事件後即時更新月曆（admin.js 呼叫） */
async function calendarRefreshGlobalEvents() {
    await loadGlobalCalendarEvents();
    if (typeof renderCalendar === 'function') renderCalendar();
    return calendarGlobalEvents;
}

/** API 事件 → 月曆內部格式 */
function calendarMapGlobalEvent(event) {
    if (!event || !event.date || !event.title) return null;
    return {
        id: event.id,
        date: String(event.date),
        endDate: event.end_date ? String(event.end_date) : String(event.date),
        title: String(event.title),
        type: calendarGlobalType(event.type),
        targetClass: event.target_class ? String(event.target_class) : '',
        source: 'global'
    };
}

function calendarGlobalType(type) {
    if (type === 'exam') return 'exam';
    if (type === 'holiday') return 'holiday';
    return 'activity';
}

/** 本月曆實際顯示的事件＝本機事件 ＋ 與目前班級相關的全局事件 */
function calendarAllEvents() {
    const local = Array.isArray(calendarEvents) ? calendarEvents : [];
    const global = Array.isArray(calendarGlobalEvents) ? calendarGlobalEvents : [];
    return local.concat(global.filter(calendarGlobalEventVisible));
}

/** 全校事件人人可見；指定班級事件只在目前選中該班時顯示 */
function calendarGlobalEventVisible(event) {
    if (!event.targetClass) return true;
    const current = calendarCurrentClassKey();
    return !!current && current.toUpperCase() === event.targetClass.toUpperCase();
}

function calendarCurrentClassKey() {
    // 已登入 → 優先用 D1 內用戶自己設定的班別（users.class_name）
    if (typeof apiCurrentUser === 'function') {
        const user = apiCurrentUser();
        if (user && user.class_name) return String(user.class_name);
    }
    // 未登入 / 未設定班別 → 退回示範班級的代號
    if (typeof demoResolveSchedule !== 'function') return '';
    const resolved = demoResolveSchedule();
    if (!resolved || !resolved.classId) return '';
    const cls = (typeof demoFindClass === 'function') ? demoFindClass(resolved.classId) : null;
    if (!cls) return '';
    const code = (typeof demoClassCode === 'function') ? demoClassCode(cls) : '';
    return code || String(cls.id || '');
}

/** 某日的事件；支援 endDate（連續假期） */
function calendarDayEvents(dateStr) {
    return calendarAllEvents().filter(event => {
        if (!event || !event.date) return false;
        const start = String(event.date);
        const end = event.endDate ? String(event.endDate) : start;
        return dateStr >= start && dateStr <= end;
    });
}

// ================= 月份切換 =================
function changeCalendarMonth(offset) {
    calendarCurrentDate.setMonth(calendarCurrentDate.getMonth() + offset);
    renderCalendar();
}

function goToCalendarToday() {
    calendarCurrentDate = new Date();
    renderCalendar();
}

// ================= 渲染月曆 =================
function renderCalendar() {
    try {
        renderCalendarContent();
    } catch (error) {
        console.error('月曆渲染失敗:', error);
        const gridEl = document.getElementById('calendar-grid');
        if (gridEl) {
            gridEl.innerHTML =
                '<div class="calendar-unavailable" role="status">暫時無法載入資料，請檢查網絡</div>';
        }
        updateCalendarDemoNotice();
    }
}

function renderCalendarContent() {
    const year = calendarCurrentDate.getFullYear();
    const month = calendarCurrentDate.getMonth();

    const titleEl = document.getElementById('calendar-title');
    if (titleEl) titleEl.textContent = `${year}年${month + 1}月`;

    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const prevMonthDays = new Date(year, month, 0).getDate();

    const today = new Date();
    const todayStr = fmtDate(today);

    let html = '';

    for (let i = firstDay - 1; i >= 0; i--) {
        html += `<div class="cal-cell other-month"><div class="cal-num">${prevMonthDays - i}</div></div>`;
    }

    for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const dayEvents = calendarDayEvents(dateStr);
        const isToday = dateStr === todayStr;
        const hasEvents = dayEvents.length > 0;

        let eventsHtml = '';
        dayEvents.slice(0, 2).forEach(e => {
            // 開發者自訂顏色（e.color）優先，否則用類別預設色
            const colorStyle = dbIsHexColor(e.color) ? ` style="background-color:${e.color}"` : '';
            eventsHtml += `<div class="cal-event ${e.type}"${colorStyle}>${contentIcon(e.emoji || e.icon, { size: 13, fallback: dbEventIcon(e.type) })}${escapeHtml(e.title)}</div>`;
        });
        if (dayEvents.length > 2) {
            eventsHtml += `<div class="cal-event more">+${dayEvents.length - 2}</div>`;
        }

        html += `
            <div class="cal-cell ${isToday ? 'today' : ''} ${hasEvents ? 'has-events' : ''}" 
                 onclick="onCalendarDateClick('${dateStr}')">
                <div class="cal-num">${day}</div>
                ${hasEvents ? '<div class="cal-dot"></div>' : ''}
                <div class="cal-events">${eventsHtml}</div>
            </div>
        `;
    }

    const totalCells = firstDay + daysInMonth;
    const remaining = (7 - (totalCells % 7)) % 7;
    for (let i = 1; i <= remaining; i++) {
        html += `<div class="cal-cell other-month"><div class="cal-num">${i}</div></div>`;
    }

    const gridEl = document.getElementById('calendar-grid');
    if (gridEl) gridEl.innerHTML = html;

    updateCalendarDemoNotice();
    selectCalendarDate(todayStr);
}

/**
 * 「目前顯示離線示範資料」提示（index.html #calendar-demo-notice）。
 * 只有真正顯示緊示範事件時才出現 —— 即未登入訪客 + enableDemoEvents 開啟；
 * API 失敗或已登入用戶都唔會見到（佢哋只會見到空月曆 + Console 錯誤）。
 */
function updateCalendarDemoNotice() {
    const noticeEl = document.getElementById('calendar-demo-notice');
    if (!noticeEl) return;
    const showNotice = calendarEventsFromDemo ||
        (calendarGlobalLoadFailed && calendarGlobalNetworkOffline);
    noticeEl.hidden = !showNotice;
    if (showNotice) {
        noticeEl.textContent = calendarEventsFromDemo
            ? '目前顯示離線示範資料'
            : '目前處於離線模式，部分資料可能無法載入';
    }
}

// ================= 點擊日期格子（只檢視當日事件） =================
function onCalendarDateClick(dateStr) {
    calendarSelectedDate = dateStr;
    selectCalendarDate(dateStr);
}

// ================= 選擇日期 =================
function selectCalendarDate(dateStr) {
    calendarSelectedDate = dateStr;
    const dayEvents = calendarDayEvents(dateStr);
    const titleEl = document.getElementById('calendar-events-title');
    const listEl = document.getElementById('calendar-events-list');

    if (!titleEl || !listEl) return;

    const [y, m, d] = dateStr.split('-');
    titleEl.textContent = `${y}年${parseInt(m)}月${parseInt(d)}日 的事件`;

    if (dayEvents.length === 0) {
        let emptyText = '這天沒有事件';
        if (calendarGlobalLoadFailed) {
            emptyText = calendarGlobalNetworkOffline
                ? '暫時無法載入資料，請檢查網絡'
                : '暫時沒有事件資料';
        }
        listEl.innerHTML = `<div class="cal-event-empty" role="status">${emptyText}</div>`;
        return;
    }

    listEl.innerHTML = dayEvents.map(e => {
        const colorStyle = dbIsHexColor(e.color)
            ? ` style="box-shadow: inset 3px 0 0 0 ${e.color}"`
            : '';
        const noteHtml = e.note ? `<div class="cal-event-note">${escapeHtml(e.note)}</div>` : '';
        return `
        <div class="cal-event-item ${e.type}"${colorStyle}>
            <div class="cal-event-emoji">${contentIcon(e.emoji || e.icon, { size: 19, fallback: dbEventIcon(e.type) })}</div>
            <div class="cal-event-info">
                <div class="cal-event-title">${escapeHtml(e.title)}</div>
                <div class="cal-event-type">${getCalTypeName(e.type)}</div>
                ${noteHtml}
            </div>
        </div>
    `;
    }).join('');
}

// ================= 輔助 =================
// 事件圖示一律直接用 dbEventIcon()（scripts/utils/icons.js 產生 SVG）；
// 舊有嘅 getCalEventIcon() 只服務已刪除嘅新增事件流程，已一併移除。
function getCalTypeName(type) {
    const names = { exam: '測驗 / 考試', homework: '作業截止', activity: '活動', holiday: '假期' };
    return names[type] || '事件';
}

function fmtDate(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ================= 唯讀：原本嘅新增事件流程已經移除 =================
// 呢個位原本有：openAddCalendarEventModal() / closeAddCalendarEventModal() /
// selectEventType() / updateDateDisplay() / 日期輸入監聽 / saveCalendarEvent()。
// 使用者唔可以自己新增事件，所以全部刪除；事件資料只需要 DB 讀取 + renderCalendar()。

