# 部署、就绪检查、排障与关闭服务

见微由管理员在部署侧维护个人账号、模型与服务器浏览器执行器，并在「站点」页面维护授权站点、自动登录凭据与构建历史核验目标（存入数据库）；已配置站点对所有登录账号可用。普通用户只需要 HTTPS 网址和账号，无需安装客户端、运行脚本或配置密钥。

本文区分两类入口：

- **网页在线入口**：登录后保存或启动受控探索、发起服务器浏览器回归、只读观看实时画面、同页接管登录并交还、复核发布浏览器步骤，以及在关闭模型后复测。浏览器进程与模型调用都在服务器侧完成。
- **项目侧保留入口**：导出回归请求并在项目侧运行 `runner/bin/regression.js`，通过 API 导入外部观测、比较版本或读取报告。旧探索 CLI 与外部写入探索结果路由 `POST /api/v1/explorations` 已移除（破坏性变更），不再提供兼容写口；外部调用方改用工作台或保存探索请求后显式启动托管探索。历史探索只读查询、复核、草稿与附件保持可用。模型验收统一由服务端托管入口执行，不能以项目侧命令补救服务端模型缺口。

## 1. 首次初始化：准备配置

在仓库根目录复制 `.env.example` 为 `.env`（权限建议 `600`），至少核对以下配置。所有变量只在 `backend/src/test_lens/config.py` 与 `.env.example` 定义，Compose 通过 `x-backend-env` 注入容器内地址。

| 配置 | 首次初始化要求 |
| --- | --- |
| PostgreSQL / Redis / RustFS | 使用命名卷 `postgres-data`、`redis-data`、`rustfs-data` 持久化；默认端口 PG 5433、Redis 6379、RustFS 9100（控制台 9101）。不要改成与已有服务冲突的端口。 |
| `SESSION_COOKIE_SECURE` | 生产 HTTPS 入口保持 `true`。只有本机明文 HTTP 调试才设为 `false`。 |
| `CORS_ORIGINS` | 列出工作台对浏览器公开的来源，例如 `https://testlens.example.com`。 |
| `APP_ENCRYPTION_KEY` | 敏感字段加密密钥，32 字节 URL-safe Base64（生成方式：`python -c 'import secrets; print(secrets.token_urlsafe(32))'`）。backend 与 worker 必须使用同一值；用于 AES-256-GCM 加密数据库中的自动登录凭据密码。缺失或非法时写入凭据返回 `503 CONFIGURATION_ERROR`，已有凭据解密失败按 `LOGIN_CREDENTIALS_INVALID` 处理。密钥轮换不在当前范围，丢失后需恢复原密钥或在页面重置凭据密码。 |
| `BROWSER_EXECUTOR_TOKEN` | 设置为非空随机密钥；为空时执行器拒绝启动。该密钥只给后端、Worker 与执行器，不写入页面或执行器日志。 |
| `BROWSER_EXECUTOR_URL` | Compose 内由编排注入为私有控制网络地址 `http://browser-executor:8090`，不要向宿主机映射控制端口或调试端口。 |
| `BROWSER_MAX_SESSIONS` | 单个 `browser-executor` 容器可同时维持的浏览器会话上限，正整数，默认 `1`；Worker/后端与执行器共用同一值。需要同时操作 N 个授权站点时设为 N，并同步配置 `WORKER_SLOTS` 与执行器资源。 |
| `WORKER_SLOTS` | Worker 总领取槽位上限，默认 `4`；浏览器并发同时受 `BROWSER_MAX_SESSIONS` 与 `WORKER_SLOTS` 限制，请设为不小于 `BROWSER_MAX_SESSIONS`，小于时启动日志会告警且实际并发受 `WORKER_SLOTS` 限制。 |
| `BROWSER_EXECUTOR_MEM_LIMIT`、`BROWSER_EXECUTOR_CPUS`、`BROWSER_EXECUTOR_PIDS_LIMIT`、`BROWSER_EXECUTOR_TMP_SIZE` | `browser-executor` 容器资源上限，默认 `1g` / `1.0` / `256` / `128m`；多会话时按会话数放大，每会话起始口径约 1G 内存、1 CPU、256 进程与 128M `/tmp`，再按页面负载调整。 |
| `HOSTED_BROWSER_ENABLED=true` | 启用服务端浏览器时强制开启身份校验（不能与 `TEST_LENS_ISOLATED_TEST_MODE=1` 同用）。授权站点在「站点」页面配置；站点表为空时仍允许启动并仅记录告警，请求未配置站点时返回 `TARGET_NOT_CONFIGURED`。 |
| `EXPLORATION_MODEL_BASE_URL`、`EXPLORATION_MODEL_NAME`、`EXPLORATION_MODEL_API_KEY` | 兼容 OpenAI Chat Completions 的已授权端点、模型名与密钥。仅后端与 Worker 持有；未配置时仍可保存探索请求与运行已发布的无模型回归。 |
| `EVIDENCE_RETENTION_DAYS` | 脱敏截图的保留天数，默认 30 天。到期清理后保留记录与已采集事实，但截图不可回读。 |

### 已迁入数据库的三类目标配置与旧环境变量

授权站点、自动登录凭据与构建历史核验目标已从部署环境变量迁入 PostgreSQL，由管理员在「站点」页面维护；运行时每次解析直接读库，保存或删除后对新请求和新登录立即生效，无需重启 backend/worker。

| 表与页面 | 内容 | 维护方式 |
| --- | --- | --- |
| `browser_targets` / `/targets`、`/targets/new`、`/targets/$targetId` | 授权站点：入口、允许来源、登录策略、截图采集、重置/清理钩子等 | 管理员在「站点」页面结构化表单新增/编辑/删除；所有登录账号只读可见摘要列表 |
| `browser_login_credentials` / `/targets/credentials` | 自动登录凭据：`credential_ref`、账号与加密后的密码 | 仅管理员可读写；密码只写不读，编辑留空保留原密码 |
| `catalog_targets` / `/targets/catalog` | 构建历史核验目标：`build_id` 对应的 `base_url` 与允许查询的 `systems` | 仅管理员可读写；超时/分页/响应上限仍是部署配置 `CATALOG_TIMEOUT_MS`、`CATALOG_MAX_PAGES`、`CATALOG_MAX_RESPONSE_BYTES` |

以下三个旧环境变量仅保留给一次性导入命令 `make import-config` 读取，**运行时不再读取**，也不会在启动时自动导入；导入成功后请从 `.env` 删除：

| 旧环境变量 | 旧格式 | 状态 |
| --- | --- | --- |
| `BROWSER_TARGETS` | 授权站点 JSON 数组 | **仅一次性导入读取，运行时不再使用**（`make import-config`） |
| `BROWSER_LOGIN_CREDENTIALS` | `credential_ref -> {username, password}` JSON 对象 | **仅一次性导入读取，运行时不再使用**；导入时加密写入数据库 |
| `CATALOG_TARGETS` | `build_id -> {base_url, systems}` JSON 对象 | **仅一次性导入读取，运行时不再使用**（`make import-config`） |

生产网络必须提供 HTTPS 入口：由反向代理终止 TLS 后转发到前端容器 5180（前端 nginx 再反代 `/api` 到 backend 8000）。代理需要保留 `/api/` 的 WebSocket Upgrade 头与 `Host`，并设置足够长的读写超时以承载实时画面与登录控制连接。工作台与受保护的 `/api/v1` 请求通过来源校验与 `X-CSRF-Token` 防护；会话 Cookie 固定为 `HttpOnly`、`SameSite=Lax`、`Path=/`，过期时间由 `SESSION_TTL_MS` 控制。

## 2. 首次初始化：启动与迁移

```bash
docker compose config --quiet
make infra
make migrate
make up
```

`make up` 构建并启动全部服务：`backend` 启动时先执行 `alembic upgrade head` 再启动 API，`worker` 在 backend 健康后启动，`browser-executor` 在独立私有网络提供受控浏览器。不要跳过迁移或复用未授权的数据库。

### 从旧环境变量一次性导入目标配置（升级部署）

此前使用 `BROWSER_TARGETS`、`BROWSER_LOGIN_CREDENTIALS`、`CATALOG_TARGETS` 的部署，先完成迁移并配置 `APP_ENCRYPTION_KEY`，再在仓库根目录执行一次：

```bash
make migrate
make import-config
```

`make import-config`（即 `cd backend && uv run python -m test_lens.import_config`）先完整校验三份旧 JSON，再在单个事务内写入三张表并加密自动登录凭据；命令只输出各类条数（例如 `browser_targets=2 browser_login_credentials=1 catalog_targets=1`），不输出密码或密文。**空表限制**：三张表中任意一张已有数据时命令报错退出且不写入任何数据，请先在「站点」页面清空或换用空库。导入成功后从 `.env` 删除 `BROWSER_TARGETS`、`BROWSER_LOGIN_CREDENTIALS`、`CATALOG_TARGETS` 并按需重建 backend/worker；运行时不会读取这些变量，也没有启动时自动导入，删除全部站点后重启不会被旧环境变量复活。若尚无任何站点，`HOSTED_BROWSER_ENABLED=true` 仍允许启动（仅记录告警），请直接登录「站点」页面配置或执行上述导入。

运行基础服务与迁移后，可按常规方式检查：

```bash
docker compose ps
curl -fsS https://testlens.example.com/api/health
```

健康检查 `/api/health` 返回数据库、Redis 与对象存储状态；任一依赖不可用返回 503 并给出对应明细。前端容器只依赖 backend 健康，不直接访问数据库或对象存储。

### 持久存储与配置完整性核对

- **持久存储**：确认 `postgres-data`、`redis-data`、`rustfs-data` 卷存在且已挂载；重启容器后原构建、草稿、外部结果、封存报告与证据记录仍可查询。对象存储中证据对象按 `EVIDENCE_RETENTION_DAYS` 在部署侧清理。
- **配置完整性**：`GET /api/health` 应返回 `ok`；`BROWSER_EXECUTOR_TOKEN` 为空、启用了无身份校验的运行模式时，后端或执行器会拒绝启动并在日志给出原因；`HOSTED_BROWSER_ENABLED=true` 且站点表为空时后端仍启动并记录告警。`APP_ENCRYPTION_KEY` 缺失或非法时仍可启动，但无法新增/更新自动登录凭据（`503 CONFIGURATION_ERROR`），已有凭据也会解析失败（`LOGIN_CREDENTIALS_INVALID`）。可运行 `make verify-browser-runtime` 在隔离 Compose 项目验证执行器沙箱、双会话并发、就绪、读取与回收。
- **身份与站点**：管理员在「站点」页面维护授权站点、自动登录凭据与构建历史核验目标；网页登录后打开「站点」（`/targets`），所有登录账号都能看到全部已配置站点并使用，站点不按账号区分。
- **禁止替代**：服务端执行器或模型未就绪时，必须按提示修复部署配置；不要用项目侧回归脚本或本机模型命令冒充服务器能力完成验收。

### 服务端浏览器执行器隔离

服务端浏览器由独立的 `browser-executor` 容器运行：非 root（UID 10001）、只读根文件系统、启用 Chromium 沙箱、限制 CPU/内存/进程数，默认提供一个浏览器名额，可通过 `BROWSER_MAX_SESSIONS` 配置为多个相互隔离的浏览器会话。执行器没有数据库、Redis、对象存储或模型凭据，不向宿主机映射控制端口或调试端口。

- 控制接口只监听 `browser-control` 私有内部网络上的执行器地址，目标页面所在容器只接入 `browser-egress` 网络，无法访问控制接口。`BROWSER_EXECUTOR_URL` 指向该内部控制地址。
- 托管浏览器不继承项目侧执行器的 `--no-sandbox`，使用锁文件对应 Playwright 安装的 Chromium。Linux 上 Chromium 用户命名空间沙箱需要允许非特权 user namespace，因此 `browser-executor` 使用 `seccomp=unconfined` 配合 `cap_drop: ALL`、`no-new-privileges` 与只读文件系统；不要用关闭沙箱代替。宿主机无法提供沙箱时执行器会保持未就绪，自检以非零退出码明确报告不可用。
- 托管浏览器支持打开站内路径、点击、读取文字、填写文本、按键、选择下拉选项、勾选复选框或单选框、悬停以及等待目标可见或站内路径到达等结构化动作；定位支持测试标识、角色与名称、标签、占位符和可视匹配序号 `nth`，页面快照返回输入类型、标签、占位符、禁用和只读状态、下拉选项列表与勾选状态（数量与长度有上限）而不回传输入值。隔离测试站点内的填写、选择、提交按钮、回车和删除测试数据按现有结构化动作自主执行，不增加逐步确认或审批动作；页面与工作台应明确提示会写入测试数据。只有登录等待、缺少必要信息或用户主动暂停才进入人工介入。仍不执行任意脚本和文件路径。
- 页面主文档只能位于目标配置的站点来源（`entry_url` 与 `allowed_origins`）且不能命中 `denied_paths`；`dependency_origins` 只用于放行资源请求，不授予页面操作权。模型或页面跳转到未授权主页面、目标站点被撤销或遇到不受支持的敏感页面时立即停止，不把该页内容继续发给模型。普通回归与既有站点依赖请求语义保持不变。
- 当前托管网络仍放行跨来源 HTTP/HTTPS/WebSocket、重定向、子资源及任意方法请求；配置测试站点只限定页面与操作范围，不能证明被测系统与生产环境物理隔离。部署方必须确保测试站点、账号、依赖服务和外发渠道都使用隔离环境，页面上会写入的测试数据不得进入生产系统。
- 所有浏览器操作（动作、目标、脱敏填写值、按键、选择项、勾选状态、等待路径、导航、网络请求与响应、页面错误、登录接管输入）以及站点重置、清理钩子的结果与失败原因写入试验 `trace` 附件或探索证据，敏感字段值与登录输入文本始终脱敏，便于事后审计和排障。首次重置失败时不访问业务页面，试验以环境准备失败结束，探索以对应错误停止；清理错误作为独立记录列出，不抹除已观察结果或结论。未配置重置与清理钩子的站点不执行清理，工作台不得显示“已清理”。
- **多会话名额与排队**：`BROWSER_MAX_SESSIONS` 与 `WORKER_SLOTS` 同时控制单节点浏览器并发，浏览器试验与探索共享名额；同一运行最多同时执行一个浏览器试验，不同运行可并行。超出容量的试验保持 `READY`、探索保持 `QUEUED`，等待不占用租约、超时与执行代次，名额释放后自动领取。需要同时操作五个授权站点时，可按以下起始配置并重启 `backend` / `worker` / `browser-executor`（示例按每会话约 1G 内存、1 CPU、256 进程与 128M `/tmp` 放大，实际按站点页面负载调整）：
  ```bash
  BROWSER_MAX_SESSIONS=5
  WORKER_SLOTS=5
  BROWSER_EXECUTOR_MEM_LIMIT=5g
  BROWSER_EXECUTOR_CPUS=5.0
  BROWSER_EXECUTOR_PIDS_LIMIT=1280
  BROWSER_EXECUTOR_TMP_SIZE=640m
  ```
  当前按单 Worker 进程（`--workers 1`）与单 `browser-executor` 容器验收，多 Worker 或多执行器副本之间的名额协调不在范围；`WORKER_SLOTS` 小于 `BROWSER_MAX_SESSIONS` 时启动日志告警且实际并发受前者限制。
- `make verify-browser-runtime` 在独立 Compose 项目（独立的子网、端口、网络与卷）以 `BROWSER_MAX_SESSIONS=2` 启动隔离执行器，验证执行器就绪与沙箱、同时准备两个会话且准备不访问目标站、第三个会话收到 409 `SLOT_BUSY`、两个会话独立打开并读取各自页面、续租、点击、读回标记、停止一个会话后名额释放并成功准备第三个会话、全部会话停止后的临时文件与名额回收，并核对测试站实际请求计数与零写入。失败时命令返回非零（就绪/沙箱不可用为 2，其他校验失败为 1）并输出脱敏诊断；不会停止或修改已部署的 `test-lens` 项目。默认 Compose 仍为单名额配置，单名额执行器契约与既有测试保持通过。

## 3. 初始化个人账号、管理员与站点配置

密码从交互式输入或权限为 `600` 的受保护文件读取，不会出现在命令行参数、输出或导出文件中。创建管理员使用 `--admin`：

```bash
cd backend
uv run python -m test_lens.identity.cli create-user --username admin --admin
uv run python -m test_lens.identity.cli create-user --username alice
uv run python -m test_lens.identity.cli create-user --username bob --password-file /run/secrets/bob-pw
```

命令输出稳定用户编号与角色（例如 `created admin user usr_xxx (admin)`）。既有账号可授予或撤销管理员权限：

```bash
uv run python -m test_lens.identity.cli grant-admin --username bob
uv run python -m test_lens.identity.cli revoke-admin --username bob
```

管理员标记保存在 `users.is_admin`，每次鉴权按数据库当前值判断，授权/撤销在下一次请求即生效；隔离测试模式的主体视为管理员。非管理员调用完整站点配置、凭据或构建历史核验目标的读写接口返回 `403 FORBIDDEN`（「需要管理员权限」）。摘要列表 `GET /api/v1/browser-targets` 对所有登录账号保持只读可见，只返回编号、名称、入口与登录方式，不暴露来源、用户编号或站内选择器。

管理员登录后在 **站点** 页面维护三类配置：

- **站点**（`/targets`，新增 `/targets/new`，编辑 `/targets/$targetId`）：结构化表单配置授权站点、登录策略、截图采集与重置/清理钩子。每项包含：
  - `id`、`name`：站点编号与显示名称；
  - `entry_url`、`allowed_origins`（可省略，默认取入口来源）、`dependency_origins`：入口与允许访问的来源；
  - `login_mode`：`none` 免登录、`manual` 同页手动登录或 `auto` 自动登录；
  - `login`（`manual`/`auto` 必填）：登录页路径/选择器、登录允许来源与请求、`identity` 登录探针以及 `auto` 自动登录表单配置；
  - `capture`（可选）：脱敏截图的可采集区域 `region`、遮挡选择器 `mask_selectors` 与敏感页选择器 `sensitive_page_selectors`；未配置时托管运行不会保存截图，只记录缺证原因；
  - `system_id` / `build_id`（可选）：绑定已登记系统与构建，运行前会核对构建与站点一致；
  - `reset_url` / `cleanup_url`（可选）：可恢复测试环境的重置与清理入口，必须同时提供或同时省略，地址使用 http 或 https、不得包含账号密码，来源必须在站点 `allowed_origins` 内。配置变化会进入站点策略版本，使用不同钩子的运行在比较时显示执行条件不同，不归因成产品退化。配置后，托管试验和探索在访问、打开目标页面前带稳定数据集标识调用重置，并在正常完成、取消、失败、超时或执行器失联后的收尾中尝试清理；结果、耗时、数据集标识与失败原因写入试验操作记录或探索证据，清理失败单独列出且不覆盖已采集的事实和结论。首次重置失败时不访问业务页面。未配置钩子的站点保持原行为且不显示“已清理”；需要写操作的站点应由管理员配置可恢复的测试环境与这两个钩子。
- **自动登录凭据**（`/targets/credentials`）：维护 `credential_ref`、账号与密码。密码使用 `APP_ENCRYPTION_KEY` 加密保存且只写不读，列表与 API 永不返回密码或密文；编辑时密码留空保留原密码。详见下方登录策略与第 7 节。
- **构建历史核验目标**（`/targets/catalog`）：按平台侧 `build_id` 映射部署侧 `base_url` 与允许查询的 `systems`，详见下方「构建历史核验目标」。

页面不提供原始 JSON 编辑框，保存时复用原有校验：错误返回 `422 VALIDATION_ERROR`，`field` 为点分字段路径（如 `login.auto.credential_ref`、`systems.0`）；重复创建返回 `409 TARGET_EXISTS` / `CREDENTIAL_EXISTS` / `CATALOG_TARGET_EXISTS`。站点、凭据、构建历史核验目标保存或删除后无需重建或重启 backend/worker：运行时每次解析直接读库，新请求与新登录立即使用新配置；已冻结的运行/探索快照不变，删除站点或收窄来源会在下一步再授权时阻止进行中的动作。

管理员可禁用账号或重置密码；两者都会立刻撤销该用户的全部旧会话：

```bash
uv run python -m test_lens.identity.cli disable-user --username alice
uv run python -m test_lens.identity.cli reset-password --username alice --password-file /run/secrets/alice-pw
```

### 站点登录探针与登录策略

`login_mode: "manual"` 或 `"auto"` 的站点必须配置 `login`。`"manual"` 进入登录页时等待本人在工作台接管；`"auto"` 由执行器按配置的表单选择器自动填写账号密码并提交，不调用模型：

```json
{
  "page_paths": ["/login"],
  "page_selectors": ["[data-testid=login-form]"],
  "allowed_origins": ["https://app.example.com"],
  "allowed_requests": [{ "method": "POST", "path": "/login" }],
  "identity": {
    "account_selector": "[data-testid=identity-account]",
    "account": "alice",
    "workspace_selector": "[data-testid=identity-workspace]",
    "workspace": "测试空间"
  },
  "auto": {
    "credential_ref": "alice",
    "username_selector": "input[type=\"email\"]",
    "password_selector": "input[type=\"password\"]",
    "submit_selector": "button[type=\"submit\"]",
    "success_path": "/app",
    "timeout_ms": 15000
  }
}
```

- `login_mode: "auto"` 必须配置 `login.auto`，并在 `login.allowed_requests` 中声明登录请求。凭据在 **自动登录凭据** 页面（`/targets/credentials`）按 `credential_ref` 维护；密码以 `APP_ENCRYPTION_KEY` 进行 AES-256-GCM 加密后存入数据库，接口与页面只写不读、永不返回密码或密文。backend/worker 在每次自动登录时读取并解密，仅通过私有控制协议按次传给执行器，不进入站点 JSON、目标策略快照、模型输入、证据、日志或截图。
- 自动登录成功后仍必须通过 `identity` 核验账号（及可选项目空间）；页面需到达 `success_path`（配置时）且身份一致才继续。失败返回 `LOGIN_REQUIRED`，并附带 `LOGIN_CREDENTIALS_MISSING`、`LOGIN_CREDENTIALS_INVALID`、`LOGIN_FORM_FAILED`、`LOGIN_TIMEOUT`、`IDENTITY_MISMATCH` 或 `WORKSPACE_MISMATCH` 等具体原因，不自动回退人工等待。
- 登录页由 `page_paths` 或 `page_selectors` 识别：两者为“或”关系，页面路径命中任一路径或页面元素命中任一选择器即视为登录页；进入登录页时暂停自动化、模型调用、取证与普通直播，登录页不保存截图或页面快照。
- `page_selectors` 不要使用 `input[type="email"]` 等通用输入框选择器作为登录页标识，否则任何含该输入框的普通页面（例如“用户配置”页）都会被当成登录页并触发自动登录失败；推荐使用登录表单容器或同时包含账号+密码的表单选择器，例如 `form:has(input[type="email"]):has(input[type="password"])`。
- 登录期间只允许 `allowed_requests` 声明的请求（例如 `POST /login`），其余写入、外部来源与越界导航被拒绝。不保存跨任务的登录态。
- **登录探针**即 `identity`：交还控制前必须在页面上读取 `account_selector` 的账号文字与预期 `account` 一致，配置了 `workspace_selector` 时还要与预期 `workspace` 一致。无法读取、不匹配或仍停留在登录页时保持暂停或停止，并显示对应原因（`IDENTITY_MISMATCH`、`WORKSPACE_MISMATCH`、`IDENTITY_UNVERIFIABLE`、`LOGIN_INCOMPLETE`）。
- 首次配置前请用获授权测试账号人工确认上述选择器与账号、项目空间文本在登录后页面稳定可见；选择器应指向不含密码、验证码或令牌的只读身份标识。不要在登录页或敏感区域配置截图采集。

登录帧只会临时发送给操作者当前控制连接，不进入模型、持久截图、日志、探索记录或原始追踪；探索或回放重新执行时必须重新建立会话并按站点策略核验身份，不能复用上一次探索时的 Cookie、验证码或登录态。

### 构建历史核验目标

构建历史核验目标按平台侧 `build_id` 映射部署侧 `base_url` 与允许查询的 `systems` 列表；配置行、校验与查询归 `catalog` 上下文（`catalog_targets` 表），仅管理员可在 **站点 → 构建历史核验目标**（`/targets/catalog`）维护。`base_url` 必须是 http/https 服务根地址且不能包含凭据，`systems` 至少一项且每项为合法系统 ID。超时、分页与响应上限仍是部署标量：`CATALOG_TIMEOUT_MS`、`CATALOG_MAX_PAGES`、`CATALOG_MAX_RESPONSE_BYTES`。运行时每次核验从数据库解析目标，修改或删除即时影响新查询与后续步骤。

## 4. 普通用户的网页路径

普通用户在另一台电脑用浏览器打开部署的 HTTPS 地址，流程如下：

1. 使用管理员分配的个人账号登录；没有公开注册入口。
2. 在 **站点** 查看全部已配置站点；普通账号只读可见，管理员可在同页维护站点、自动登录凭据与构建历史核验目标。在 **运行回归** 选择系统、构建、测试集版本与服务器浏览器环境，点击 **开始运行**。关闭工作台后任务继续执行，重新登录可在运行列表与详情查看三行结果、预期/实际值与脱敏截图。
3. 在 **开始探索** 选择授权站点并输入目标；模型启用时由服务器浏览器执行，结束后在工作台直接查看探索报告：目标结论、带真实步骤与脱敏附件的发现、未核实项、证据缺口、人工介入时段和清理状态，并区分执行状态、智能体结论与复核状态。模型声明达成但无有效证据时标为待核实；未复核也能完整读报告。可只读观看正在执行的页面，遇到登录页由本人在同一页面接管、交还后核对身份与停止原因。
4. 需要长期复测时再明确复核：确认浏览器步骤与界面操作并补充独立期望后 **发布任务版本**；已发布版本保留来源探索报告与确认复核轮次。之后可关闭模型重新运行。被测站点显示变化后，候选运行可建立问题，再分别发起局部复测与全量复验；旧报告保持不变。
5. 页面右上角退出会撤销当前会话、清理本地缓存与待提交内容并关闭长连接；禁用账号或撤销站点授权后，旧链接、下载、观看连接与旧控制权都会被拒绝。

## 5. 就绪检查与验收命令

在仓库根目录运行：

```bash
docker compose config --quiet
make verify-browser-runtime
make verify-online-run
make verify-online-exploration
make verify-online-view
make verify-online-login
make verify-online-replay
make verify-online-browser
```

- 上述命令都在隔离数据库、隔离 Redis 库、临时端口或独立 Compose 项目（`test-lens-browser-verify`）中运行，不启动、不停止、不修改已部署的 `test-lens` 服务与数据。
- `make verify-online-exploration` 在授权模型可用时走真实模型探索全链路：探索带稳定标记的页面、网页复核确认并发布、关闭该隔离实例的模型后回放同一版本并核对标记与判定；`make verify-online-replay` 使用固定历史样本验证复核发布与复验，两者分别记录，不互相替代。
- `make verify-online-browser` 串行复用前六个入口，一项未就绪或失败仍继续其余独立检查，并在 `runner/.runs/acceptance/<时间>/` 保留脱敏的 `acceptance.md`、`acceptance.json` 与日志。
- 自动化范围与完整验收分开：完整验收还需要获授权模型端点、真实站点授权、真人同页登录和另一台电脑的普通浏览器实测。缺少这些条件时对应项明确标为未验证，命令返回非零；禁止用同机隔离上下文冒充跨设备实测。隔离运行时验收只证明隔离测试站上的双会话并发、容量拒绝与回收，真实站点兼容性及真实站点上的高并发/长期性能与容量调优未验证，需用获授权真实站点另行取证。
- 人工记录格式与填写要求见 [`selftest/acceptance-template.md`](../selftest/acceptance-template.md)。通过 `node selftest/acceptance.mjs --manual <记录.json>` 合并人工结果；人工作答必须注明是否首次独立完成、首次完成耗时与求助。

## 6. 升级与升级前后核对

1. 记录升级前部署版本与 Git 提交号，确认命名卷和备份可用。
2. 停止新建浏览器任务后按文档更新代码/镜像，执行 `make migrate`（或由 backend 启动执行 `alembic upgrade head`）。迁移只向前补齐结构，不清空已有数据。若此前使用 `BROWSER_TARGETS`、`BROWSER_LOGIN_CREDENTIALS`、`CATALOG_TARGETS` 配置目标，先设置 `APP_ENCRYPTION_KEY`，再按第 2 节执行一次 `make import-config`，成功后从 `.env` 删除这三个旧变量。
3. 升级前后分别打开原构建、测试集草稿、历史探索记录、外部导入结果、旧版项目侧导入的运行与已封存报告，核对系统、构建、清单版本、判定与报告内容保持可查；回归导出、导入与读取入口保留，旧探索 CLI 与外部结果写入不再可用。
4. 升级后运行 `make verify-online-browser` 或分项隔离命令，记录版本、执行条件、来源、耗时、求助、各项状态与限制。
5. 任何时候都不要用 `docker compose down -v` 代替普通停服，除非明确要删除全部持久数据。

## 7. 敏感信息处理与保留期限

- 账号密码只从交互式输入或 `600` 权限文件读取；CLI 令牌写入 `600` 权限文件，不进入命令行、URL、日志或导出文件。
- 自动登录凭据由管理员在 **站点 → 自动登录凭据**（`/targets/credentials`）维护；密码使用 `APP_ENCRYPTION_KEY`（AES-256-GCM）加密存入 `browser_login_credentials`，且只写不读：页面、API 与列表永不返回密码或密文，编辑时密码留空保留原密码。backend/worker 在每次自动登录时解密，仅经私有控制协议按次传给执行器；不进入站点配置、目标策略快照、探索目标、模型提示词、证据、操作记录或日志。密钥缺失/非法时写入凭据返回 `503 CONFIGURATION_ERROR`，解密失败按 `LOGIN_CREDENTIALS_INVALID` 处理。不要把登录密码写进探索目标描述。
- `APP_ENCRYPTION_KEY`、`BROWSER_EXECUTOR_TOKEN`、模型密钥与对象存储密钥只在部署配置中维护；执行器没有数据库、Redis、对象存储、模型凭据或加密密钥。
- 托管浏览器只采集 `capture` 配置允许的非登录区域，并按 `mask_selectors` 遮挡；敏感页或登录页不生成持久截图，缺证时只记录原因。截图经同源受控 API 按发起人鉴权读取。
- 脱敏截图对象按 `EVIDENCE_RETENTION_DAYS` 在部署侧清理；过期后页面与 API 明确提示截图已过期无法回读，事实与记录仍保留。
- 验收记录、日志与人工记录不得包含真实凭据、Cookie、验证码、登录画面或原始截图。

## 8. 排障与缺项提示

| 现象 / 提示 | 排查与处理 |
| --- | --- |
| `启用服务端浏览器时必须启用身份校验` | 启用 `HOSTED_BROWSER_ENABLED=true` 时可能同时设置了 `TEST_LENS_ISOLATED_TEST_MODE=1`；生产必须关闭隔离测试模式。 |
| `启用服务端浏览器但授权站点表为空`（仅启动告警）/ `TARGET_NOT_CONFIGURED` | 空站点表允许启动，但新建浏览器任务会收到 `TARGET_NOT_CONFIGURED`。管理员在 **站点** 页面（`/targets`）新增站点后对新请求与新登录立即生效，无需重启 backend/worker；若从旧环境变量升级，先执行 `make import-config` 并核对输出。禁用账号后旧会话会立即失效。 |
| 站点 / 凭据 / 构建历史核验目标保存失败 | `422 VALIDATION_ERROR` 的 `field` 指出具体字段（如 `login.auto.credential_ref`、`systems.0`）；检查入口与来源是否为 http/https、登录策略与重置/清理钩子来源是否在授权来源内、`reset_url` 与 `cleanup_url` 是否成对且不含账号密码、catalog 的 `base_url` 是否为服务根地址且 `systems` 非空。`409 TARGET_EXISTS` / `CREDENTIAL_EXISTS` / `CATALOG_TARGET_EXISTS` 表示编号重复；`404 NOT_FOUND` 表示对象已被删除。 |
| `403 FORBIDDEN`（需要管理员权限） | 当前账号不是管理员；用 `grant-admin --username ...` 授权或 `revoke-admin` 撤销，下一次请求即按数据库中的 `is_admin` 生效，无需用户重新登录。 |
| `make import-config` 失败 | 命令先完整校验三份旧 JSON，任一校验失败都不写入；三张表中任意一张已有数据时拒绝导入且不写入任何数据。修正旧变量、确认目标表为空或按页面配置后重试；命令只输出各类条数，不输出密码或密文。 |
| `503 CONFIGURATION_ERROR`（保存自动登录凭据） | `APP_ENCRYPTION_KEY` 未配置或不是 32 字节 URL-safe Base64；按第 1 节生成并配置，backend 与 worker 使用同一密钥后重建/重启。已有凭据同样依赖该密钥，恢复原密钥前无法解密。 |
| `浏览器执行器未就绪` / `EXECUTOR_UNAVAILABLE` | 检查 `BROWSER_EXECUTOR_TOKEN` 是否非空且与执行器一致、控制网络和地址是否可达、执行器日志是否显示沙箱不可用（宿主机需允许非特权 user namespace，保持 `seccomp=unconfined` 且不要用 `--no-sandbox` 绕过）。 |
| 模型相关提示 | `MODEL_NOT_CONFIGURED`：配置 `EXPLORATION_MODEL_*`；`MODEL_AUTH_FAILED`：检查密钥；`MODEL_UNREACHABLE` / `MODEL_TIMEOUT`：检查服务器到端点的网络与超时；`MODEL_HTTP_ERROR`：核对端点兼容 Chat Completions。模型不可用仍可运行已发布的无模型回归。 |
| 登录接管保持暂停 | 核对 `login.page_paths` / `page_selectors`、`allowed_requests` 与 `identity` 选择器和预期账号/空间文本；错误身份或无法核验时不会恢复自动化。登录等待超时后会话与名额回收，业务记为未知。 |
| 自动登录失败 | 检查目标是否 `login_mode: "auto"` 且配置 `login.auto` 与 `login.allowed_requests`；在 **站点 → 自动登录凭据**（`/targets/credentials`）核对是否存在对应 `credential_ref`，以及 `username_selector`、`password_selector`、`submit_selector`、`success_path` 和 `identity` 是否匹配当前页面。`LOGIN_CREDENTIALS_MISSING` 表示凭据不存在，`LOGIN_CREDENTIALS_INVALID` 表示密文无法用当前 `APP_ENCRYPTION_KEY` 解密；失败原因会记录在探索停止详情或回归步骤错误码中。 |
| `LOGIN_TIMEOUT` / 取消 / 执行器中断 | 登录等待过期后名额自动释放；从运行列表取消只中止当前会话并保留已观察事实；执行器失联时已派发任务记未知且不自动重放，下一任务应恢复可用。 |
| `SLOT_BUSY` / 浏览器任务持续排队 | 核对 `BROWSER_MAX_SESSIONS`、`WORKER_SLOTS` 与 `BROWSER_EXECUTOR_*` 资源是否匹配；容量已满时新任务保持在 `READY`/`QUEUED`，完成、取消、到期或停止一个会话释放名额后自动继续。正常排队不应出现 `SLOT_BUSY` 失败；若出现，确认 Worker 与执行器的 `BROWSER_MAX_SESSIONS` 一致且只有一个 Worker 进程。 |
| 存储缺失 / `EXECUTOR_LOST` | `/api/health` 检查 RustFS 与桶；缺证页面会显示原因；截图过期后只保留记录。确认没有把 `SESSION_COOKIE_SECURE=true` 用于本机明文 HTTP，或反之在 HTTPS 下关闭安全 Cookie。 |
| 端口或代理问题 | 默认 PG 5433、Redis 6379、RustFS 9100/9101、API 8010、前端容器 5180、Vite 5173。反向代理需支持 WebSocket Upgrade，否则实时观看与登录接管连接失败。 |

## 9. 停用新执行能力与关闭服务

- **只停用服务器浏览器与模型，不破坏旧数据**：`docker compose stop browser-executor` 会阻止新的浏览器会话；如需撤销站点授权，管理员在「站点」页面删除授权站点、自动登录凭据或构建历史核验目标，删除即时生效（新请求返回 `TARGET_NOT_CONFIGURED`/未授权，已排队任务下一步再授权不会启动新动作），无需重启 backend/worker。停用模型可清空 `EXPLORATION_MODEL_*` 并执行 `docker compose up -d --force-recreate backend worker`。原构建、草稿、外部导入结果、已封存报告与已有证据记录仍可在网页读取。
- **停止全部服务**：`make down` 会停止并移除容器，但保留 `postgres-data`、`redis-data`、`rustfs-data` 命名卷，再次 `make up` 后数据仍在。
- **删除数据**：只有在明确要丢弃全部数据时才使用 `docker compose down -v`；这与普通关闭服务不同。
- 恢复服务时在「站点」页面重新配置授权站点、自动登录凭据与构建历史核验目标，配置模型与执行器密钥，启动 `browser-executor` 并重建 backend/worker 即可继续执行新任务，历史记录不迁移、不改写。

## 10. 隔离测试模式与项目侧 CLI（保留工具）

仅隔离测试实例可设置 `TEST_LENS_ISOLATED_TEST_MODE=1` 运行旧的无账号自测；该模式会关闭身份校验并将主体视为管理员，禁止在生产或启用服务端浏览器时使用。隔离验收脚本会在临时库迁移后、启动 API/worker 前，若传入的旧环境变量非空则调用 `test_lens.import_config` 写入临时库，并为隔离测试模式提供测试用 `APP_ENCRYPTION_KEY`。

受保护部署中保留的项目侧入口（回归导出、外部观测导入、版本比较与只读查询）使用服务端签发的受限令牌。令牌写入权限为 `600` 的文件，不写入导出的回归请求文件，也不出现在 URL 或终端输出中：

```bash
cd backend
uv run python -m test_lens.identity.cli issue-cli-token --username alice --output-file /run/secrets/alice-cli-token
```

运行保留工具时通过环境变量提供令牌路径（或 `TEST_LENS_CLI_TOKEN`）：

```bash
export TEST_LENS_CLI_TOKEN_FILE=/run/secrets/alice-cli-token
node runner/bin/regression.js --request regression.json --api-url https://testlens.example.com
```

回归请求内的 `idempotency_key` 用于本地执行身份识别，导出的请求文件不包含令牌等明文凭据。同一文件重复执行只返回原记录或在执行中说明，不会再次启动脚本；有意重测请重新导出生成新键。无键旧请求首次执行会持久化身份，再次执行会提示补键或重新导出。

脚本执行与清理完成后，执行器在第一次提交导入前把原始导入体、提交键、执行与清理结果及证据引用原子写入该运行的 `result.json`，恢复文件不包含令牌、Cookie 或密码。若提交响应丢失或进程重启，重试只用原键原体重送导入或按已持久化的正式运行编号回读，不会重新载入项目脚本、再次执行脚本或再次运行重置/清理钩子。取得正式运行编号后立即持久化；详情、汇总或报告回读失败时只按原编号回读。脚本执行中被强制终止且尚未形成完整载荷时，重启以非零退出并报告“执行效果待确认”，不声明未创建运行，也不会自动重跑；载荷损坏、不完整或身份记录冲突时会停止并说明原因。

保留完整 CI 产物的条件：保留运行根目录 `TEST_LENS_RUN_ROOT`（默认 `runner/.runs`）下的 `regressions/` 目录（含 `submissions/` 身份记录与各运行目录），同时保留项目脚本和原始请求文件，并在原目录或迁移后具有相同相对结构的目录中恢复。限制：该恢复只以同一运行目录或完整恢复的产物为协调边界，不提供无共享记录的跨机器去重；没有原产物时无法确认执行中中断的外部效果，只能重新导出并使用新的提交键有意重测。

旧项目侧探索 CLI 与外部写入探索结果接口已移除，外部调用方不能继续提交探索结果；替代入口是工作台的 **开始探索**，或保存探索请求后显式调用启动接口。历史探索查询、复核 POST、草稿与附件不受影响。

令牌通过 `Authorization: Bearer` 头发送，权限随账号禁用、密码重置与退出失效。项目侧回归产生的运行与网页托管运行分属不同来源，比较时会按执行条件区分，不混作同一基线。
