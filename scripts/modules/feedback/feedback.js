// ============================================================
// 回饋 / 聯絡
//
// 表單經 apiRequest 送到 Worker 的 POST /api/feedback；
// 已登入時自動帶上 Bearer token，未登入時仍可直接提交。
// ============================================================

const FEEDBACK_CONTENT_MAX = 500;

let feedbackBusy = false;
let feedbackCloseTimer = null;

function feedbackAlert(message, type) {
    const box = document.getElementById('feedback-alert');
    if (!box) return;
    box.textContent = message || '';
    box.className = 'feedback-alert' + (message ? ' is-on is-' + (type || 'error') : '');
}

function feedbackSetBusy(busy) {
    feedbackBusy = !!busy;
    const submit = document.getElementById('feedback-submit');
    if (!submit) return;
    submit.disabled = feedbackBusy;
    submit.textContent = feedbackBusy ? '發送中…' : '提交';
}

function feedbackUpdateCount() {
    const input = document.getElementById('feedback-content');
    const count = document.getElementById('feedback-count');
    if (!input || !count) return;
    const length = Array.from(String(input.value || '')).length;
    count.textContent = Math.min(length, FEEDBACK_CONTENT_MAX) + ' / ' + FEEDBACK_CONTENT_MAX;
}

function feedbackCurrentEmail() {
    const user = (typeof apiCurrentUser === 'function') ? apiCurrentUser() : null;
    return (user && user.username) ? String(user.username) : '';
}

function feedbackClearForm() {
    ['feedback-email', 'feedback-content'].forEach(id => {
        const field = document.getElementById(id);
        if (field) field.value = '';
    });
    const type = document.getElementById('feedback-type');
    if (type) type.value = 'bug';
    feedbackUpdateCount();
}

function feedbackOpen() {
    const overlay = document.getElementById('feedback-overlay');
    if (!overlay) return false;

    clearTimeout(feedbackCloseTimer);
    feedbackCloseTimer = null;
    feedbackAlert('');
    feedbackSetBusy(false);

    const email = document.getElementById('feedback-email');
    const currentEmail = feedbackCurrentEmail();
    if (email && currentEmail) email.value = currentEmail;

    overlay.classList.add('active');
    feedbackUpdateCount();
    const focusTarget = (email && !email.value) ? email : document.getElementById('feedback-content');
    if (focusTarget && typeof focusTarget.focus === 'function') {
        setTimeout(() => focusTarget.focus(), 60);
    }
    return true;
}

function feedbackClose(event) {
    if (event && event.target !== event.currentTarget) return;
    if (feedbackBusy) return;
    const overlay = document.getElementById('feedback-overlay');
    if (overlay) overlay.classList.remove('active');
    feedbackAlert('');
}

function feedbackSubmit() {
    if (feedbackBusy) return;

    const emailNode = document.getElementById('feedback-email');
    const typeNode = document.getElementById('feedback-type');
    const contentNode = document.getElementById('feedback-content');
    const email = String(emailNode ? emailNode.value : '').trim().toLowerCase();
    const type = String(typeNode ? typeNode.value : '').trim();
    const content = String(contentNode ? contentNode.value : '').trim();

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        feedbackAlert('請輸入有效的 Email。');
        return;
    }
    if (['bug', 'feature', 'other'].indexOf(type) === -1) {
        feedbackAlert('請選擇有效的回饋類型。');
        return;
    }
    if (!content) {
        feedbackAlert('請輸入回饋內容。');
        return;
    }
    if (Array.from(content).length > FEEDBACK_CONTENT_MAX) {
        feedbackAlert('回饋內容不可超過 ' + FEEDBACK_CONTENT_MAX + ' 字。');
        return;
    }

    feedbackSetBusy(true);
    feedbackAlert('');

    apiRequest('/api/feedback', {
        method: 'POST',
        body: { email: email, type: type, content: content }
    }).then(payload => {
        const message = (payload && payload.message) || '已收到您的回饋，我們會盡快處理！';
        feedbackAlert(message, 'ok');
        feedbackCloseTimer = setTimeout(() => {
            feedbackClearForm();
            feedbackSetBusy(false);
            const overlay = document.getElementById('feedback-overlay');
            if (overlay) overlay.classList.remove('active');
            feedbackAlert('');
            if (typeof profileToast === 'function') profileToast(message);
        }, 900);
    }).catch(error => {
        feedbackAlert(error && error.message ? error.message : '提交失敗，請稍後再試。');
    }).then(() => {
        if (!feedbackCloseTimer) feedbackSetBusy(false);
    });
}

function initFeedback() {
    const form = document.getElementById('feedback-form');
    if (form) {
        form.addEventListener('submit', event => {
            event.preventDefault();
            feedbackSubmit();
        });
    }

    const overlay = document.getElementById('feedback-overlay');
    if (overlay) {
        overlay.addEventListener('click', event => {
            if (event.target === overlay) feedbackClose();
        });
    }

    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        const node = document.getElementById('feedback-overlay');
        if (!node || !node.classList.contains('active')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        feedbackClose();
    }, true);

    feedbackUpdateCount();
}
