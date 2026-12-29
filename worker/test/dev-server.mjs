// ============================================================
// 離線開發伺服器（可選）
//
// 用真實的 Worker 程式碼（src/index.js）＋ in-memory 假 D1，
// 在本機起一個跟正式 API 完全同款的 HTTP 服務，方便前端離線測試。
//
//   node test/dev-server.mjs          # http://127.0.0.1:8787
//   PORT=9000 node test/dev-server.mjs
//
// ⚠ 只供本機測試：資料存在記憶體，重啟即清空，並非正式 D1。
//    正式環境請用 `npx wrangler dev`（會連接真實 / 本機 Miniflare D1）。
// ============================================================

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import worker from '../src/index.js';
import { createFakeD1, createFakeKV } from './fake-d1.mjs';

const DEFAULT_ORIGINS = [
    'http://127.0.0.1:5500',
    'http://localhost:5500',
    'http://localhost:5173',
    'http://127.0.0.1:8080',
    'http://localhost:8080'
].join(',');

export function createDevServer(options) {
    const opts = options || {};
    const { DB, state } = createFakeD1();
    const { KV: TIMETABLE_KV, state: kvState } = createFakeKV();
    const env = {
        DB,
        TIMETABLE_KV,
        RESEND_API_KEY: opts.resendApiKey || 'local-dev-resend-key',
        JWT_SECRET: opts.jwtSecret || 'local-dev-secret',
        ALLOWED_ORIGINS: opts.allowedOrigins || DEFAULT_ORIGINS,
        RESEND_FROM: opts.resendFrom || 'no-reply@pcmstimetable.com',
        ADMIN_EMAILS: opts.adminEmails || 'admin-one@example.com,admin-two@example.com'
    };

    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const hasBody = chunks.length > 0;

        const url = 'http://' + (req.headers.host || '127.0.0.1') + req.url;
        const request = new Request(url, {
            method: req.method,
            headers: req.headers,
            body: hasBody ? Buffer.concat(chunks) : undefined
        });

        let response;
        try {
            response = await worker.fetch(request, env, {});
        } catch (error) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'HARNESS_ERROR', message: String(error && error.message || error) }));
            return;
        }

        const headers = {};
        response.headers.forEach((value, key) => { headers[key] = value; });
        const body = Buffer.from(await response.arrayBuffer());
        res.writeHead(response.status, headers);
        res.end(body);
    });

    return { server, env, state, kvState };
}

/** 回傳 { server, url, state, close() }，port = 0 時由系統分配 */
export function startDevServer(options) {
    const { server, env, state, kvState } = createDevServer(options);
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen((options && options.port) || 0, '127.0.0.1', () => {
            const address = server.address();
            resolve({
                server,
                env,
                state,
                kvState,
                url: 'http://127.0.0.1:' + address.port,
                close: () => new Promise(done => {
                    // 先切斷 keep-alive 連線，否則 Windows 上關閉 handle 時會觸發 libuv 斷言
                    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
                    server.close(done);
                })
            });
        });
    });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
    const port = Number(process.env.PORT || 8787);
    const started = await startDevServer({ port });
    console.log('[dev-server] 離線 API 已啟動：' + started.url);
    console.log('[dev-server] 資料只存在記憶體，重啟即清空。正式測試請用 npx wrangler dev。');
}
