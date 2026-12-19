# 2026-08-24/25 全面審計與修復記錄

> 對 go-member 的完整安全/架構/UI-UX 審計 + 三階段修復(15 PR,全數 k3 code-review APPROVE 並合併)。
> 本目錄為歷史記錄;所有發現皆已修復(見狀態欄),作為未來改動的參考。

## 修復總帳

| PR | 內容 | 對應審計發現 | 狀態 |
|----|------|------------|------|
| #13 | mock 後門改 ENABLE_DEV_MOCKS 旗標 | P1-3(準 P0,已實測免費開通) | ✅ merged |
| #15 | OAuth redirect 白名單(含 Critical 繞過修復) | P1-2 | ✅ merged |
| #16 | JWT HS256 移除 + 不留公開 secret | P1-4 | ✅ merged |
| #17 | admin stored XSS + 硬編碼憑證 + CSP 收緊 | P1-5 / P0-1,5 | ✅ merged |
| #18 | 內部端點 + gRPC X-Internal-Key 認證 | P1-1 | ✅ merged |
| #20 | banned 全面封鎖 + JWT typ claim | P1-6 / P1-7 | ✅ merged |
| #21 | 配額 Lua 原子化 + tier DB 解析 | P1-9 | ✅ merged |
| #22 | displayName/JWT 一致/密碼規則/zod 中文 | E2E F1/F4/F7 + P1-2 | ✅ merged |
| #23 | login redirect + token URL 清理 + VIP CTA | P0-2 / P2-5 / P1-5,6 | ✅ merged |
| #24 | OAuth authorize 死流程 | P1-8 | ✅ merged |
| #25 | compose 硬化 + per-email rate limit + audit log | P2-13 / P2-1 / P2-12 | ✅ merged |
| #26 | 付款 race + 金額核對 + trustProxy + 郵件 escape | P2-7 / P2-9 / P2-11 / P2-8 | ✅ merged |
| #27 | 文件漂移修正 | 文件漂移 6/7 | ✅ merged |
| #28 | 登入 per-IP + /bind 限 key | P2-2 / P2-6 | ✅ merged |
| #29 | OAuth PKCE(RFC 7636) | P2-3 | ✅ merged |
| #30 | 申請文案統一「立即啟用」 | S1-9 / P0-3 | ✅ merged |

## 剩餘(列 Sprint 3,尚未實作)

- P2-10 CSP scriptSrc nonce 遷移(全站 inline script 改造)
- P2-5 refresh token 改 httpOnly cookie(登入/SSO 流程改造)
- 部署 rollout:INTERNAL_API_KEY / TRUST_PROXY / JWT_PRIVATE_KEY_PATH(見 a2a-dev IMAC-DEPLOY-RUNBOOK §6b)

## 文件

- [backend-audit.md](backend-audit.md) — 後端安全/架構審計(含 P1/P2 詳細發現與修法)
- [frontend-static-audit.md](frontend-static-audit.md) — 前端 UI/UX 審計(P0/P1/P2)
- [AUDIT-REPORT.md](AUDIT-REPORT.md) — 三軌合併總報告
- [REMEDIATION-PLAN.md](REMEDIATION-PLAN.md) — 處置評估與修復計畫(含決策待辦 D1-D7)
- [pr-review.md](pr-review.md) — k3 逐輪 code-review 記錄(含 Critical 繞過發現)
- [shots/](shots/) — E2E 實測截圖(申請/登入/dashboard/checkout/admin)
