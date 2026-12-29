// ============================================================
// 自訂下拉選單（取代原生 <select>）
//
// 為何唔用原生 <select>：
//   ① 彈出清單由瀏覽器／作業系統繪製，深色主題下仍然會變白底，CSS 無法覆蓋
//   ② 清單預設向下彈，會蓋住面板底部嘅「稍後再說 / 確認」按鈕
//
// 本模組嘅清單係「版面內」元素（CSS order: -1 → 喺觸發按鈕上方展開）：
//   面板本身底部對齊，清單展開只會令面板向上長高，
//   底部按鈕位置不變，永遠唔會被遮住，亦唔會有任何內容被蓋住。
//
// 用法（一律用 element id 溝通，跟現有模組風格一致）：
//   dropdownInit({ name, root, trigger, menu, value, input, onChange });
//     · value = 顯示目前選項文字嘅 <span> id
//     · input = 同步選取值嘅隱藏 <input> id
//   dropdownSetOptions(name, [{ value, label }], currentValue);
//   dropdownGetValue(name);          // 讀隱藏 <input>，等同原本 select.value
//   dropdownAnyOpen() / dropdownCloseAll();
// ============================================================

const DROPDOWNS = {};
let dropdownGlobalBound = false;

function dropdownEscape(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function dropdownConfig(name) {
    return DROPDOWNS[name] || null;
}

/** 登記一個下拉選單；同一 name 重複呼叫只會更新設定，事件唔會重複綁定 */
function dropdownInit(config) {
    const cfg = config || {};
    if (!cfg.name || !cfg.root || !cfg.trigger || !cfg.menu) return null;

    // ⚠ selected 同 value 係兩樣嘢：value 係「顯示文字嘅節點 id」，
    //    selected 係「目前選取值」。撈亂會令 label 永遠唔更新。
    const merged = Object.assign({ input: '', value: '', selected: '' }, cfg);
    DROPDOWNS[merged.name] = Object.assign(dropdownConfig(merged.name) || {}, merged);

    const trigger = document.getElementById(merged.trigger);
    if (trigger) {
        trigger.setAttribute('aria-expanded', 'false');
        if (!trigger._dropdownBound) {
            trigger._dropdownBound = true;
            trigger.addEventListener('click', event => {
                event.preventDefault();
                dropdownToggle(merged.name);
            });
        }
    }

    const menu = document.getElementById(merged.menu);
    if (menu && !menu._dropdownBound) {
        menu._dropdownBound = true;
        menu.addEventListener('click', event => {
            const target = event.target;
            const option = (target && typeof target.closest === 'function')
                ? target.closest('[data-dropdown-value]')
                : null;
            if (!option) return;
            event.preventDefault();
            dropdownSelect(merged.name, option.getAttribute('data-dropdown-value'));
        });
    }

    dropdownBindGlobal();
    return DROPDOWNS[merged.name];
}

function dropdownIsOpen(name) {
    const cfg = dropdownConfig(name);
    const root = cfg ? document.getElementById(cfg.root) : null;
    return !!(root && root.classList && root.classList.contains('is-open'));
}

function dropdownAnyOpen() {
    return Object.keys(DROPDOWNS).some(name => dropdownIsOpen(name));
}

function dropdownOpen(name) {
    const cfg = dropdownConfig(name);
    const root = cfg ? document.getElementById(cfg.root) : null;
    if (!cfg || !root) return false;

    Object.keys(DROPDOWNS).forEach(other => { if (other !== name) dropdownClose(other); });
    root.classList.add('is-open');

    const trigger = document.getElementById(cfg.trigger);
    if (trigger) trigger.setAttribute('aria-expanded', 'true');
    return true;
}

function dropdownClose(name) {
    const cfg = dropdownConfig(name);
    const root = cfg ? document.getElementById(cfg.root) : null;
    if (!cfg || !root) return false;
    if (!root.classList || !root.classList.contains('is-open')) return false;

    root.classList.remove('is-open');
    const trigger = document.getElementById(cfg.trigger);
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    return true;
}

/** 收起所有清單；回傳有幾多個真的由「開」變「關」（Escape 用） */
function dropdownCloseAll() {
    return Object.keys(DROPDOWNS).reduce((count, name) => {
        return dropdownClose(name) ? count + 1 : count;
    }, 0);
}

function dropdownToggle(name) {
    return dropdownIsOpen(name) ? (dropdownClose(name), false) : dropdownOpen(name);
}

function dropdownSelect(name, value) {
    const cfg = dropdownConfig(name);
    if (!cfg) return false;

    dropdownSetValue(name, value);
    dropdownClose(name);

    const trigger = document.getElementById(cfg.trigger);
    if (trigger && typeof trigger.focus === 'function') trigger.focus();
    if (typeof cfg.onChange === 'function') cfg.onChange(String(value == null ? '' : value));
    return true;
}

/** 目前選取值：以隱藏 <input> 為準（同原本 select.value 一樣係 DOM 真相） */
function dropdownGetValue(name) {
    const cfg = dropdownConfig(name);
    if (!cfg) return '';
    const input = cfg.input ? document.getElementById(cfg.input) : null;
    if (input) return String(input.value == null ? '' : input.value).trim();
    return String(cfg.selected == null ? '' : cfg.selected).trim();
}

/** 只更新選取值同顯示，唔會觸發 onChange（渲染 / 初始化用） */
function dropdownSetValue(name, value) {
    const cfg = dropdownConfig(name);
    if (!cfg) return false;

    const next = String(value == null ? '' : value).trim();
    cfg.selected = next;

    if (cfg.input) {
        const input = document.getElementById(cfg.input);
        if (input) input.value = next;
    }

    const menu = document.getElementById(cfg.menu);
    if (menu && typeof menu.querySelectorAll === 'function') {
        const options = menu.querySelectorAll('[data-dropdown-value]');
        for (let i = 0; i < options.length; i++) {
            const node = options[i];
            const on = String(node.getAttribute('data-dropdown-value') || '') === next;
            node.classList.toggle('is-on', on);
            node.setAttribute('aria-selected', on ? 'true' : 'false');
        }
    }

    dropdownSyncLabel(name);
    return true;
}

function dropdownSyncLabel(name) {
    const cfg = dropdownConfig(name);
    if (!cfg || !cfg.value) return;

    const node = document.getElementById(cfg.value);
    if (!node) return;

    const current = dropdownGetValue(name);
    const items = cfg.items || [];
    let label = '';
    for (let i = 0; i < items.length; i++) {
        if (String(items[i].value) === current) { label = String(items[i].label); break; }
    }

    node.textContent = label || current || '請選擇';
    node.classList.toggle('is-placeholder', !label);
}

/** 重新渲染清單內容（items = [{ value, label }]） */
function dropdownSetOptions(name, items, currentValue) {
    const cfg = dropdownConfig(name);
    if (!cfg) return false;

    cfg.items = (Array.isArray(items) ? items : [])
        .filter(item => item && item.value !== undefined && item.value !== null);

    const menu = document.getElementById(cfg.menu);
    if (menu) {
        menu.innerHTML = cfg.items.length
            ? cfg.items.map(item => {
                const on = String(item.value) === String(currentValue == null ? '' : currentValue);
                return '<button class="class-picker__option' + (on ? ' is-on' : '') + '" type="button"' +
                    ' role="option" aria-selected="' + (on ? 'true' : 'false') + '"' +
                    ' data-dropdown-value="' + dropdownEscape(item.value) + '">' +
                    '<span class="class-picker__option-label">' + dropdownEscape(item.label) + '</span>' +
                    '<span class="class-picker__option-check" data-icon="check" data-icon-size="14"></span>' +
                    '</button>';
            }).join('')
            : '<div class="class-picker__empty">暫無可選項目</div>';
        if (typeof hydrateIcons === 'function') hydrateIcons(menu);
    }

    dropdownSetValue(name, currentValue);
    return true;
}

function dropdownBindGlobal() {
    if (dropdownGlobalBound) return;
    dropdownGlobalBound = true;

    // 點擊清單以外任何位置 → 收起（點觸發按鈕本身唔會即刻被收起）
    document.addEventListener('click', event => {
        Object.keys(DROPDOWNS).forEach(name => {
            const cfg = DROPDOWNS[name];
            const root = document.getElementById(cfg.root);
            if (root && typeof root.contains === 'function' && root.contains(event.target)) return;
            dropdownClose(name);
        });
    });

    // Escape：先收清單。用 capture + stopPropagation，令外層面板（班級選擇視窗）
    // 唔會因為同一個 Escape 而一併關閉。
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        if (dropdownCloseAll() === 0) return;
        event.stopPropagation();
    }, true);
}
