// 假期資料只來自 Cloudflare D1 的 global_events（GET /api/holidays）。
// 不使用 localStorage、data/demo-data.js 或任何本機示範假期作為 fallback。
let holidaysApiLoadedAt = 0;
let holidaysApiInflight = null;
let holidaysApiClassKey = '';

const HOLIDAYS_API_FRESH_MS = 15000;
const HOLIDAYS_DAY_MS = 24 * 60 * 60 * 1000;

// 清走舊版本遺留的本機示範假期，避免它們再次被任何程式讀取。
try {
    localStorage.removeItem('demo_v1_holidays');
    localStorage.removeItem('demo_mirror_v1_holidays');
} catch (error) {
    // 私密模式可能禁止 localStorage；假期仍可直接由 API 載入。
}

function holidayCurrentClassKey() {
    if (typeof calendarCurrentClassKey === 'function') return calendarCurrentClassKey();
    if (typeof apiCurrentUser === 'function') {
        const user = apiCurrentUser();
        if (user && user.class_name) return String(user.class_name);
    }
    return '';
}

function holidayDateStamp(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
    if (!match) return null;
    return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function holidayDaysUntil(dateValue, now) {
    const start = holidayDateStamp(dateValue);
    if (start === null) return null;
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((start - today) / HOLIDAYS_DAY_MS);
}

function holidayCleanTitle(value) {
    return String(value || '')
        .replace(/（示範）/g, '')
        .replace(/\(示範\)/g, '')
        .trim();
}

function holidayFestivalEmoji(name) {
    const title = String(name || '');
    if (title.includes('聖誕')) return '🎄';
    if (title.includes('元旦')) return '🎆';
    if (title.includes('春節')) return '🧧';
    if (title.includes('復活節')) return '🐇';
    if (title.includes('清明')) return '🌿';
    if (title.includes('特區成立')) return '🇲🇴';
    if (title.includes('國慶')) return '🇨🇳';
    if (title.includes('重陽')) return '🍁';
    if (title.includes('中秋')) return '🥮';
    return '';
}

function holidayApiRecord(event) {
    if (!event || event.type !== 'holiday') return null;
    const date = String(event.date || '');
    const name = holidayCleanTitle(event.title);
    if (!name || holidayDateStamp(date) === null) return null;
    const endDate = String(event.end_date || date);
    return {
        id: event.id || '',
        name,
        date,
        endDate: holidayDateStamp(endDate) === null ? date : endDate,
        emoji: holidayFestivalEmoji(name),
        icon: 'sparkles',
        note: holidayCleanTitle(event.note),
        targetClass: event.target_class ? String(event.target_class) : ''
    };
}

async function loadHolidaysFromApi(options) {
    const opts = options || {};
    const force = opts.force === true;
    const classKey = holidayCurrentClassKey();
    const fresh = holidaysApiLoadedAt > 0 &&
        holidaysApiClassKey === classKey &&
        (Date.now() - holidaysApiLoadedAt) < HOLIDAYS_API_FRESH_MS;

    if (!force && fresh) return holidaysData;
    if (holidaysApiInflight) return holidaysApiInflight;

    holidaysApiInflight = (async () => {
        if (typeof apiRequest !== 'function') {
            throw new Error('API 客戶端未載入');
        }

        const path = classKey
            ? '/api/holidays?class=' + encodeURIComponent(classKey)
            : '/api/holidays';
        const payload = await apiRequest(path);
        if (!payload || !Array.isArray(payload.holidays)) {
            throw new Error('假期 API 回應格式錯誤');
        }

        const next = payload.holidays.map(holidayApiRecord).filter(Boolean);
        const changed = JSON.stringify(next) !== JSON.stringify(holidaysData);
        holidaysData = next;
        holidaysApiLoadedAt = Date.now();
        holidaysApiClassKey = classKey;

        if (changed) {
            if (typeof renderSchedule === 'function') renderSchedule();
            if (typeof updateRealtimeStatus === 'function') updateRealtimeStatus();
        }
        return holidaysData;
    })().catch(error => {
        holidaysData = [];
        holidaysApiLoadedAt = 0;
        holidaysApiClassKey = '';
        throw error;
    }).finally(() => {
        holidaysApiInflight = null;
    });

    return holidaysApiInflight;
}

async function renderHolidays(options) {
    const container = document.getElementById('holidays-container');
    if (!container) return;

    try {
        await loadHolidaysFromApi(options);

        const now = new Date();
        now.setHours(0, 0, 0, 0);
        const todayStamp = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());

        const upcoming = holidaysData
            .map(h => {
                const endStamp = holidayDateStamp(h.endDate || h.date);
                const diffDays = holidayDaysUntil(h.date, now);
                return {
                    ...h,
                    daysLeft: endStamp !== null && endStamp >= todayStamp && diffDays < 0 ? 0 : diffDays
                };
            })
            .filter(h => {
                if (h.daysLeft === null) return false;
                const endStamp = holidayDateStamp(h.endDate || h.date);
                return endStamp !== null && endStamp >= todayStamp;
            })
            .sort((a, b) => a.date.localeCompare(b.date));

        if (upcoming.length === 0) {
            container.innerHTML = '<div class="holiday-empty">目前暫無假期</div>';
            return;
        }

        container.innerHTML = upcoming.map((h, index) => {
            const isNext = index === 0;
            const isToday = h.daysLeft === 0;
            const isTomorrow = h.daysLeft === 1;

            return `
                <div class="holiday-card ${isNext ? 'next-holiday' : ''}">
                    <div class="holiday-emoji">${contentIcon(h.emoji || h.icon, { size: 20, fallback: 'sparkles' })}</div>
                    <div class="holiday-info">
                        <div class="holiday-name">${escapeHtml(h.name)}</div>
                        <div class="holiday-date">${h.date}${h.endDate && h.endDate !== h.date ? ' ~ ' + h.endDate : ''}</div>
                        ${h.note ? `<div class="holiday-note">${escapeHtml(h.note)}</div>` : ''}
                    </div>
                    <div class="holiday-countdown">
                        <div class="countdown-number">${isToday ? contentIcon(h.emoji, { size: 26, fallback: 'sparkles' }) : h.daysLeft}</div>
                        <div class="countdown-label">${isToday ? '今天' : isTomorrow ? '明天' : '天'}</div>
                    </div>
                </div>
            `;
        }).join('');
    } catch (error) {
        console.error('載入真實假期資料失敗:', error);
        holidaysData = [];
        const offline = typeof apiIsOfflineError === 'function'
            ? apiIsOfflineError(error)
            : (typeof navigator !== 'undefined' && navigator.onLine === false);
        container.innerHTML =
            '<div class="holiday-empty" role="status">' +
            (offline ? '目前處於離線模式，暫時無法載入假期資料' : '目前沒有可顯示的假期資料') +
            '</div>';
    }
}
