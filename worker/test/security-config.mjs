// 靜態部署與前端設定的安全檢查（離線）。
// 執行：node test/security-config.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

let failures = 0;
function check(name, condition, extra) {
    if (condition) { console.log('  ok  ' + name); return; }
    failures++;
    console.log('FAIL  ' + name, extra === undefined ? '' : extra);
}

function read(relative) {
    return fs.readFileSync(path.join(repoRoot, relative), 'utf8');
}

function evaluateAppConfig(hostname) {
    const sandbox = { window: {} };
    if (hostname !== undefined) {
        sandbox.window.location = { hostname };
    }
    vm.createContext(sandbox);
    vm.runInContext(read('scripts/config/app-config.js'), sandbox, {
        filename: 'scripts/config/app-config.js'
    });
    return sandbox.window.APP_CONFIG;
}

// ---------- 1. 前端 API 網址按環境自動切換 ----------
const prodConfig = evaluateAppConfig('pcmstimetable.com');
check('正式網域自動使用正式 API',
    prodConfig.apiBaseUrl === 'https://api.pcmstimetable.com', prodConfig.apiBaseUrl);
const localConfig = evaluateAppConfig('localhost');
check('localhost 自動使用本機 API',
    localConfig.apiBaseUrl === 'http://127.0.0.1:8787', localConfig.apiBaseUrl);
const loopbackConfig = evaluateAppConfig('127.0.0.1');
check('127.0.0.1 自動使用本機 API',
    loopbackConfig.apiBaseUrl === 'http://127.0.0.1:8787', loopbackConfig.apiBaseUrl);
const ipv6Config = evaluateAppConfig('::1');
check('IPv6 loopback 自動使用本機 API',
    ipv6Config.apiBaseUrl === 'http://127.0.0.1:8787', ipv6Config.apiBaseUrl);
const fallbackConfig = evaluateAppConfig(undefined);
check('無 location 時預設正式 API',
    fallbackConfig.apiBaseUrl === 'https://api.pcmstimetable.com', fallbackConfig.apiBaseUrl);

// ---------- 2. CSP connect-src ----------
const headers = read('_headers');
const cspLine = headers.split(/\r?\n/).find(line => line.includes('Content-Security-Policy:')) || '';
const connectMatch = /connect-src\s+([^;]+)/.exec(cspLine);
const connectSrc = connectMatch ? connectMatch[1] : '';
check('CSP connect-src 包含正式 API',
    connectSrc.includes('https://api.pcmstimetable.com'), connectSrc);
check('CSP connect-src 保留 Open-Meteo',
    connectSrc.includes('https://api.open-meteo.com'), connectSrc);
check('CSP connect-src 已移除本機 API',
    !/http:\/\/(?:127\.0\.0\.1|localhost):8787/.test(connectSrc), connectSrc);

// ---------- 3. 靜態部署封鎖敏感路徑 ----------
const redirects = read('_redirects')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
check('_redirects 語法使用 Cloudflare Pages 支援的狀態碼',
    redirects.length > 0 &&
    redirects.every(line => /^\/\S*\s+\/\S*\s+(?:200|301|302|303|307|308)$/.test(line)),
    redirects);
for (const protectedPath of ['/worker/*', '/.idea/*', '/README.md', '/.env', '/.dev.vars']) {
    check('_redirects 阻擋 ' + protectedPath,
        redirects.some(line => line.startsWith(protectedPath + ' ')),
        redirects);
}
check('404.html 已建立', fs.existsSync(path.join(repoRoot, '404.html')));

// ---------- 4. Git 忽略本機機密與狀態 ----------
const gitignore = read('.gitignore');
for (const pattern of ['.idea/', 'worker/.dev.vars', 'worker/.wrangler/', 'worker/node_modules/', '.env']) {
    check('.gitignore 忽略 ' + pattern, gitignore.includes(pattern), gitignore);
}

// ---------- 5. 前端不應含密鑰或硬編管理員信箱 ----------
const frontendFiles = [];
function collectFrontend(directory) {
    const full = path.join(repoRoot, directory);
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
        const relative = path.posix.join(directory, entry.name);
        if (entry.isDirectory()) collectFrontend(relative);
        else if (/\.(?:js|css|html|json)$/i.test(entry.name) || entry.name === 'service-worker.js') {
            frontendFiles.push(relative);
        }
    }
}
collectFrontend('scripts');
collectFrontend('data');
collectFrontend('styles');
frontendFiles.push('index.html', 'service-worker.js', 'manifest.json');

const leakedResendKey = frontendFiles.find(file => /re_[A-Za-z0-9_]{20,}/.test(read(file)));
check('前端檔案沒有 Resend API Key', !leakedResendKey, leakedResendKey);
const leakedWorkerSecretName = frontendFiles.find(file =>
    /\b(?:RESEND_API_KEY|JWT_SECRET)\b/.test(read(file)));
check('前端檔案沒有後端密鑰名稱', !leakedWorkerSecretName, leakedWorkerSecretName);
const adminEmailSentinel = /admin1@example\.com|admin2@example\.com/i;
const leakedAdminEmail = frontendFiles.find(file => adminEmailSentinel.test(read(file)));
check('前端檔案沒有硬編管理員信箱', !leakedAdminEmail, leakedAdminEmail);

const workerSource = read('worker/src/index.js');
check('Worker 從 env.ADMIN_EMAILS 讀取管理員信箱',
    /\benv\.ADMIN_EMAILS\b/.test(workerSource));
check('Worker 原始碼沒有硬編管理員信箱',
    !adminEmailSentinel.test(workerSource));
check('Worker 支援 RESEND_FROM 環境變數',
    /\benv\.RESEND_FROM\b/.test(workerSource));

if (failures > 0) {
    console.log('\n' + failures + ' security/config check(s) failed');
    process.exit(1);
}
console.log('\nALL SECURITY/CONFIG CHECKS PASS');
