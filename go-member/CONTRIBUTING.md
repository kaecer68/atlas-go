# Contributing — go-member 工作流程規矩（強制）

> 生效日: 2026-08-21
> 適用對象: 所有 agent / 開發者 / 業主在 go-member 的所有變更（code、docs、config、migration、fixtures）

---

## ⚠️ 核心規矩（違反 = 直接退回）

**所有變更必須依序完成：**

```
1. 開 branch（feature/fix/docs-xxx）
2. 實作 + 本地驗證（typecheck + lint + 相關測試）
3. 跑完整 CI：make ci-full（全部綠）
4. 開 Pull Request → GitHub CI（ci.yml + ssot-check.yml）全綠
5. PR 審查通過 → merge 回 main
6. push / merge 後才允許部署
```

**❌ 禁止事項：**
- 禁止直接 commit 到 main（除非是 hotfix，且必須跑完 make ci-full）
- 禁止未跑 make ci-full 就 push
- 禁止 push 後才發現 CI 紅了（GitHub Action 是最後一道防線，不是主要防線）
- 禁止跳過 PR review（高風險改動：auth/DB schema/安全 → 必須 code-review）

---

## CI 層級（由快到慢）

| 層級 | 指令 | 內容 | 何時跑 |
|---|---|---|---|
| L1 快速 | `make ci-check` | typecheck + lint | 開發中每改完一段 |
| L2 完整 | `make ci-full` | SSOT drift + typecheck + lint + 全部測試 + build + smoke | **push/PR 前必跑** |
| L3 GitHub | push 後自動 | ci.yml + ssot-check.yml | merge 前最後一道 |

---

## PR 流程細節

### 開 branch
```bash
git checkout -b feat/your-feature
# 或 fix/xxx, docs/xxx
```

### 實作 + 本地驗證
```bash
make ci-check                    # typecheck + lint
# 開發時跑相關測試
npx vitest run tests/integration/你的測試.ts
```

### 完整 CI（push 前必跑）
```bash
make ci-full                     # 需要 docker (postgres+redis) 在跑
# 或 npm run ci-full
```
**`make ci-full` 全綠前禁止 push。** 若紅了，修到綠為止。

### PR
```bash
git add .
git commit -m "feat: ..."
git push origin feat/your-feature   # pre-push hook 會強制檢查 CI
gh pr create --base main
```
GitHub CI（ci.yml + ssot-check.yml）會自動跑，必須全綠。

### Merge
- PR 通過審查 + CI 全綠 → merge
- 高風險改動（auth/DB/schema/安全）→ 先 code-review

---

## pre-push hook（自動強制）

本 repo 的 `.git/hooks/pre-push` 會在 push 前自動：
1. 檢查是否在 main 上直接 push → 警告
2. 檢查是否有未跑 CI 的變更（用 `.git/ci-full.stamp` 時間戳）
3. `.env` 真值檢查（既有）

**若 hook 擋下你**，表示你跳過了 make ci-full。解法：
```bash
make ci-full                     # 跑完整 CI
touch .git/ci-full.stamp         # hook 會讀這個時間戳 (或用 --no-verify 繞過, 但會被 review 抓)
```

> ⚠️ `--no-verify` 可以繞過 hook，但 PR review 會檢查 commit 訊息/CI 狀態。規矩的最終防線是**審查紀律**，不是 hook。

---

## 例外處理

| 情況 | 處理 |
|---|---|
| 純 docs（README/MD 改動） | 仍需 branch + PR + CI（CI 很快） |
| hotfix（prod 掛了） | 可先 hotfix branch → 快速 make ci-full → PR merge；不可跳過 CI |
| CI 環境問題（非 code） | 在 PR 說明，CI 修好前不 merge |

---

## 為什麼

- 之前多次「直接 push main → 部署才發現 bug」（如 platinum→free 對接 bug #1630）
- CI 是主要防線，GitHub Action 是最後一道；不要把最後一道當主要防線
