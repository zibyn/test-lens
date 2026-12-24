# Test Lens — 协作说明

自动测试 / 测评平台。后端 Python 3.14 + FastAPI + PostgreSQL + Redis + RustFS（Taskiq worker），前端 Vite + React + TanStack Router/Query + shadcn/ui。架构与选型见 `docs/architecture.md`。

## 常用命令

```bash
make infra        # 启动 postgres / redis / rustfs（本地开发与测试都需要）
make migrate      # alembic upgrade head
make dev-api      # uvicorn :8010
make dev-worker   # taskiq worker
make dev-web      # vite :5173（/api 代理到 :8010）
make test         # 后端集成测试（真实 PG / Redis / RustFS）
make lint         # ruff + oxlint
make typecheck    # ty + tsc -b
make openapi      # 后端导出 openapi.json + 前端生成 schema.d.ts
make up / down    # 全容器构建启动 / 停止
```

## 规则

- **API 契约**：改后端路由或模型后运行 `make openapi`；不要手改 `openapi.json`、`frontend/src/api/schema.d.ts`、`frontend/src/routeTree.gen.ts`。
- **数据库**：模型在 `backend/src/test_lens/models.py`，改动后 `uv run alembic revision --autogenerate -m "..."` 并检查迁移，再 `make migrate`。模型与迁移不一致会被测试的 `alembic upgrade head` 暴露。
- **配置**：环境变量只在 `backend/src/test_lens/config.py`（默认值）和根目录 `.env.example` 定义；compose 通过 `x-backend-env` 注入容器内地址。授权站点、自动登录凭据与构建历史核验目标存入数据库并由管理员在 `/targets` 页面维护，运行时每次解析直接读库；`BROWSER_TARGETS`、`BROWSER_LOGIN_CREDENTIALS`、`CATALOG_TARGETS` 仅由 `make import-config` 一次性导入读取，运行时不再使用。
- **测试**：`backend/tests` 直接连真实依赖，不 mock。测试使用 `<db>_test` 库和 Redis DB 15；运行前确保 `make infra`。
- **端口**：PG 5433、Redis 6379、RustFS 9100（控制台 9101）、API 8010、前端容器 5180、Vite 开发 5173。改 `API_PORT` 时同步 `frontend/vite.config.ts` 代理。
- **依赖**：后端用 `uv add`，前端用 `pnpm add`；前端 TypeScript 固定在 5.9.x（`openapi-typescript` 只支持 TS 5）。
- **UI**：组件来自 shadcn/ui（Radix，`src/components/ui`），页面级组合放在 `src/components/`（`PageHeader`、`StatusBadge`、`RunLink`、`feedback`）。表单用 `FieldGroup` + `Field`，二到五项切换用 `ToggleGroup`，空态用 `Empty`，加载用 `Spinner`，错误提示用 `Alert`，状态徽章用 `success` / `warning` 语义变体，不要写裸色值或 `dark:` 覆盖；界面文案为中文。
- 新增 Worker 异步逻辑：`tasks.py` 只放 Taskiq 入口与唤醒提示，调度、租约、执行与封存在 `worker.py` / `application.py` / `domain/`；领域判定与编译逻辑保持纯函数。
