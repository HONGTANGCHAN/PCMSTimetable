// ============================================================
// 天氣警告解析回歸測試（純前端 weather.js，無需瀏覽器／網絡）
//
// 背景：SMG 的熱帶氣旋警告 RSS 內文一定有日期（例：2026-10-03）。
//       舊寫法用裸數字比對信號級別，會將日期中的「-10」誤讀成十號風球，
//       亦會將時間「11:00」誤讀成一號風球。
//
// 執行：node test/weather-signal.mjs
// ============================================================

import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

let failures = 0;
function check(name, condition, extra) {
    if (condition) { console.log('  ok  ' + name); return; }
    failures++;
    console.log('FAIL  ' + name, extra === undefined ? '' : extra);
}

/* ---------- 最小 XML DOM 模擬（只支援 weather.js 會用到的 API） ---------- */

function parseFields(block) {
    const fields = {};
    ['title', 'description', 'category', 'guid'].forEach(name => {
        const match = new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>').exec(block);
        if (match) fields[name] = match[1].replace(/<!\[CDATA\[|\]\]>/g, '');
    });
    return fields;
}

class FakeNode {
    constructor(text) { this.textContent = text; }
}

class FakeElement {
    constructor(fields) { this.fields = fields; }
    getElementsByTagName(tag) {
        const value = this.fields[tag];
        return value === undefined ? [] : [new FakeNode(value)];
    }
}

class FakeDoc {
    constructor(xml) {
        this.xml = xml;
        this.items = Array.from(xml.matchAll(/<item>([\s\S]*?)<\/item>/g)).map(m => m[1]);
    }
    querySelector(selector) {
        return /parsererror/.test(selector) && /<parsererror/.test(this.xml) ? {} : null;
    }
    getElementsByTagName(tag) {
        if (tag === 'item') return this.items.map(block => new FakeElement(parseFields(block)));
        return [];
    }
    get documentElement() {
        return new FakeElement(parseFields(this.xml));
    }
}

/* ---------- 載入真正的 weather.js ---------- */

const sandbox = {
    console,
    DOMParser: class { parseFromString(xml) { return new FakeDoc(xml); } },
    document: { getElementById: () => null },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: () => Promise.reject(new Error('不應在測試中發網絡請求'))
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(
    fs.readFileSync(path.join(repoRoot, 'scripts/modules/weather/weather.js'), 'utf8'),
    sandbox,
    { filename: 'scripts/modules/weather/weather.js' }
);

function rss(title, description, guid) {
    return '<?xml version="1.0" encoding="UTF-8"?><rss><channel>' +
        '<item><title>' + title + '</title>' +
        '<description>' + description + '</description>' +
        '<guid>' + (guid || 'http://rss.smg.gov.mo/c_WSignal_rss.xml') + '</guid></item>' +
        '</channel></rss>';
}

function parse(xml) {
    sandbox.__xml = xml;
    return vm.runInContext('weatherParseWarnings(__xml)', sandbox);
}

function typhoonLevel(list) {
    const hit = (list || []).find(item => item.type === 'typhoon');
    return hit ? hit.level : null;
}

/* ---------- 個案 ---------- */

const dated = parse(rss(
    '熱帶氣旋警告信號',
    '2026-10-03 11:00 現時沒有熱帶氣旋警告信號生效，天氣大致多雲。'
));
check('只有日期、沒有風球字眼 → 不應顯示風球', typhoonLevel(dated) === null, dated);

const datedGuid = parse(rss(
    '天氣警告',
    '現時沒有熱帶氣旋警告信號生效。',
    'http://rss.smg.gov.mo/c_WSignal_rss.xml?id=2026-10-03'
));
check('guid 內的日期不應觸發風球', typhoonLevel(datedGuid) === null, datedGuid);

const clockOnly = parse(rss('天氣警告', '現時時間 11:30，並無熱帶氣旋警告。'));
check('時間 11:30 不應觸發一號風球', typhoonLevel(clockOnly) === null, clockOnly);

const signalOne = parse(rss('熱帶氣旋警告', '現時一號風球生效。'));
check('一號風球 → signal-1', typhoonLevel(signalOne) === 'signal-1', signalOne);

const signalThree = parse(rss('熱帶氣旋警告', '現時三號風球生效。'));
check('三號風球 → signal-3', typhoonLevel(signalThree) === 'signal-3', signalThree);

const signalEight = parse(rss('熱帶氣旋警告', '現時八號風球生效。'));
check('八號風球 → signal-8', typhoonLevel(signalEight) === 'signal-8', signalEight);

const signalNine = parse(rss('熱帶氣旋警告', '現時九號風球生效。'));
check('九號風球 → signal-9', typhoonLevel(signalNine) === 'signal-9', signalNine);

const signalTen = parse(rss('熱帶氣旋警告', '現時十號風球生效。'));
check('十號風球 → signal-10', typhoonLevel(signalTen) === 'signal-10', signalTen);
check('十號風球顯示文字正確',
    (signalTen.find(item => item.type === 'typhoon') || {}).label === '10號風球', signalTen);

const english = parse(rss('Tropical Cyclone Warning', 'TROPICAL CYCLONE SIGNAL NO. 3 IS IN FORCE.'));
check('英文 SIGNAL NO. 3 → signal-3', typhoonLevel(english) === 'signal-3', english);

const englishTen = parse(rss('Tropical Cyclone Warning', 'TROPICAL CYCLONE SIGNAL 10 IS IN FORCE.'));
check('英文 SIGNAL 10 → signal-10', typhoonLevel(englishTen) === 'signal-10', englishTen);

const blackRain = parse(rss('暴雨警告', '現時黑色暴雨警告生效。'));
check('黑色暴雨警告仍可正確識別',
    (blackRain.find(item => item.type === 'rain') || {}).level === 'black', blackRain);

const allClear = parse(rss('天氣警告', '現時沒有熱帶氣旋警告信號，亦沒有暴雨警告。'));
check('完全沒有警告 → 無任何項目', allClear.length === 0, allClear);

/* ---------- 真實個案：2026-10-03 抓取的 SMG RSS ----------
 * 當時官方內容為「現時並沒有熱帶氣旋信號」，即完全沒有風球；
 * 但同一段文字包含 2026-10-03、2025-10-05、2026-09-13 等日期，
 * 舊寫法會由「-10-」誤讀出十號風球。 */
const REAL_FEED_DESCRIPTION =
    '<![CDATA[<table border="1">' +
    '<tr><th> 警告類型 </th><th> 最近更新時間 </th><th> 內容 </th></tr>' +
    '<tr><td><a href="https://www.smg.gov.mo/zh/subpage/28/typhoon-main">熱帶氣旋</a></td>' +
    '<td>2026-09-03 23:00</td><td>現時並沒有熱帶氣旋信號。</td></tr>' +
    '<tr><td><a href="https://www.smg.gov.mo/zh/subpage/33/rainstorm-main">暴雨</a></td>' +
    '<td>2026-10-03 09:25</td><td>現時沒有暴雨警告信號。</td></tr>' +
    '<tr><td><a href="https://www.smg.gov.mo/zh/subpage/35/monsoon-main">強烈季候風</a></td>' +
    '<td>2026-09-13 14:20</td><td>現時沒有季候風黑球警告。</td></tr>' +
    '<tr><td><a href="https://www.smg.gov.mo/zh/subpage/36/stormsurge-main">風暴潮</a></td>' +
    '<td>2025-10-05 13:00</td><td>現時沒有風暴潮警告。</td></tr>' +
    '<tr><td><a href="https://www.smg.gov.mo/zh/subpage/210/tsunami-main">海嘯</a></td>' +
    '<td>2023-01-17 12:27</td><td>現時沒有海嘯警告信號。</td></tr></table>]]>';

const realFeed = parse(rss(
    '澳門於2026年10月03日10時45分發出之天氣警告',
    REAL_FEED_DESCRIPTION
));
check('真實 SMG RSS（2026-10-03，無任何信號）→ 不顯示風球',
    typhoonLevel(realFeed) === null, realFeed);
check('真實 SMG RSS → 不顯示暴雨警告',
    !realFeed.some(item => item.type === 'rain'), realFeed);

console.log(failures === 0 ? '\nALL PASS' : '\n' + failures + ' FAILED');
process.exit(failures === 0 ? 0 : 1);
