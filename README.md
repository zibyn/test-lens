# 见微 (TestLens) · 智能测试与评测分析平台

> 见微知著 —— 从一次运行的细节，洞察测试与评测的整体质量。

见微是一个面向自动测试与评测场景的平台。v1 提供完整的评测闭环：提交目标与测试集不可变修订 → 冻结运行清单并幂等排队 → Worker 领取试验并执行（live 子进程 / import 事实导入）→ 纯函数判定与汇总 → 封存结构化快照、Markdown 双报告与附件证据 → 前端查看进度、定位失败与下载报告。

技术选型、决策与边界详见 [`docs/architecture.md`](docs/architecture.md)，协作约定见 [`AGENTS.md`](AGENTS.md)。

## 当前能力

- **目标与测试集修订**：`(id, rev)` 不可变追加，`expected_rev` 乐观并发控制；测试集定义在保存与编译时校验操作注册表、引用、类型与限制
- **运行与范围**：`scope=all/selected/failed`、`mode=live/import`、重复次数与基准/父运行校验、幂等键与请求摘要、对比指纹
- **Worker 调度**：Taskiq（Redis Streams 仅作唤醒提示）+ 数据库租约轮询、4 个运行槽 / browser 池 1 个、派发前登记、10s 续租、过期回收、取消宽限与封存扫描
- **执行器**：独立子进程 JSON Lines 协议；sandbox 模拟退款/审批目标；import 导入历史观测并保持缺失项为 `UNKNOWN / MISSING_RECORD`
- **判定与报告**：与 `reference.py` 一致的纯函数 `evaluate` / `summarize`（指标版本 v1），同一份数据渲染测试报告与分析报告，附件写入 RustFS 并校验摘要
- **前端**：目标、测试集、运行列表与运行详情页；2s 轮询（后台降频、终态停止）、取消运行、按需加载试验证据、下载报告
- **健康检查**：`/api/health` 并行探测 PostgreSQL、Redis、RustFS

## 架构

```mermaid
flowchart LR
    Web["React SPA<br/>Vite + TanStack + shadcn/ui"] -->|/api| API["FastAPI API"]
    API --> PG[(PostgreSQL 18)]
    API -->|wake-up hint| Redis[(Redis 8 / Streams)]
    Worker["Taskiq worker<br/>租约调度 + 子进程执行"] -->|claim / renew / commit| PG
    Worker -->|read| Redis
    Worker -->|facts / trace| RustFS[(RustFS S3)]
    API -->|read artifact| RustFS
    Browser["浏览器"] -->|/api/v1| API
```

## 技术栈

| 层 | 选型 |
| --- | --- |
| 后端 | Python 3.14、FastAPI、Pydantic v2、SQLAlchemy 2.1（async）+ asyncpg、Alembic |
| 队列 / 调度 | Taskiq + taskiq-redis（Redis Streams 唤醒）+ PostgreSQL 租约轮询调度 |
| 存储 | PostgreSQL 18、Redis 8、RustFS（S3 兼容，boto3 读写附件） |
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
make dev-worker           # Taskiq worker（单 worker 进程 + 监督循环）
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
| Redis | 6379 | Stream 唤醒队列与 worker 心跳 |
| RustFS | 9100 / 9101 | 9100 为 S3 API，9101 为控制台 |
| API | 8010 | 本地 uvicorn 与 compose backend 共用 |
| 前端 | 5173（开发）/ 5180（容器） | 开发走 Vite 代理，容器走 nginx 代理 |

配置集中在后端 `config.py` 与根目录 `.env.example`，可按需覆盖；修改 `API_PORT` 时需同步 `frontend/vite.config.ts` 的代理目标。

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

全部资源接口位于 `/api/v1`，错误统一返回 `{"code","message","field","retryable"}`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 依赖健康检查；全部正常 200，否则 503 并返回明细 |
| POST / GET | `/api/v1/targets` | 追加目标修订 / 列出修订 |
| GET | `/api/v1/targets/{id}/{rev}` | 读取指定目标修订 |
| POST / GET | `/api/v1/suites` | 追加测试集修订 / 列出修订 |
| GET | `/api/v1/suites/{id}/{rev}` | 读取指定测试集修订 |
| POST / GET | `/api/v1/runs` | 冻结清单并排队（必须携带 `Idempotency-Key`）/ 列出运行 |
| GET / POST | `/api/v1/runs/{run_id}` `/cancel` | 查询进度 / 请求取消 |
| GET | `/api/v1/runs/{run_id}/trials` | 列出试验（可按 `verdict` 过滤） |
| GET | `/api/v1/trials/{trial_id}` | 输入行、判定检查、尝试与附件元数据 |
| GET | `/api/v1/artifacts/{artifact_id}` | 下载证据附件（校验大小与 SHA-256） |
| GET | `/api/v1/runs/{run_id}/summary` | 已封存结构化汇总快照 |
| GET | `/api/v1/runs/{run_id}/reports/{kind}` | Markdown 报告（`test` / `analysis`） |

运行状态：`QUEUED` → `RUNNING` → `FINISHED` / `CANCELLED`，取消经过 `CANCELLING`。完整契约见 [`openapi.json`](openapi.json)。

## 目录结构

```
backend/
  src/test_lens/
    main.py            FastAPI 入口、lifespan、异常处理注册
    config.py          pydantic-settings 配置（含 v1 运行时参数）
    models.py          SQLAlchemy 模型（targets/suites/runs/trials/attempts/artifacts/reports）
    schemas.py         Pydantic 请求/响应模型（冻结 /api/v1 契约）
    application.py     修订保存、运行创建/取消、查询、附件与报告读取
    worker.py          租约领取、续租、派发、提交、回收、封存、监督循环
    executor.py        隔离试验子进程（JSON Lines 协议）
    adapters.py        sandbox 模拟目标操作
    storage.py         RustFS / S3 封装
    tasks.py           Taskiq broker 与唤醒任务
    domain/            纯函数：编译校验、判定、汇总、报告渲染、注册表
    api/               health 与 /api/v1 路由
    export_openapi.py  导出 openapi.json
  migrations/          Alembic 迁移（002 为 v1 领域表与触发器）
  tests/               pytest 集成测试 + 契约样例夹具
frontend/
  src/routes/          TanStack Router 文件路由（概览、目标、测试集、运行列表、运行详情）
  src/api/             openapi-fetch 客户端与生成的 schema.d.ts
  src/components/ui/   shadcn/ui 组件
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

- [x] 评测领域模型：目标、测试集、运行、试验、尝试、附件与报告
- [x] Worker 租约调度、live 子进程执行与 import 事实导入
- [x] 判定/汇总纯函数与测试/分析双报告
- [ ] 浏览器 / 模型客户端真实接入、HTTP 目标 profile 配置
- [ ] 孤立附件定时清理、结构化日志、指标与链路追踪
- [ ] 鉴权与权限、限流
- [ ] CI 流水线（测试 / 类型检查 / 镜像构建）
- [ ] SSE / WebSocket 实时进度，替代轮询
