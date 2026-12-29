// ============================================================
// 應用程式設定 —— 對外分享網址的「唯一真實來源」
// ============================================================
//
// ⚠ 為何要硬編正式網域？
//   「邀請朋友」舊寫法係 `location.href` 去掉 query / hash。
//   後果：在本機開發（http://127.0.0.1:5500 或 http://localhost:xxx）產生嘅
//   邀請連結全部指向本機，複製或分享出去之後，對方一撳只會見到「無法連線」。
//   所以邀請連結一律以下面嘅 siteUrl 為根，唔理當前瀏覽器喺邊度開。
//
// 設定方式：把 siteUrl 改成你部署後的正式網址（結尾有無斜線都可以）
// ============================================================

// 本機開發自動連本機 Worker；正式網域一律連正式 API。
// 唔好再喺部署前手動改 apiBaseUrl，避免漏改令正式站打去 127.0.0.1。
function appConfigIsLocalHost() {
    var hostname = '';
    try {
        hostname = (window.location && window.location.hostname)
            ? String(window.location.hostname).toLowerCase()
            : '';
    } catch (error) {
        hostname = '';
    }

    return hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        hostname === '0.0.0.0' ||
        hostname === '::1' ||
        hostname === '[::1]';
}

window.APP_CONFIG = {
    // 正式網域（邀請／對外分享連結一律以此為根）
    siteUrl: 'https://pcmstimetable.com',

    // ============================================================
    // 示範事件開關（月曆用）
    // ============================================================
    // data/demo-data.js 內的 events（「國慶假期（示範）」之類）預設 *唔會* 載入：
    //   · false（預設）→ 月曆只顯示 Cloudflare D1 的真實全局事件；API 失敗只會在
    //     Console 出錯，絕對唔會靜靜地回退成示範事件（免得誤以為真實資料丟失）。
    //   · true → 只有「未登入訪客」會見到示範事件，同時月曆上方會標示
    //     「目前顯示離線示範資料」；已登入用戶仍然只會見到真實事件。
    // 其他示範資料（班級清單、課表）不受此開關影響；假期永遠只讀真實 API。
    // ============================================================
    enableDemoEvents: false,

    // ============================================================
    // 後端 API（Cloudflare Workers + D1）
    // ============================================================
    // 本機（localhost / 127.0.0.1 / [::1]）自動連本機 Worker；
    // 正式環境自動連 Cloudflare Workers 自訂網域。
    // 同時記得同步更新 _headers 的 connect-src，否則 CSP 會擋住請求。
    apiBaseUrl: appConfigIsLocalHost() ? 'http://127.0.0.1:8787' : 'https://api.pcmstimetable.com',

    // 單次 API 請求逾時（毫秒）。逾時只影響該次請求，不會卡住介面。
    apiTimeoutMs: 9000
};

/**
 * 示範事件開關的唯一讀取點（見上面 enableDemoEvents）。
 * 所有模組都應該經此函式判斷，唔好各自寫 `=== true`，
 * 否則一旦漏讀設定就會不小心放行示範資料。
 * 注意：缺乏設定時一律當作 false（fail-closed）。
 */
function appConfigDemoEventsEnabled() {
    const config = (typeof window !== 'undefined' && window.APP_CONFIG) ? window.APP_CONFIG : {};
    return config.enableDemoEvents === true;
}
