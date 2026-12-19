# go-member Makefile — 統一開發/CI 入口
# 規矩(2026-08-21):所有變更必須先 branch → PR → make ci-full 全綠 → 才可 push/merge
# 完整規矩見 CONTRIBUTING.md

.PHONY: help ci-full ci-check hooks typecheck lint test test-run build db-migrate db-seed db-up db-down

help: ## 列出所有指令
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'

## ─── CI(規矩:push 前必須通過) ───

ci-full: ## 完整 CI(SSOT drift + typecheck + lint + test + build + smoke)— push 前必跑
	bash scripts/ci-full.sh

ci-check: ## 快速檢查(typecheck + lint)— 開發中常跑
	npm run typecheck
	npm run lint

hooks: ## 安裝 git hooks (pre-push CI 強制檢查)— clone 後必跑一次
	bash scripts/install-hooks.sh

## ─── 開發常用 ───

typecheck: ## TypeScript 型別檢查
	npm run typecheck

lint: ## ESLint
	npm run lint

test: ## 跑測試(watch 模式)
	npm run test

test-run: ## 跑測試(單次)
	npm run test:run

build: ## 生產建置(dist/)
	npm run build

db-migrate: ## 套用 DB migration
	npm run db:migrate

db-seed: ## Seed 資料
	npm run db:seed

db-up: ## 啟動 Postgres + Redis (docker)
	npm run db:up

db-down: ## 停止 Postgres + Redis
	npm run db:down
