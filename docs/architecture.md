# 架构与技术选型

本文记录 Test Lens 基础架构的组成、选型理由和当前边界。领域模型、上下文边界与不变量以 [`docs/domain-design.md`](domain-design.md) 为准。部署、就绪检查与交付验收见 [`docs/deployment.md`](deployment.md)。日期：2026-12-22。

## 1. 目标与范围

- 面向「自动测试 / 测评」的平台：被测系统与不可变构建、运行环境、个人账号与可撤销会话、授权站点、测试集不可变版本、运行清单冻结与幂等创建、Worker 租约调度、服务端浏览器托管执行与只读实时观看、同页手动登录接管与身份核验、服务端智能探索与复核发布、外部观测导入、纯函数判定与汇总、问题与局部/全量复验、显式基线对比、门禁策略、Markdown 双报告与脱敏附件证据。
- 当前领域模型：`User`、`Session`、`System`、`Build`、`Environment`、`BrowserTarget`、`BrowserLoginCredential`、`CatalogTarget`、`Suite`、`SuiteVersion`、`ExplorationRequest`、`Exploration`、`DiscoveryDraft`、`Run`、`Trial`、`Attempt`、`Artifact`、`Observation`、`TrialResult`、`Summary`、`Comparison`、`Finding`、`GatePolicy` / `GateDecision`、`Report` 等；业务接口前缀 `/api/v1`，健康检查保留 `/api/health`。
- 技术栈：PostgreSQL、Redis Streams（Taskiq 唤醒提示）与 DB 租约轮询、RustFS 对象存储、独立 Node.js + Playwright + Chromium 服务端执行器，以及后端可选的兼容 OpenAI Chat Completions 模型端点。

## 2. 架构概览

```mermaid
flowchart LR
    Web[普通浏览器<br/>React SPA] -->|/api 与同源 WebSocket| API[FastAPI API]
    API --> PG[(PostgreSQL 18)]
    API -->|enqueue| Redis[(Redis 8 / Streams)]
    API -->|HEAD/PUT| RustFS[(RustFS S3)]
    Worker[Taskiq worker] --> PG
    Worker -->|consume| Redis
    Worker -->|写脱敏证据| RustFS
    Worker -->|私有控制协议| Executor[Node.js browser-executor<br/>Playwright + Chromium]
    Executor -->|授权站点出口| Target[获授权被测站点]
    Worker -->|服务端模型调用| Model[兼容 Chat Completions 端点]
    Web -->|只读观看/登录控制| Stream[受鉴权 WebSocket]
    Stream --> Executor
    Runner[项目侧 CLI<br/>回归导出、导入与读取] -->|回查事实、导入观测、读取报告| API
```

后端按业务上下文垂直组织，每个模块拥有自己的模型、请求模型、用例、路由与纯函数：

| 模块 | 职责 | 拥有的写入 |
| --- | --- | --- |
| `catalog` | 被测系统、不可变构建、运行环境配置、构建历史核验目标 | `systems`、`builds`、`environments`、`catalog_targets` |
| `identity` | 个人账号、可撤销会话、受限 CLI 令牌、管理员角色、授权站点与自动登录凭据 | `users`、`sessions`、`browser_targets`、`browser_login_credentials` |
| `suites` | 测试集版本、操作契约、定义校验、中文清单与步骤发布、运行编译 | `suites`、`suite_versions`、`suite_drafts` |
| `exploration` | 不可变探索请求、服务端智能探索执行、脱敏证据、人工复核与安全动作摘要 | `exploration_requests`、`explorations` |
| `execution` | 运行创建、选择范围、租约调度、Worker、browser/sandbox 适配器、登录等待与附件 | `runs`、`trials`、`attempts`、`artifacts` |
| `browser_stream` / `browser_handoff` | 同源 WebSocket 只读画面、单控制器输入权、断线换代与身份核验 | 会话登录与控制状态 |
| `evaluation` | 观测导入校验、纯函数判定/评分/汇总、试验结果与汇总快照 | `observations`、`trial_results`、`summaries` |
| `reporting` | 封存、基线对比、门禁策略、问题与复验、报告渲染与读取 | `comparisons`、`reports`、`findings` |
| `shared` | 数据库、时钟、ID、错误、对象存储、Taskiq broker | 基础设施 |

跨上下文通过 ID 引用；写操作由对象所属上下文负责，查询页面可以读取跨上下文投影。

### 目标配置存储、权限与运行时读库

- **归属与存储**：授权站点与自动登录凭据由 `identity` 上下文拥有（`browser_targets`、`browser_login_credentials`）；构建历史核验目标由 `catalog` 上下文拥有（`catalog_targets`，包含 `build_id -> base_url, systems` 与校验/查询）。三类配置均存入 PostgreSQL，由管理员在「站点」页面（`/targets`、`/targets/new`、`/targets/$targetId`、`/targets/credentials`、`/targets/catalog`）以结构化表单维护。`GET /api/v1/browser-targets` 的摘要列表对所有登录账号只读可见，其余读写接口与管理页面仅管理员可用。
- **管理员**：`users.is_admin` 标记管理员；命令行 `create-user --admin`、`grant-admin --username`、`revoke-admin --username` 维护。每次鉴权从数据库读取当前角色，授权/撤销下一次请求即生效；隔离测试模式的主体视为管理员；非管理员调用管理接口返回 `403 FORBIDDEN`。
- **凭据加密与只写**：自动登录凭据密码用 `APP_ENCRYPTION_KEY`（32 字节 URL-safe Base64）做 AES-256-GCM 加密，密文格式 `v1:<base64url(nonce || ciphertext)>`，实现位于 `shared/secretbox.py`。API、页面与列表永不返回密码或密文，编辑时密码留空保留原密码；密钥缺失或非法时写入返回 `503 CONFIGURATION_ERROR`。backend/worker 在每次自动登录时读取并解密，经私有控制协议按次传给执行器；明文不进入目标策略快照、证据、日志或模型输入，解密失败按 `LOGIN_CREDENTIALS_INVALID` 处理。
- **运行时读库**：不做进程内缓存，站点列表、探索创建、每步再授权、运行创建冻结策略版本、worker 再校验与直播/接管每次直接读数据库。修改新建站点、凭据或构建历史目标对新请求和新登录立即生效，无需重启 backend/worker；已冻结的运行/探索快照不变，删除站点或收窄来源会在下一次再授权时阻止进行中的动作。`HOSTED_BROWSER_ENABLED=true` 且站点表为空时允许启动并记录告警，运行时返回 `TARGET_NOT_CONFIGURED`。构建历史目标的超时/分页等标量仍来自部署配置；执行适配器只接收 `catalog` 解析后的目标。
- **旧配置导入**：`BROWSER_TARGETS`、`BROWSER_LOGIN_CREDENTIALS`、`CATALOG_TARGETS` 只由一次性命令 `make import-config`（`test_lens.import_config`）读取：先全量校验，任一目标表非空即拒绝且不写入，单事务写入并加密凭据，仅输出各类条数。运行时没有环境变量兜底，也不会在启动时自动导入。

请求流程（以创建实时运行为例）：

1. `POST /api/v1/runs` 校验幂等键与请求摘要，加载被测系统、构建、环境与测试集版本，校验选择范围、父运行兼容性与环境适配器能力，冻结清单并在 PostgreSQL 事务内写入 `runs` 和全部 `READY` 试验；提交后 `execute_run.kiq()` 仅作为唤醒提示（Redis 不可用不影响 DB 轮询领取）。
2. 导入评测走独立入口 `POST /api/v1/runs/import`：不需要环境或 Worker，在单个事务内写入运行、试验、观测、判定、汇总、门禁结论与报告并直接封存。
3. 探索请求经 `POST /api/v1/exploration-requests` 创建后由网页显式调用启动接口；服务端 Worker 通过租约执行，是探索结果的唯一写入路径，模型只返回受限动作，页面文字与模型输出均视为不可信。一个请求编号对应一条任务和至多一条执行，网页以 `/explorations/tasks/{requestId}` 为稳定工作台，旧 `/explorations/new?request=…` 跳转到该工作台；列表与首页使用同一任务摘要，已关联结果只出现一次，无请求编号的历史结果经 `GET /api/v1/explorations?unlinked=true` 在服务端先筛选再分页。任务状态由服务端从执行与封存结果推导为未开始、排队、探索中、正在停止、已结束、未完成或已取消，收到结果不代表目标达成。结果按唯一探索编号封存，复核确认后的浏览器步骤可经草稿发布为不可变步骤测试集版本。旧项目侧探索 CLI 与外部写入路由 `POST /api/v1/explorations` 已移除（破坏性变更），历史记录、复核、草稿与附件继续可读可写。
4. 服务器浏览器环境在创建运行与派发前核对构建与站点绑定、执行器就绪；Worker 通过私有控制协议启动每任务独立浏览器会话，登记派发标记后执行 `browser.open@1`、`browser.click@1`、`browser.read@1`、`browser.fill@1`、`browser.press@1`、`browser.select@1`、`browser.check@1`、`browser.hover@1`、`browser.wait@1`，页面快照返回输入类型、标签、占位符、禁用和只读状态、下拉选项与勾选状态，按站点 `capture` 生成脱敏截图。托管浏览器放行授权站点上的界面操作（含填写、按键、选择、勾选、悬停、等待与任意可见控件点击）以及页面发出的全部 HTTP/HTTPS/WebSocket 请求（含方法、路径与跨来源请求），并在试验的 `trace` 附件中记录所有浏览器操作：结构化动作、目标、脱敏填写值、按键、选择项、勾选状态、等待路径与结果、页面导航、网络请求与响应、页面错误及登录接管输入（敏感字段与登录文本脱敏）。站点配置 `reset_url` 与 `cleanup_url` 时，其地址冻结进站点策略快照并计入站点策略版本；托管试验和探索在访问、打开目标页面前带稳定数据集标识重置测试数据，在结束、取消、超时、失败或执行器失联后的收尾中尝试清理，结果、耗时、数据集标识和失败原因写入操作记录或探索证据（不包含凭据或响应正文），清理失败不覆盖已采集的事实和结论；重置失败时不访问目标页面并按环境准备失败停止。站点配置移除、账号禁用、租约丢失或取消会停止动作并拒绝过期写入。
5. 登录页触发手动登录等待：自动化、模型、取证与普通直播暂停，只有本人单个连接临时获得输入权；断线后短时等待原用户重连并换代，交还前按站点 `identity` 信号核验账号与项目空间，不匹配或过期则保持暂停/停止并回收名额。
6. 实时观看与登录控制经同源受鉴权 WebSocket 传输；输入与画面绑定会话、执行代次和归属用户，会话结束、退出、禁用与站点撤权都会关闭相应访问。
7. Taskiq worker 主进程（`--workers 1`）每 500ms 按租约领取试验，最多 `WORKER_SLOTS` 个槽位（默认 4），其中浏览器试验与探索共享 `BROWSER_MAX_SESSIONS` 个浏览器名额（默认 1）。同一运行最多同时执行一个浏览器试验，不同运行可并行；超出容量的试验保持 `READY`、探索保持 `QUEUED`，等待不消耗租约、超时与执行代次，名额释放后下一轮调度自动领取。每 10s 续租并刷新心跳，每 5s 回收过期租约、取消收尾与扫描未封存运行。当前只支持单 Worker 进程与单 `browser-executor` 容器部署，多 Worker/多执行器副本不共享名额。
8. 试验提交在单事务内写入执行终态、尝试、附件与评测结果；封存事务校验租约/尝试/终态/清单完整性，写入 `Summary`、`Report`（含默认门禁结论）并把运行置为 `FINISHED` 或 `CANCELLED`。局部复测产生新运行，关联问题时仍要求全量复验才能核验解决，原报告不变。
9. `GET /api/v1/artifacts/{id}` 校验归属后从 RustFS 读取附件并校验大小与 SHA-256；`/summary`、`/gate-decision` 与 `/reports/{kind}` 只读已封存结果。

### 平台自测与部署验收

`make self-test` 使用当前代码启动临时 PostgreSQL 数据库、API 和 Vite 前端。项目侧执行器通过前端的同源代理访问 API。它登记系统、构建和[测试集版本](../selftest/suite.json)，运行[浏览器脚本](../selftest/regression.mjs)，再调用 `POST /api/v1/runs/import`。平台按测试集规则判定每一行并封存报告。自测核对试验详情中的证据、页面门禁、报告终态与接口结果。此流程无需 Worker 或模型。

服务端在线上路径由隔离验收覆盖：`make verify-browser-runtime` 在独立 Compose 项目以双会话配置验证执行器与沙箱、容量拒绝、名额释放和清理，`make verify-online-run`、`make verify-online-view`、`make verify-online-login`、`make verify-online-replay` 在隔离全栈经网页验证首次无模型回归、只读观看、同页登录接管与复核发布浏览器步骤复验，`make verify-online-exploration` 使用获授权兼容模型端点验证探索报告、网页复核发布与关闭模型后的同版本回放全链路，与固定历史样本回放 `make verify-online-replay` 分开记录。`make verify-online-browser` 串行复用这些入口，把自动化范围、第三方接入与真人操作分开记录（模板见 [`selftest/acceptance-template.md`](../selftest/acceptance-template.md)）；缺少模型、真实站点、真人登录或另一台电脑时明确标为未验证并返回非零。这些检查不接触已部署实例。

不执行写操作的回归无需重置数据；涉及写操作时应使用可恢复的测试环境。请求一旦授予动作权限，或提供了 `target.reset_url` 和 `target.cleanup_url` 之一，就必须同时提供两个获授权的地址。执行器为每次重复分配独立数据集，重置成功后即使脚本中断也会尝试清理。脚本通过 `ctx.build` 读取选定构建，通过 `ctx.resetData` 读取重置响应，用 `ctx.setObject(id)` 指定观测对象。托管站点的写操作同样应由管理员配置成对的 `reset_url` 与 `cleanup_url`，未配置钩子的站点保持只读友好行为，不会把缺失的重置记录显示成已重置。

自测分两步。先验证测试集各行和封存结果，再从运行列表打开该次运行，按构建证据所在行核对来源、对象和本地附件引用。隔离模式另跑一次只选构建行的局部复测，验证列表和详情的复测提示。页面核对失败会让命令失败，但不会改写已经封存的单次结论。自测能证明的范围见[多维测评设计](evaluation.md)。

平台保存事实和附件引用。浏览器截图、索引和未脱敏的 Playwright 追踪文件留在执行器本地。可按试验的用例、行和重复序号在 `result.json` 中找到对应的 `rep-*/attachments/index.json`，用 `attachment_ref` 匹配索引中的 `ref`。自测结束后释放临时实例，保留本地证据和两份报告。对已有测试实例运行时，按[快速开始](../README.md#快速开始)指定前端地址和构建号，运行记录会保留在该实例中。

## 3. 技术选型

| 关注点 | 选型 | 备选与理由 |
| --- | --- | --- |
| 运行时 | Python 3.14 + uv | uv 提供锁文件与快速解析；`requires-python = ">=3.14"` |
| 服务端浏览器 | Node.js + Playwright + Chromium（独立 `browser-executor` 容器） | 每活动任务独占临时浏览器进程与上下文；非 root、只读根文件系统、启用沙箱、可配置多会话名额（`BROWSER_MAX_SESSIONS`，默认 1）并按会话数调整资源上限，无数据库/Redis/存储/模型凭据，不暴露调试端口 |
| Web 框架 | FastAPI + Uvicorn | 原生异步、OpenAPI 契约、Pydantic v2 校验 |
| 配置 | pydantic-settings | 从环境变量与根目录 `.env` 读取，带类型与默认值 |
| ORM / 迁移 | SQLAlchemy 2.1 async + asyncpg + Alembic | 异步驱动；Alembic async 模板，迁移由 `settings.database_url` 驱动；多模块共享 `shared.db.Base`，`migrations/env.py` 导入全部上下文模型 |
| 任务队列 | Taskiq + taskiq-redis（`RedisStreamBroker`） | 纯异步、Redis Streams 可靠投递；ARQ 仍锁定 `redis<6`，与 Redis 8 客户端冲突；Celery 同步且较重。当前未启用结果后端（任务直接更新 DB）。broker 显式配置 `maxlen=10_000`、`idle_timeout=30min`、`unacknowledged_lock_timeout=30s` |
| 对象存储 | RustFS（S3 兼容）+ boto3 | boto3 为官方同步 SDK，网络调用用 `asyncio.to_thread` 放入线程；路径风格寻址（`addressing_style=path`）+ SigV4；`connect_timeout=3s`、`read_timeout=10s`、`max_attempts=2` |
| 前端框架 | Vite 8 + React 19 + TypeScript | SPA 对接独立 API；如后续需要 SSR 可迁移 TanStack Start |
| 路由 / 数据 | TanStack Router（文件路由 + 代码分割）+ TanStack Query | 类型安全路由与查询缓存；运行中状态用 `refetchInterval` 轮询 |
| UI | Tailwind CSS v4 + shadcn/ui（Radix，nova 预设） | 组件源码归项目所有，`@/*` 别名指向 `src/`；图标 lucide-react |
| 前后端契约 | `openapi.json` → openapi-typescript → openapi-fetch | `make openapi` 一条命令刷新；生成文件 `frontend/src/api/schema.d.ts` |
| 后端质量 | ruff（lint + format）+ ty | ty 为 Astral 类型检查器，支持 Python 3.14；测试用 pytest + pytest-asyncio + httpx + asgi-lifespan |
| 前端质量 | oxlint + `tsc -b` | Vite 模板默认；生成路由树 `src/routeTree.gen.ts` 由插件维护 |
| 本地与部署编排 | Docker Compose（PG / Redis / RustFS / backend / worker / browser-executor / frontend） | 前端镜像用 nginx 托管静态文件并反代 `/api` 与 WebSocket 到 backend；私有控制网络与站点出口网络分离 |

## 4. 关键决策与假设

1. **端口避开常见占用**：PostgreSQL `5433`、API `8010`、RustFS `9100`（控制台 `9101`）、前端容器 `5180`；本地 Vite 开发 `5173`。全部可在 `.env` 中修改；修改 `API_PORT` 时需同步修改 `frontend/vite.config.ts` 的代理目标。
2. **队列失败语义**：创建接口在入队失败时仅记录告警（DB 轮询是事实来源）；worker 内部异常回滚。未确认消息 30 分钟后可被重投，`claim_next` 只领取 `READY` 试验，避免重复执行。
3. **对象存储实现细节**：API 启动时 `ensure_bucket`（带重试，等 RustFS 就绪），worker 执行任务前也会幂等确保 bucket 存在；因此 compose 不需要额外的 bucket 初始化容器。健康检查 `storage.check` 在 bucket 不存在时失败（返回 503）。
4. **测试直连真实依赖**：测试创建独立数据库 `<db>_test` 并通过 Alembic 升级到 head；Redis 使用 DB 15 并在每个用例前清空。`make infra` 必须先启动。未做测试容器自动拉起。测试覆盖健康检查正常/降级、目录与版本校验、幂等创建、并发同键、实时运行全流程、同步导入、租约过期与取消、封存屏障与不可变性。
5. **健康检查**：`GET /api/health` 并行检查 PG（`SELECT 1`）、Redis（`PING`）、RustFS（`HEAD bucket`），全部正常返回 200，否则 503 + 各依赖明细；compose 的 backend healthcheck 与 worker/frontend 启动顺序都依赖它。
6. **数据模型与不可变约束**：`builds` 与 `suite_versions` 通过触发器禁止更新删除；`runs` 以判别列约束来源/环境/选择范围组合并冻结清单字段；`trials`/`attempts` 用部分唯一索引与触发器保证单活动尝试、终态不可改、派发标记只写一次、终态必须存在 `trial_results`；`summaries`、`trial_results`、`comparisons`、`reports` 封存后不可修改；`reports` 插入由触发器校验全部试验终态、运行进入终态前要求报告已存在。
7. **身份与共享**：单团队共享目录、测试集、历史、浏览器任务、探索记录、详情、截图、画面与操作，任何登录账号都可以读写；授权站点摘要对所有登录账号可见，只有管理员（`users.is_admin`）可维护授权站点、自动登录凭据与构建历史核验目标，管理员同时管理账号。会话退出、禁用与任务终止关闭访问。
8. **升级与停用**：迁移向前补齐结构，不清空原构建、草稿、历史探索与封存报告；回归导出、外部观测导入与读取接口保留，旧项目侧探索 CLI 与外部结果写入已移除，外部调用方需迁移到工作台或保存并启动探索请求。旧部署可执行一次 `make import-config` 导入旧目标配置；停用新执行能力可停止 `browser-executor`，撤销站点授权由管理员在「站点」页面删除站点/凭据/构建历史目标（即时生效，无需重启），停用模型需清空 `EXPLORATION_MODEL_*` 后重建 backend/worker，不破坏旧数据；不要用 `down -v` 代替普通停服。

## 5. 约定

- 修改后端 API 后运行 `make openapi`，并把 `openapi.json` 与 `frontend/src/api/schema.d.ts` 一起提交。
- 修改模型后运行 `cd backend && uv run alembic revision --autogenerate -m "..."`，检查生成脚本后 `make migrate`。
- 后端代码风格：ruff（行宽 100，规则 E/F/I/UP/B）；前端 TS 开启 `strict`、`verbatimModuleSyntax`。
- 共享配置只在 `backend/src/test_lens/config.py` 定义一次；`.env` 不入库，`.env.example` 为模板。

## 6. 当前边界与尚未包含

- 多租户组织权限、浏览器农场与完整桌面、弹窗单点登录、自动托管测试账号、设备密钥与通用脚本编辑器。
- 单 Worker 进程与单 `browser-executor` 容器部署；多 Worker 进程或多执行器副本之间的分布式名额协调、跨节点浏览器农场不在范围。`BROWSER_MAX_SESSIONS` 与 `WORKER_SLOTS` 控制单节点并发（`WORKER_SLOTS` 需不小于 `BROWSER_MAX_SESSIONS`），每个会话按约 1G 内存、1 CPU、256 进程与 128M 临时目录作为起始资源口径；例如五个站点并行时可将两者设为 5 并按该口径放大 `BROWSER_EXECUTOR_*` 资源上限。任务时长与模型调用量保持受控假设。
- 结构化动作覆盖导航、点击、填写、按键与文字读取等界面操作；任意脚本执行、密码或验证码代填、跨任务保存登录态不在范围内。
- 真实站点兼容性、真实站点与高并发下的性能或长期稳定性、真实模型完成质量与真人理解效果需要单独取证；隔离站点与受控模型通过不代表其他站点、其他并发容量或总体产品效果。
- 孤立附件定时清理任务、结构化日志 / 指标 / 链路追踪、备份恢复演练与自动化 CI 流水线。
- 回归导出、导入路径与读取接口保留，不自动升级为服务器托管执行；旧探索 CLI 与外部结果写入已移除，历史无主数据不新增接管入口。
