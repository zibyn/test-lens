# 见微 (TestLens) · 智能测试与评测分析平台

> 见微知著 —— 从一次运行的细节，洞察测试与评测的整体质量。

见微是一个面向自动测试与评测场景的平台。当前实现按业务上下文组织：被测资产（系统、构建、环境）、测试资产（测试集与不可变版本）、执行（运行、试验、尝试、租约、附件）、评测结果（观测、试验判定、度量汇总）以及对比与报告（基线对比、门禁策略、报告封存）。

领域设计见 [`docs/domain-design.md`](docs/domain-design.md)，技术选型与实现说明见 [`docs/architecture.md`](docs/architecture.md)，协作约定见 [`AGENTS.md`](AGENTS.md)。

## 当前能力

- **被测资产**：被测系统（名称可更新）、不可变构建版本（`(system_id, build)` 唯一）、工作区共享运行环境配置（适配器 + 配置）
- **测试资产**：测试集身份与不可变版本（`expected_version` 乐观并发控制）；保存与编译时校验操作契约、引用、类型与限制；列表只展示最新状态，版本历史在详情中维护
- **实时运行**：选择被测系统、构建版本、运行环境与测试集版本；选择范围为判别联合 `all` / `selected` / `failed`；失败复跑显式携带 `parent_run_id`
- **导入评测**：独立入口，提交观测列表与来源标识，不需要环境或 Worker，同步完成判定、汇总与报告封存
- **Worker 调度**：Taskiq（Redis Streams 仅作唤醒提示）+ 数据库租约轮询、4 个运行槽 / browser 池 1 个、派发前登记、10s 续租、过期回收、取消宽限与封存扫描
- **执行器**：独立子进程 JSON Lines 协议；环境适配器接收环境配置与构建信息；sandbox 适配器模拟退款/审批目标
- **评测结果**：纯函数判定、评分与汇总（指标版本 `metric_version = "v1"`），`TrialResult` 与 `Observation` 独立存储
- **对比与报告**：对比基于显式基线计算 `Delta`；默认门禁策略 `v1` 复现原结论规则；运行封存时原子写入结构化汇总、门禁结论与双份 Markdown 报告
- **前端**：被测系统（含构建历史）、运行环境、测试集（含版本历史）、实时运行创建、独立导入入口、运行详情（汇总、门禁结论、基线对比、试验详情、报告下载）
- **浏览器执行入口**　项目侧 `runner/` 使用 Playwright 探索授权站点、执行已审核的项目脚本和回查业务记录。执行器通过探索与导入接口提交结果。`examples/` 提供可重置的退款站点和构建登记示例。
- **健康检查**：`/api/health` 并行探测 PostgreSQL、Redis、RustFS

## 架构

```mermaid
flowchart LR
    Web["React SPA<br/>Vite + TanStack + shadcn/ui"] -->|/api/v1| API["FastAPI API"]
    API --> PG[(PostgreSQL 18)]
    API -->|wake-up hint| Redis[(Redis 8 / Streams)]
    Worker["Taskiq worker<br/>租约调度 + 子进程执行"] -->|claim / renew / commit| PG
    Worker -->|read| Redis
    Worker -->|facts / trace| RustFS[(RustFS S3)]
    API -->|read artifact| RustFS
```

后端按上下文垂直分层：`catalog`、`suites`、`execution`、`evaluation`、`reporting`，共享基础设施位于 `shared/`。跨上下文通过 ID 引用与只读投影交互，写入由对象所属上下文负责。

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
| RustFS | 9100 / 9101 | 9100 为 S3 API，9100 控制台在 9101 |
| API | 8010 | 本地 uvicorn 与 compose backend 共用 |
| 前端 | 5173（开发）/ 5180（容器） | 开发走 Vite 代理，容器走 nginx 代理 |

配置集中在后端 `config.py` 与根目录 `.env.example`，可按需覆盖；修改 `API_PORT` 时需同步修改 `frontend/vite.config.ts` 的代理目标。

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
| `make verify-browser` | 动作策略测试、真实浏览器边界/隔离、无模型脚本回归、真实模型探索与第二项目隔离验收；缺少环境或模型时明确显示未验证并返回非零退出码 |
| `make verify-decision` | 独立进程验收版本对比与 CI 决策（退出码 0/1/2、局部复测、不可比条件、探索记录拒绝） |
| `cd frontend && node --test tests/regression.test.mjs` | 用临时 API 和浏览器验证任务发布、首轮请求导出与单行复测 |
| `make up` / `make down` / `make logs` | 全容器构建启动 / 停止 / 查看日志 |

## 浏览器执行验收

先运行 `make install` 和 `make infra`。`make verify-browser` 优先使用配置的 API 或本机 8010 端口的 API，会在其中创建示例任务和运行记录。未指定 API 且本机没有可用服务时，验收脚本会启动临时隔离实例。

如果本地数据库已升级，旧容器启动时提示 `Can't locate revision`，先确认当前代码包含该迁移，再运行 `docker compose up -d --build backend worker frontend`。保留数据库和对象存储卷。

```bash
make verify-browser
node runner/bin/explore.js --request examples/explore-refund.json
node runner/bin/regression.js --request examples/refund-regression.json
```

版本对比可在项目 CI 本地运行，输出中文摘要与机器可读 JSON，退出码 0 可放行、1 明确失败或阻断、2 证据或条件不足：

```bash
node runner/bin/compare.js --run <候选运行ID> --baseline <基线运行ID> --api-url http://localhost:8010
node runner/bin/compare.js --run <候选运行ID> --baseline <基线运行ID> --api-url http://localhost:8010 --json --output decision.json
```

- 真实模型探索使用配置好的 `claude` CLI（可用 `TEST_LENS_MODEL_COMMAND` 指定授权模型命令）；未配置授权环境时该项显示“未验证”，其余动作策略、边界与无模型脚本回归仍会实际执行。
- 演示站点可用 `node examples/demo-site/server.js` 启动在 `http://127.0.0.1:4310`，外部跟踪器在 `4311`；回归与探索结果保存在 `runner/.runs/`，平台只接收有限结构化证据与本地附件引用。

### 首次回归与复测

1. 从探索复核发布任务后，点击**运行回归**。核对测试集和版本，选择已登记的系统和构建。外部事实用例显示**导出回归请求**，实时步骤用例显示**开始运行**。
2. 填写授权测试网址、脚本和测试环境的重置与清理路径。只授予脚本需要的动作。下载请求后在项目目录执行页面给出的命令。
3. 在运行列表刷新结果。对比版本后，可从失败行导出复测请求。

执行器先向平台核对构建和任务版本，再按行调用脚本。脚本通过 `ctx.caseId`、`ctx.row.id`、`ctx.row.values` 和 `ctx.rep` 读取本次输入。顶层 `selection.kind` 为 `all` 才执行全量回归。`selected` 只执行 `pairs` 指定的行。旧请求中 `approved_task` 下的 `case_id` 和 `row_id` 视为局部范围，即使整个测试集只有一行。

导入外部事实时，每条观测使用 `evidence` 数组。步骤型用例沿用 `source_id` 和 `facts`。执行中断时设置 `execution_failed: true`，保留已经采集的证据。若候选版本有明确阻断项，门禁维持 `BLOCKED`。其余情形下，基线或候选有必需检查未判定时，对比结论为 `INCOMPLETE`。

## API 一览

业务资源接口位于 `/api/v1`，错误统一返回 `{"code","message","field","retryable"}`。

| 方法 | 路径 | 上下文 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/health` | 基础服务 | 依赖健康检查；全部正常 200，否则 503 并返回明细 |
| GET / POST | `/api/v1/systems` | 被测资产 | 列出或创建被测系统 |
| GET / PATCH | `/api/v1/systems/{system_id}` | 被测资产 | 读取或修改系统展示信息 |
| GET / POST | `/api/v1/systems/{system_id}/builds` | 被测资产 | 列出或登记不可变构建版本 |
| GET / POST | `/api/v1/environments` | 被测资产 | 管理运行环境配置 |
| GET | `/api/v1/suites` | 测试资产 | 列出测试集最新状态 |
| GET | `/api/v1/suites/{suite_id}` | 测试资产 | 读取测试集与版本历史摘要 |
| POST | `/api/v1/suites/{suite_id}/versions` | 测试资产 | 追加不可变测试集版本 |
| GET | `/api/v1/suites/{suite_id}/versions/{version}` | 测试资产 | 读取指定版本定义 |
| POST | `/api/v1/runs` | 执行 | 创建实时运行（必须携带 `Idempotency-Key`） |
| POST | `/api/v1/runs/import` | 执行与评测结果 | 创建导入评测运行（同步封存） |
| GET | `/api/v1/runs` / `/runs/{run_id}` | 执行 | 列出或查询运行进度 |
| POST | `/api/v1/runs/{run_id}/cancel` | 执行 | 请求取消运行 |
| GET | `/api/v1/runs/{run_id}/trials` | 执行与评测结果 | 列出试验（可按 `verdict` 过滤） |
| GET | `/api/v1/trials/{trial_id}` | 执行与评测结果 | 输入行、判定结果、尝试与附件元数据 |
| GET | `/api/v1/artifacts/{artifact_id}` | 执行 | 下载证据附件（校验大小与 SHA-256） |
| GET | `/api/v1/runs/{run_id}/summary` | 评测结果 | 读取已封存度量快照 |
| GET | `/api/v1/runs/{run_id}/gate-decision` | 对比与报告 | 读取封存的门禁结论 |
| POST | `/api/v1/runs/{run_id}/comparisons` | 对比与报告 | 基于指定基线计算对比与门禁结论 |
| GET | `/api/v1/runs/{run_id}/reports/{kind}` | 对比与报告 | Markdown 报告（`test` / `analysis`） |

运行状态：`QUEUED` → `RUNNING` → `FINISHED` / `CANCELLED`，取消经过 `CANCELLING`。完整契约见 [`openapi.json`](openapi.json)。

## 目录结构

```
backend/
  src/test_lens/
    main.py            FastAPI 入口、lifespan、异常处理注册
    config.py          pydantic-settings 配置
    tasks.py           Taskiq 入口与唤醒提示
    catalog/           被测资产：System / Build / Environment
    suites/            测试资产：Suite / SuiteVersion、操作契约与运行编译
    execution/         执行：Run / Trial / Attempt / Artifact、租约调度、Worker、适配器、子进程
    evaluation/        评测结果：Observation / TrialResult / Summary、纯函数判定与导入校验
    reporting/         对比与报告：Comparison / GatePolicy / GateDecision / Report、Markdown 渲染
    shared/            db、clock、ids、errors、storage、task_broker 等共享基础设施
    api/               health 与 /api/v1 路由装配
  migrations/          Alembic 迁移（003 为 v2 上下文表与触发器）
  tests/               pytest 集成测试 + 契约样例夹具
frontend/
  src/routes/          TanStack Router 文件路由（概览、被测系统、运行环境、测试集、运行、导入评测、运行详情）
  src/api/             openapi-fetch 客户端与生成的 schema.d.ts
  src/components/ui/   shadcn/ui 组件
runner/                项目侧浏览器执行器（Playwright、动作策略、探索/回归 CLI、验收脚本）
examples/              可重置退款演示站点（含只读审计接口）、回归脚本与第二项目示例
docs/architecture.md   架构、选型与实现说明
docs/domain-design.md  领域设计
compose.yaml           postgres / redis / rustfs / backend / worker / frontend
openapi.json           由后端导出的 API 契约
```

## 开发约定

- **改动 API**：修改后端后执行 `make openapi`，将 `openapi.json` 与 `frontend/src/api/schema.d.ts` 一并提交；不要手改生成文件。
- **改动模型**：`cd backend && uv run alembic revision --autogenerate -m "..."`，检查迁移后 `make migrate`。
- **测试**：测试直连真实依赖并通过 Alembic 升级到 head；运行前先 `make infra`。
- **分支**：`main` 已开启保护，需通过 PR 合并。

## 路线图

- [x] 领域上下文重构：被测资产、测试资产、执行、评测结果、对比与报告
- [x] Worker 租约调度、live 子进程执行、同步导入评测
- [x] 纯函数判定/汇总、默认门禁策略与测试/分析双报告
- [x] 前端按业务任务组织：被测系统/构建、运行环境、测试集版本、实时运行、独立导入入口
- [ ] 浏览器 / 模型客户端真实接入、HTTP 环境适配器配置
- [ ] 孤立附件定时清理、结构化日志、指标与链路追踪
- [ ] 鉴权与权限、限流
- [ ] CI 流水线（测试 / 类型检查 / 镜像构建）
- [ ] SSE / WebSocket 实时进度，替代轮询
