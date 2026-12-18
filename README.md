# Test Lens

自动测试 / 测评平台。当前仓库是基础架构与一条可运行的纵向切片：创建评测运行 → 写入 PostgreSQL → 经 Redis 队列交给 worker → 生成报告写入 RustFS → 前端查看状态并下载报告。

技术选型与架构说明见 [`docs/architecture.md`](docs/architecture.md)。

## 技术栈

| 层 | 选型 |
| --- | --- |
| 后端 | Python 3.14、FastAPI、SQLAlchemy 2.1（async）+ asyncpg、Alembic、Pydantic v2 |
| 队列 | Taskiq + Redis Streams（taskiq-redis） |
| 存储 | PostgreSQL 18、Redis 8、RustFS（S3 兼容，boto3 访问） |
| 前端 | Node 24、pnpm、Vite 8、React 19、TypeScript、TanStack Router + Query、Tailwind CSS v4、shadcn/ui |
| 契约 | FastAPI 导出 `openapi.json` → openapi-typescript + openapi-fetch |
| 测试 | pytest + pytest-asyncio + httpx（直连真实 PG / Redis / RustFS） |
| 工具 | uv、ruff、ty、oxlint |

## 快速开始

前提：Docker（Compose v2）、Python 3.14、uv、Node 24、pnpm、make。

### 方式一：本地开发（依赖跑在容器里）

```bash
cp .env.example .env      # 默认端口：PG 5433、Redis 6379、RustFS 9100/9101、API 8010、Web 5180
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

打开 <http://localhost:5180>，RustFS 控制台在 <http://localhost:9101>。

## 常用命令

```bash
make test                 # 后端集成测试（需 infra 已启动；使用独立的 test 库和 Redis DB 15）
make lint                 # ruff + oxlint
make typecheck            # ty + tsc
make openapi              # 改动后端 API 后刷新 openapi.json 与前端 schema.d.ts
make down                 # 停止容器
```

## 目录结构

```
backend/
  src/test_lens/
    main.py            FastAPI 入口与 lifespan
    config.py          pydantic-settings 配置
    db.py              异步引擎与 session 依赖
    models.py          SQLAlchemy 模型（Run）
    schemas.py         Pydantic 请求/响应模型
    storage.py         RustFS / S3 封装（boto3）
    tasks.py           Taskiq broker 与评测任务
    api/               health、runs 路由
    export_openapi.py  导出 openapi.json
  migrations/          Alembic 迁移
  tests/               pytest 集成测试
frontend/
  src/routes/          TanStack Router 文件路由（概览、运行列表、运行详情）
  src/api/             openapi-fetch 客户端与生成的 schema.d.ts
  src/components/ui/   shadcn/ui 组件
  nginx.conf           容器内静态托管 + /api 反向代理
compose.yaml           postgres / redis / rustfs / backend / worker / frontend
openapi.json           由后端导出的 API 契约
```

## 下一步

- 在 `backend/src/test_lens/tasks.py` 的 `process_run` 中接入真实评测逻辑（当前写入占位报告）。
- 补充评测领域模型（数据集、被测目标、评测器、指标）。
- 鉴权、限流、CI、日志/指标采集尚未包含。
