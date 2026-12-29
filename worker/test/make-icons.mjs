// ============================================================
// 產生 App 圖標（favicon / PWA / apple-touch-icon）
//
// 唯一來源：assets/images/book-logo.svg
//   ＝ 頂部標題、Splash、關於頁共用的書本 Logo（已去背，只有白色書本）
// 所以瀏覽器分頁與手機桌面的圖標，一定同 App 內顯示的一模一樣，
// 而且全部透明背景（無黑底方塊）。
//
// 執行：node test/make-icons.mjs（或 cd worker && npm run icons）
// 用 wrangler 內附的 sharp 做 SVG 點陣化，唔需要額外安裝套件。
// ============================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const source = path.join(repoRoot, 'assets', 'images', 'book-logo.svg');
const outputDir = path.join(repoRoot, 'assets', 'icons');
const DENSITY = 1024;

const TARGETS = [
    // 16 / 32px 的書本線條比一個像素更細，純縮圖會變成灰色一團；
    // 輕微提升對比令線條保持清晰（背景透明，不會產生色邊）。
    { file: 'book-logo-16.png', size: 16, boost: true },
    { file: 'book-logo-32.png', size: 32, boost: true },
    { file: 'book-logo-48.png', size: 48 },
    { file: 'book-logo-180.png', size: 180 },
    { file: 'book-logo-192.png', size: 192 },
    { file: 'book-logo-512.png', size: 512 }
];

fs.mkdirSync(outputDir, { recursive: true });

for (const target of TARGETS) {
    let pipeline = sharp(source, { density: DENSITY })
        .resize(target.size, target.size, { fit: 'fill' });

    if (target.boost) pipeline = pipeline.linear(1.4, -12);

    const buffer = await pipeline.png({ compressionLevel: 9 }).toBuffer();
    fs.writeFileSync(path.join(outputDir, target.file), buffer);
    console.log('  ' + target.file.padEnd(22) + target.size + 'x' + target.size +
        '  ' + (buffer.length / 1024).toFixed(1) + ' KB');
}

console.log('\n圖標已由 assets/images/book-logo.svg 重新產生（透明背景、無黑底）。');
