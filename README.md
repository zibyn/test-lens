# 见微 (TestLens) · 智能测试与评测分析平台

> 见微知著 —— 从一次运行的细节，洞察测试与评测的整体质量。

见微是一个面向自动测试与评测场景的平台。当前仓库提供**可运行的基础架构与纵向切片**：提交评测运行 → 写入 PostgreSQL → 经 Redis 队列交给 worker 异步执行 → 报告写入 RustFS → 前端查看状态并下载报告。评测执行逻辑目前为占位实现，领域模型按后续需求演进。

技术选型、决策与边界详见 [`docs/architecture.md`](docs/architecture.md)，协作约定见 [`AGENTS.md`](AGENTS.md)。

## 当前能力

- **评测运行**：创建运行、查看列表与详情；排队中 / 运行中的运行自动刷新状态
- **异步执行**：Taskiq worker 消费 Redis Streams 任务，失败自动标记并记录原因，重复投递会跳过已完成运行
- **对象存储**：报告 JSON 写入 RustFS（S3 兼容），通过预签名 URL 直接下载
- **健康检查**：`/api/health` 并行探测 PostgreSQL、Redis、RustFS 状态，概览页实时展示
- **前后端类型契约**：FastAPI 导出 OpenAPI → 前端生成类型化客户端
- **一键编排**：Docker Compose 启动全部服务，或仅在容器中运行依赖、本地热重载开发

## 架构

```mermaid
flowchart LR
    Web["React SPA<br/>Vite + TanStack + shadcn/ui"] -->|/api| API["FastAPI API"]
    API --> PG[(PostgreSQL 18)]
    API -->|enqueue| Redis[(Redis 8 / Streams)]
    API -->|HEAD / PUT| RustFS[(RustFS S3)]
    Worker["Taskiq worker"] -->|consume| Redis
    Worker --> PG
    Worker -->|report.json| RustFS
    Browser["浏览器"] -->|307 → 预签名 URL| RustFS
```

## 技术栈

| 层 | 选型 |
| --- | --- |
| 后端 | Python 3.14、FastAPI、Pydantic v2、SQLAlchemy 2.1（async）+ asyncpg、Alembic |
| 队列 | Taskiq + taskiq-redis（Redis Streams，可靠投递、自动认领） |
| 存储 | PostgreSQL 18、Redis 8、RustFS（S3 兼容，boto3 + 预签名 URL） |
| 前端 | Node 24、pnpm、Vite 8、React 19、TypeScript 5.9、TanStack Router + Query、Tailwind CSS v4、shadcn/ui |
| 契约 | FastAPI 导出 `openapi.json` → openapi-typescript + openapi-fetch |
| 测试 | pytest + pytest-asyncio + httpx（直连真实 PG / Redis / RustFS，不 mock） |
| 工具链 | uv、ruff、ty、oxlint、tsc、Docker Compose、make |

## 快速开始

前提：Docker（Compose v2）、Python 3.14、uv、Node 24、pnpm、make。

### 方式一：本地开发（依赖跑在容器里）

```bash
cp .env.example .env      # 默认端口见下表
make install              # uv sync + pnpm install
make infra                # 启动 postgres / redis / rustfs
make migrate              # alembic upgrade head
```

然后在三个终端分别运行：

```bash
make dev-api              # http://localhost:8010  （Swagger: /docs）
make dev-worker
make dev-web              # http://localhost:5173，/api 代理到 8010
```

### 方式二：全部用 Docker Compose

```bash
cp .env.example .env
make up                   # 构建并启动 backend / worker / frontend 及依赖
```

访问 <http://localhost:5180>（前端，nginx 代理 `/api`），RustFS 控制台在 <http://localhost:9101>。

### 默认端口与配置

| 服务 | 本地 / 宿主机端口 | 说明 |
| --- | --- | --- |
| PostgreSQL | 5433 | 避开常见的 5432 |
| Redis | 6379 | Stream 队列（`taskiq`） |
| RustFS | 9100 / 9101 | 9100 为 S3 API，9101 为控制台 |
| API | 8010 | 本地 uvicorn 与 compose backend 共用 |
| 前端 | 5173（开发）/ 5180（容器） | 开发走 Vite 代理，容器走 nginx 代理 |

所有配置集中在后端 `config.py` 与根目录 `.env.example`，可按需覆盖；修改 `API_PORT` 时需同步 `frontend/vite.config.ts` 的代理目标。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `make install` | 安装前后端依赖（uv / pnpm） |
| `make infra` | 仅启动依赖容器（postgres / redis / rustfs） |
| `make migrate` | 执行数据库迁移 |
| `make dev-api` / `dev-worker` / `dev-web` | 本地启动 API、worker、前端 |
| `make test` | 后端集成测试（需 infra 已启动；使用独立 `<db>_test` 库与 Redis DB 15） |
| `make lint` | 后端 ruff + 前端 oxlint |
| `make typecheck` | 后端 ty + 前端 tsc |
| `make openapi` | 后端导出 `openapi.json` 并刷新前端 `schema.d.ts` |
| `make up` / `make down` / `make logs` | 全容器构建启动 / 停止 / 查看日志 |

## API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 依赖健康检查；全部正常 200，否则 503 并返回明细 |
| POST | `/api/runs` | 创建评测运行并入队（`{"name": "..."}`） |
| GET | `/api/runs?limit=&offset=` | 运行列表（按创建时间倒序） |
| GET | `/api/runs/{run_id}` | 运行详情（状态、时间戳、摘要、错误、报告对象键） |
| GET | `/api/runs/{run_id}/report` | 307 跳转到 RustFS 预签名下载地址 |

运行状态：`pending` → `running` → `succeeded` / `failed`。完整契约见 [`openapi.json`](openapi.json)。

## 目录结构

```
backend/
  src/test_lens/
    main.py            FastAPI 入口、lifespan（确保 bucket、启动 broker）
    config.py          pydantic-settings 配置
    db.py              异步引擎与 session 依赖
    models.py          SQLAlchemy 模型（Run）
    schemas.py         Pydantic 请求/响应模型
    storage.py         RustFS / S3 封装（boto3）
    tasks.py           Taskiq broker 与评测任务（process_run）
    api/               health、runs 路由
    export_openapi.py  导出 openapi.json
  migrations/          Alembic 迁移
  tests/               pytest 集成测试（正常 / 失败 / 队列消费）
frontend/
  src/routes/          TanStack Router 文件路由（概览、运行列表、运行详情）
  src/api/             openapi-fetch 客户端与生成的 schema.d.ts
  src/components/ui/   shadcn/ui 组件
  nginx.conf           容器内静态托管 + /api 反向代理
docs/architecture.md   架构、选型、决策与边界
compose.yaml           postgres / redis / rustfs / backend / worker / frontend
openapi.json           由后端导出的 API 契约
```

## 开发约定

- **改动 API**：修改后端后执行 `make openapi`，将 `openapi.json` 与 `frontend/src/api/schema.d.ts` 一并提交；不要手改生成文件。
- **改动模型**：`cd backend && uv run alembic revision --autogenerate -m "..."`，检查迁移后 `make migrate`。
- **测试**：测试直连真实依赖并通过 Alembic 升级到 head；运行前先 `make infra`。
- **分支**：`main` 已开启保护，需通过 PR 合并。

## 路线图

- [ ] 在 `backend/src/test_lens/tasks.py` 的 `process_run` 中接入真实评测执行器
- [ ] 评测领域模型：数据集、被测目标、评测器、指标与评分
- [ ] 结果分析与可视化报表
- [ ] 鉴权与权限、限流
- [ ] CI 流水线（测试 / 类型检查 / 镜像构建）
- [ ] 结构化日志、指标与链路追踪
- [ ] SSE / WebSocket 实时进度，替代轮询
