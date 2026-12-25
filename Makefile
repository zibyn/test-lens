.PHONY: help install infra migrate import-config dev-api dev-worker dev-web test test-ux lint typecheck openapi up down logs

help:
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "%-14s %s\n", $$1, $$2}'

install: ## 安装前后端与浏览器执行器依赖
	cd backend && uv sync
	cd frontend && pnpm install
	cd runner && pnpm install --frozen-lockfile

infra: ## 启动依赖（PostgreSQL / Redis / RustFS）
	docker compose up -d postgres redis rustfs

migrate: ## 执行数据库迁移
	cd backend && uv run alembic upgrade head

import-config: ## 仅用于从旧环境变量一次性导入目标配置到数据库
	cd backend && uv run python -m test_lens.import_config

dev-api: ## 本地启动 API（http://localhost:8010）
	cd backend && uv run uvicorn test_lens.main:app --reload --port 8010

dev-worker: ## 本地启动 Taskiq worker
	cd backend && TEST_LENS_WORKER_LOOP=1 uv run taskiq worker test_lens.tasks:broker --workers 1

dev-web: ## 本地启动前端（http://localhost:5173）
	cd frontend && pnpm dev

TEST_WORKERS ?= 4
TEST_UX_CONCURRENCY ?= 4

test: ## 后端测试（需要 infra 已启动；按测试文件并行，每个 worker 使用独立测试库与 Redis DB）
	cd backend && uv run pytest -n $(TEST_WORKERS) --dist loadfile

test-ux: ## 浏览器交互回归（测试文件并行，每个隔离平台动态分配 Redis 库）
	node --test --test-concurrency=$(TEST_UX_CONCURRENCY) frontend/tests/*.test.mjs

lint: ## 前后端 lint 与格式检查
	cd backend && uv run ruff check . && uv run ruff format --check .
	cd frontend && pnpm lint

typecheck: ## 前后端类型检查
	cd backend && uv run ty check
	cd frontend && pnpm typecheck

openapi: ## 导出 OpenAPI 并刷新前端类型
	cd backend && uv run test-lens-openapi ../openapi.json
	cd frontend && pnpm api:types

up: ## 用 Docker Compose 构建并启动全部服务
	docker compose up --build -d

down: ## 停止并移除全部容器
	docker compose down

logs: ## 查看全部服务日志
	docker compose logs -f
