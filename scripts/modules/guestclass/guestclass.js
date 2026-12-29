// ============================================================
// 訪客班級選擇
//
//   · 只在未登入、首次訪問且未曾略過時彈出
//   · 選擇儲存在 localStorage: ptt_guest_class
//   · 略過後記錄 ptt_has_seen_class_prompt，之後不再騷擾
// ============================================================

const GUEST_CLASS_STORAGE_KEY = 'ptt_guest_class';
const GUEST_CLASS_PROMPT_SEEN_KEY = 'ptt_has_seen_class_prompt';
// 自訂下拉選單名稱（scripts/utils/dropdown.js）——取代原本嘅原生 <select>
const GUEST_CLASS_PICKER = 'guest-class-picker';

let guestClassBusy = false;

function guestClassStoredValue() {
    try {
        return String(localStorage.getItem(GUEST_CLASS_STORAGE_KEY) || '').trim();
    } catch (e) {
        return '';
    }
}

function guestClassFindByCode(code) {
    const raw = String(code || '').trim();
    if (!raw || typeof demoGetClassList !== 'function' || typeof demoClassCode !== 'function') return null;
    return demoGetClassList().find(cls => {
        const clsCode = String(demoClassCode(cls)).trim();
        const clsId = String(cls.id || '').trim();
        const clsName = String(cls.name || '').trim();
        return raw === clsCode || raw === clsId || raw === clsName;
    }) || null;
}

function guestClassDefaultCode() {
    const preferred = guestClassFindByCode('初二正');
    if (preferred) return demoClassCode(preferred);
    if (typeof demoLoadClassesSync !== 'function') return '';
    const doc = demoLoadClassesSync();
    const fallbackId = doc && doc.defaultClassId;
    const fallback = (typeof demoFindClass === 'function') ? demoFindClass(fallbackId) : null;
    const cls = fallback || (typeof demoGetClassList === 'function' ? demoGetClassList()[0] : null);
    return cls && typeof demoClassCode === 'function' ? demoClassCode(cls) : '';
}

function guestClassSet(code) {
    const cls = guestClassFindByCode(code);
    if (!cls) return '';
    const saved = String(demoClassCode(cls)).trim();
    try {
        localStorage.setItem(GUEST_CLASS_STORAGE_KEY, saved);
    } catch (e) { /* 私密模式：仍可繼續本次流程 */ }
    if (typeof demoSetStoredClassId === 'function') demoSetStoredClassId(cls.id);
    return saved;
}

function guestClassGet() {
    const saved = guestClassFindByCode(guestClassStoredValue());
    if (saved) return String(demoClassCode(saved)).trim();

    // 舊版使用 demo_selected_class_v1；首次升級時自動遷移，避免再次彈窗。
    if (typeof demoStoredClassChoice === 'function' && typeof demoFindClass === 'function') {
        const stored = demoStoredClassChoice();
        if (stored && stored.reason === 'selected') {
            const cls = demoFindClass(stored.classId);
            if (cls) return guestClassSet(demoClassCode(cls));
        }
    }
    return '';
}

function guestClassPromptSeen() {
    try {
        return localStorage.getItem(GUEST_CLASS_PROMPT_SEEN_KEY) === 'true';
    } catch (e) {
        return false;
    }
}

function guestClassMarkPromptSeen() {
    try {
        localStorage.setItem(GUEST_CLASS_PROMPT_SEEN_KEY, 'true');
    } catch (e) { /* 私密模式：忽略 */ }
}

function guestClassIsLoggedIn() {
    return typeof apiIsLoggedIn === 'function' && apiIsLoggedIn();
}

function guestClassShouldPrompt() {
    if (guestClassIsLoggedIn()) return false;
    if (guestClassPromptSeen()) return false;
    if (guestClassGet()) return false;
    return true;
}

function guestClassRenderOptions() {
    const list = (typeof demoGetClassList === 'function') ? demoGetClassList() : [];
    const current = guestClassGet() || guestClassDefaultCode();

    const items = list.map(cls => {
        const code = (typeof demoClassCode === 'function') ? demoClassCode(cls) : String(cls.id || '');
        const label = String(cls.name || code || cls.id || '');
        return { value: code, label: label };
    }).filter(item => item.value);

    if (typeof dropdownSetOptions === 'function') {
        dropdownSetOptions(GUEST_CLASS_PICKER, items, current);
    }
}

/** 目前選取值（隱藏 input，等同舊有 <select>.value） */
function guestClassSelectedValue() {
    const input = document.getElementById('guest-class-select');
    if (input) return String(input.value == null ? '' : input.value).trim();
    return (typeof dropdownGetValue === 'function') ? dropdownGetValue(GUEST_CLASS_PICKER) : '';
}

function guestClassOpenPicker() {
    if (!guestClassShouldPrompt()) return false;
    const overlay = document.getElementById('guest-class-overlay');
    if (!overlay) return false;
    if (typeof dropdownCloseAll === 'function') dropdownCloseAll();
    guestClassRenderOptions();
    overlay.classList.add('active');
    return true;
}

function guestClassClose(event) {
    if (event && event.target !== event.currentTarget) return;
    const overlay = document.getElementById('guest-class-overlay');
    if (overlay) overlay.classList.remove('active');
}

function guestClassSetBusy(busy) {
    guestClassBusy = !!busy;
    const save = document.getElementById('guest-class-save');
    if (save) {
        save.disabled = guestClassBusy;
        save.textContent = guestClassBusy ? '載入中…' : '確認';
    }
    const trigger = document.getElementById('guest-class-trigger');
    if (trigger) trigger.disabled = guestClassBusy;
}

async function guestClassSubmit() {
    if (guestClassBusy) return;
    const selected = guestClassSelectedValue();
    if (!selected) return;

    guestClassSetBusy(true);
    guestClassSet(selected);
    guestClassMarkPromptSeen();
    guestClassClose();

    try {
        if (typeof applyClassSchedule === 'function') {
            await applyClassSchedule(true, { refresh: true });
        }
        if (typeof profileToast === 'function') profileToast('已載入班級課表：' + selected);
    } finally {
        guestClassSetBusy(false);
    }
}

function guestClassDismiss() {
    guestClassMarkPromptSeen();
    if (!guestClassGet()) guestClassSet(guestClassDefaultCode());
    guestClassClose();
}

function initGuestClass() {
    if (typeof dropdownInit === 'function') {
        dropdownInit({
            name: GUEST_CLASS_PICKER,
            root: 'guest-class-picker',
            trigger: 'guest-class-trigger',
            menu: 'guest-class-menu',
            value: 'guest-class-value',
            input: 'guest-class-select'
        });
    }

    const form = document.getElementById('guest-class-form');
    if (form) {
        form.addEventListener('submit', event => {
            event.preventDefault();
            guestClassSubmit();
        });
    }

    const overlay = document.getElementById('guest-class-overlay');
    if (overlay) {
        overlay.addEventListener('click', event => {
            if (event.target === overlay) guestClassDismiss();
        });
    }

    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        // 清單開住 → 第一個 Escape 只收清單（dropdown.js 已 stopPropagation，呢個係保險）
        if (typeof dropdownAnyOpen === 'function' && dropdownAnyOpen()) {
            dropdownCloseAll();
            return;
        }
        const node = document.getElementById('guest-class-overlay');
        if (node && node.classList.contains('active')) guestClassDismiss();
    });

    if (guestClassShouldPrompt()) {
        setTimeout(() => guestClassOpenPicker(), 0);
    }
}
