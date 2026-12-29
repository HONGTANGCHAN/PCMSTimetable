// ============================================================
// 設定頁靜態內容（純資料，不連接雲端或後端）
// ============================================================

const PROFILE_APP_NAME = '我的課表';
const PROFILE_SUPPORT_EMAIL = 'contact@pcmstimetable.com';
const PROFILE_LEGAL_UPDATED = '2026-10-04';
const PROFILE_RESPONSE_HOURS = '2 個工作天';

const PROFILE_LICENSE_NAME = 'Creative Commons 姓名標示－相同方式分享 4.0 國際（CC BY-SA 4.0）';
const PROFILE_LICENSE_URL = 'https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hant';
const PROFILE_LICENSE_REPO = 'PCMSTimetable';
const PROFILE_SITE_URL = 'https://pcmstimetable.com';

const PROFILE_INVITE_TITLE = '邀請你一起用「我的課表」';
const PROFILE_INVITE_TEXT = '我正在使用「我的課表」來管理我的課表和考試，邀請你也來試試！';
const PROFILE_ABOUT_DESC = '可替換示範資料的課表工具，整理上課時間、假期倒數與校曆活動。';
const PROFILE_DEVELOPER_PANEL_TITLE = '開發者';

const PROFILE_DEVELOPER_MEMBERS = [
    {
        name: 'Ray Cheung',
        tag: '維護者',
        verified: true,
        avatar: 'assets/images/book-logo.svg',
        socials: [
            { icon: 'github', label: 'GitHub', url: 'https://github.com/RayCheungCheung' }
        ]
    },
    {
        name: 'Chan Hong Tang',
        tag: '維護者',
        verified: true,
        avatar: 'assets/images/book-logo.svg',
        socials: [
            { icon: 'github', label: 'GitHub', url: 'https://github.com/HONGTANGCHAN' }
        ]
    }
];

const PROFILE_FAQ = [
    {
        q: '課表資料在哪裡修改？',
        a: '示範班級、假期與活動集中在 data/demo-data.js；登入後屬於你帳號的課表則儲存在 Cloudflare D1，經 API 讀寫。'
    },
    {
        q: '一定要登入嗎？',
        a: '不需要。未登入時使用內建示範課表；登入後課表會儲存在你的雲端帳號，換裝置登入都讀得返。'
    },
    {
        q: '為什麼可以離線使用？',
        a: '示範資料已內建在專案檔案中；登入後的雲端課表亦會在本機留一份快取。Service Worker 快取介面資源，短暫離線仍可顯示已載入過的畫面。'
    },
    {
        q: '如何切換班級？',
        a: '開啟右上角設定，進入「班級與課表」，選擇示範班級或輸入自訂班級後按套用即可。'
    },
    {
        q: '設定會保存嗎？',
        a: '會。班級、主題與私隱偏好只保存在目前瀏覽器的本機儲存空間，不會上傳。'
    },
    {
        q: '如何清除快取？',
        a: '到「儲存空間及數據」按「清除快取並重新載入」。這只會移除介面快取，不會刪除你的本機設定。'
    },
    {
        q: '回報問題之後會怎樣處理？',
        a: '可在「設定 → 聯絡支持」直接提交，內容會經伺服器寄到支援信箱；一般會在 ' + PROFILE_RESPONSE_HOURS + ' 內回覆。'
    },
    {
        q: '為什麼收不到驗證碼？',
        a: '請先檢查垃圾郵件箱，確認 60 秒內沒有重複發送，並檢查網絡連接。如果仍然收不到，建議改用其他 Email 再試。'
    },
    {
        q: '如何登出帳號？',
        a: '登入後可從帳號面板底部的「登出」按鈕登出。登出後本機快取會保留，重新登入即可同步雲端資料。'
    },
    {
        q: '天氣和暴雨警告的資料來自哪裡？',
        a: '天氣資料來自 Open-Meteo；暴雨警告和颱風信號來自澳門地球物理暨氣象局（SMG）的 RSS 來源。'
    },
    {
        q: '為什麼沒有「老師拖堂排行榜」了？',
        a: '此功能正在重新設計中，之後可能會以全新面貌回歸，目前版本暫時移除。'
    },
    {
        q: '如何把 App 安裝到手機桌面？',
        a: '這是 PWA 應用。在手機瀏覽器開啟後，點擊「加到主畫面」即可像原生 App 一樣使用。'
    },
    {
        q: '忘記密碼怎麼辦？',
        a: '目前暫未提供自助找回密碼功能，請透過「設定 → 聯絡支持」聯絡我們，由人工協助處理。'
    }
];

const PROFILE_FEEDBACK_TYPES = [
    { value: 'bug', label: '功能異常 / 錯誤回報' },
    { value: 'data', label: '示範資料有誤' },
    { value: 'ui', label: '界面與使用體驗' },
    { value: 'feature', label: '功能建議' },
    { value: 'performance', label: '效能 / 卡頓' },
    { value: 'other', label: '其他' }
];

const PROFILE_PRIVACY_KEY = 'profile_privacy_v1';
const PROFILE_PRIVACY_DEFAULTS = {
    compactMode: false,
    reducedMotion: false,
    analytics: false
};

const PROFILE_PRIVACY_ITEMS = [
    {
        key: 'compactMode',
        label: '精簡排列',
        desc: '減少卡片之間的視覺留白，讓同一個畫面容納更多資訊。'
    },
    {
        key: 'reducedMotion',
        label: '減少動態效果',
        desc: '減少卡片淡入與滑動過場，保留較穩定的閱讀體驗。'
    },
    {
        key: 'analytics',
        label: '本機使用統計',
        desc: '只在這個瀏覽器記錄功能使用次數，資料不會離開裝置。'
    }
];

const PROFILE_LEGAL_DOCS = {
    privacy: {
        title: '隱私政策',
        sections: [
            {
                h: '註冊與登入',
                p: [
                    '註冊或登入時，你提供的 Email、姓名與密碼會傳送到 Cloudflare Workers。',
                    '密碼使用 PBKDF2 雜湊後才寫入 Cloudflare D1，系統不會儲存明文密碼。'
                ]
            },
            {
                h: '雲端服務',
                p: [
                    '登入後，你的課表、班級與偏好設定會儲存在 Cloudflare D1 資料庫，以便跨裝置讀取。'
                ]
            },
            {
                h: '本機儲存',
                p: [
                    'JWT 登入憑證、課表快取、主題偏好與其他介面設定會保存在瀏覽器的 localStorage。'
                ]
            },
            {
                h: '第三方服務',
                p: [
                    '本服務使用 Resend 發送註冊驗證碼與意見回饋郵件，並使用 Open-Meteo 取得天氣與溫度資料。'
                ]
            },
            {
                h: '意見回饋',
                p: [
                    '當你提交意見回饋時，填寫的 Email、回饋類型與內容會經 Cloudflare Workers 轉發至管理員信箱。'
                ]
            }
        ]
    },
    terms: {
        title: '服務條款',
        sections: [
            {
                h: '服務內容',
                p: [
                    '本服務提供課表、假期倒數、天氣資訊與管理員後台等功能。'
                ]
            },
            {
                h: '使用規則',
                p: [
                    '使用者不得利用本服務從事違法、干擾他人或破壞系統運作的行為。'
                ]
            },
            {
                h: '變更權利',
                p: [
                    '開發者保留隨時調整、暫停或移除部分服務與功能的權利。'
                ]
            }
        ]
    },
    disclaimer: {
        title: '免責聲明',
        sections: [
            {
                h: '資料性質',
                p: [
                    '班級、課表、假期與活動資料均為示範內容，僅供展示與測試。',
                    '這些內容並非任何學校或政府機關的正式公告。'
                ]
            },
            {
                h: '資料準確性',
                p: [
                    '本服務不保證示範資料的完整性、即時性或準確性。'
                ]
            },
            {
                h: '使用責任',
                p: [
                    '使用者應自行判斷資料是否適合其用途；開發者不承擔因使用或無法使用本服務而造成的任何直接或間接損失。'
                ]
            }
        ]
    },
    licensing: {
        title: '授權與許可',
        sections: [
            {
                h: '開源授權',
                p: [
                    '除另有標示外，本專案內容以 ' + PROFILE_LICENSE_NAME + ' 提供，署名為 ' + PROFILE_LICENSE_REPO + '。',
                    '授權條款：' + PROFILE_LICENSE_URL
                ]
            },
            {
                h: '姓名標示',
                p: [
                    '轉載或改作時請保留 PCMSTimetable 名稱與本授權聲明。'
                ]
            },
            {
                h: '第三方服務與素材',
                p: [
                    'Cloudflare、Resend、Open-Meteo 及其他第三方服務或素材，依其各自的條款與授權提供。'
                ]
            }
        ]
    }
};
