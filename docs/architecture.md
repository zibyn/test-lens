# 架构与技术选型

本文记录 Test Lens 基础架构的组成、选型理由和当前边界。日期：2026-12-18。

## 1. 目标与范围

- 面向「自动测试 / 测评」的平台底座：可提交评测运行、异步执行、产物（报告/文件）落到对象存储、前端查看结果。
- 本期只交付**基础架构 + 一条纵向切片**（`runs` 资源），不预设具体评测领域模型（数据集、被测目标、评测器、指标等留待需求明确后再设计）。
- `process_run` 中的报告生成为占位逻辑，用来验证 队列 → DB → RustFS 全链路。

## 2. 架构概览

```mermaid
flowchart LR
    Web[React SPA<br/>Vite + TanStack] -->|/api 代理| API[FastAPI API]
    API --> PG[(PostgreSQL 18)]
    API -->|enqueue| Redis[(Redis 8 / Streams)]
    API -->|HEAD/PUT| RustFS[(RustFS S3)]
    Worker[Taskiq worker] -->|consume| Redis
    Worker --> PG
    Worker -->|写报告| RustFS
    Browser[浏览器] -->|307 → 预签名 URL| RustFS
```

请求流程（以创建评测运行为例）：

1. `POST /api/runs` 在 PostgreSQL 插入 `runs` 行（`pending`），随后 `execute_run.kiq()` 把任务写入 Redis Stream；入队失败会把记录标为 `failed` 并返回 503，不留下永久 `pending` 的行。
2. Taskiq worker 消费任务：置为 `running` → 生成报告 JSON → 写入 RustFS `runs/<id>/report.json` → 记录 `report_key`、`summary`，置为 `succeeded`；异常时置为 `failed` 并写入 `error`。
3. `GET /api/runs/{id}/report` 生成预签名 URL 并返回 307，浏览器直接向 RustFS 下载。

## 3. 技术选型

| 关注点 | 选型 | 备选与理由 |
| --- | --- | --- |
| 运行时 | Python 3.14 + uv | uv 提供锁文件与快速解析；`requires-python = ">=3.14"` |
| Web 框架 | FastAPI + Uvicorn | 原生异步、OpenAPI 契约、Pydantic v2 校验 |
| 配置 | pydantic-settings | 从环境变量与根目录 `.env` 读取，带类型与默认值 |
| ORM / 迁移 | SQLAlchemy 2.1 async + asyncpg + Alembic | 异步驱动；Alembic async 模板，迁移由 `settings.database_url` 驱动 |
| 任务队列 | Taskiq + taskiq-redis（`RedisStreamBroker`） | 纯异步、Redis Streams 可靠投递；ARQ 仍锁定 `redis<6`，与 Redis 8 客户端冲突；Celery 同步且较重。当前未启用结果后端（任务直接更新 DB）。broker 显式配置 `maxlen=10_000`、`idle_timeout=30min`、`unacknowledged_lock_timeout=30s` |
| 对象存储 | RustFS（S3 兼容）+ boto3 | boto3 为官方同步 SDK，网络调用用 `asyncio.to_thread` 放入线程；路径风格寻址（`addressing_style=path`）+ SigV4；`connect_timeout=3s`、`read_timeout=10s`、`max_attempts=2` |
| 下载方式 | 预签名 URL（`S3_PUBLIC_ENDPOINT`） | 后端不代理大文件；浏览器可达地址与容器内地址分离 |
| 前端框架 | Vite 8 + React 19 + TypeScript | SPA 对接独立 API；如后续需要 SSR 可迁移 TanStack Start |
| 路由 / 数据 | TanStack Router（文件路由 + 代码分割）+ TanStack Query | 类型安全路由与查询缓存；运行中状态用 `refetchInterval` 轮询 |
| UI | Tailwind CSS v4 + shadcn/ui（Radix，nova 预设） | 组件源码归项目所有，`@/*` 别名指向 `src/`；图标 lucide-react |
| 前后端契约 | `openapi.json` → openapi-typescript → openapi-fetch | `make openapi` 一条命令刷新；生成文件 `frontend/src/api/schema.d.ts` |
| 后端质量 | ruff（lint + format）+ ty | ty 为 Astral 类型检查器，支持 Python 3.14；测试用 pytest + pytest-asyncio + httpx + asgi-lifespan |
| 前端质量 | oxlint + `tsc -b` | Vite 模板默认；生成路由树 `src/routeTree.gen.ts` 由插件维护 |
| 本地编排 | Docker Compose（PG / Redis / RustFS / backend / worker / frontend） | 前端镜像用 nginx 托管静态文件并反代 `/api` 到 backend |

## 4. 关键决策与假设

1. **端口避开常见占用**：PostgreSQL `5433`、API `8010`、RustFS `9100`（控制台 `9101`）、前端容器 `5180`；本地 Vite 开发 `5173`。全部可在 `.env` 中修改；修改 `API_PORT` 时需同步修改 `frontend/vite.config.ts` 的代理目标。
2. **TanStack Router + Query 而非 TanStack Start**：API 由 FastAPI 独立提供，SPA 足够简单；不引入 Node SSR 运行时。
3. **TypeScript 固定为 5.9.x**：Vite 8 模板默认 TS 7，但 `openapi-typescript` 7.13 的 peer 依赖为 `typescript@^5.x` 且与 TS 7 运行时不兼容。
4. **队列失败语义**：创建接口在入队失败时回写 `failed` 并返回 503；worker 内部异常（含 DB 错误）回滚后用新 session 尽力标 `failed`，不自动重试（测评任务通常成本高且不一定可重入）。未确认消息 30 分钟后可被重投，`process_run` 对已是 `succeeded`/`failed` 的运行直接跳过，避免重复执行。API 进程在 lifespan 中调用 `broker.startup()` 提前声明消费组，因此先创建运行、后启动 worker 也不会漏消息。
5. **对象存储实现细节**：API 启动时 `ensure_bucket`（带重试，等 RustFS 就绪），worker 执行任务前也会幂等确保 bucket 存在；因此 compose 不需要额外的 bucket 初始化容器。健康检查 `storage.check` 在 bucket 不存在时失败（返回 503）。
6. **测试直连真实依赖**：测试创建独立数据库 `<db>_test` 并通过 Alembic 升级到 head；Redis 使用 DB 15 并在每个用例前清空。`make infra` 必须先启动。未做测试容器自动拉起。测试覆盖健康检查正常/降级、入队失败、worker 存储失败、重复投递跳过，以及经真实 Redis Stream 投递并由 Taskiq Receiver 消费。
7. **健康检查**：`GET /api/health` 并行检查 PG（`SELECT 1`）、Redis（`PING`）、RustFS（`HEAD bucket`），全部正常返回 200，否则 503 + 各依赖明细；compose 的 backend healthcheck 与 worker/frontend 启动顺序都依赖它。
8. **数据模型最小化**：仅有 `runs` 表（`id`、`name`、`status`、`report_key`、`summary`、`error`、时间戳）；`status` 为 PostgreSQL 原生枚举 `run_status`。名称去除首尾空白、拒绝控制字符（如 NUL）。列表接口支持 `limit`（默认 50）+ `offset`；前端目前只展示第一页。

## 5. 约定

- 修改后端 API 后运行 `make openapi`，并把 `openapi.json` 与 `frontend/src/api/schema.d.ts` 一起提交。
- 修改模型后运行 `cd backend && uv run alembic revision --autogenerate -m "..."`，检查生成脚本后 `make migrate`。
- 后端代码风格：ruff（行宽 100，规则 E/F/I/UP/B）；前端 TS 开启 `strict`、`verbatimModuleSyntax`。
- 共享配置只在 `backend/src/test_lens/config.py` 定义一次；`.env` 不入库，`.env.example` 为模板。

## 6. 尚未包含

- 鉴权 / 多租户 / RBAC、限流
- 评测领域模型与真实执行器（沙箱、并发控制、重试策略）
- 结构化日志、指标、链路追踪
- CI 配置、发布流程、备份策略
- WebSocket/SSE 实时进度推送（目前前端轮询）
