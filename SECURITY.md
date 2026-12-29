# 安全政策

## 回報安全問題

請不要在公開 issue 張貼 API Key、密碼、JWT、個資、資料庫匯出檔或可直接利用的漏洞細節。
請寄信到 `contact@pcmstimetable.com`，並在標題註明「Security」，我們會在確認後再安排公開說明。

## 提交前檢查

- 不要提交 `worker/.dev.vars`、`.env`、`worker/.wrangler/`、`node_modules/` 或任何正式部署輸出。
- 不要把 `RESEND_API_KEY`、`JWT_SECRET`、管理員密碼、正式 D1 / KV ID 或使用者資料寫進原始碼、測試或文件。
- 正式環境的種子資料、真實教師／學生姓名與個人照片不應放入公開 repo；請使用合成資料。
- 若密鑰曾經外洩或曾被提交，請立即撤銷並重新產生，再更新 Cloudflare Worker secret。
