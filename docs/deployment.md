# 首次部署与身份初始化

见微使用管理员在部署侧维护的个人账号与授权站点，不提供公开注册或默认共享密码。

## 1. 配置

在仓库根目录准备 `.env`（参考 `.env.example`）：

- 生产环境通过 HTTPS 入口提供工作台，保持 `SESSION_COOKIE_SECURE=true`，并在 `CORS_ORIGINS` 中列出工作台的公开来源（例如 `https://testlens.example.com`）。
- 会话 Cookie 固定为 `HttpOnly`、`SameSite=Lax`、`Path=/`，过期时间由 `SESSION_TTL_MS` 控制；修改请求同时校验来源和 `X-CSRF-Token`。
- `BROWSER_TARGETS` 配置授权站点 JSON 数组，每项包含 `id`、`name`、`allowed_users`（稳定用户编号）、`entry_url`、`allowed_origins`（可省略，默认取入口来源）、`dependency_origins` 与 `login_mode`（`none` 免登录或 `manual` 手动登录）。`GET /api/v1/browser-targets` 只返回当前用户获准站点的编号、名称、入口和登录方式。
- 启用服务端浏览器（`HOSTED_BROWSER_ENABLED=true`）时，必须同时启用身份校验并配置有效的授权站点，否则服务拒绝启动。

## 2. 启动基础服务与迁移

```bash
make infra
make migrate
```

随后按常规方式启动 `make up`（由 HTTPS 反向代理转发到前端 5180 与 API 8010），或本地开发时分别执行 `make dev-api`、`make dev-worker`、`make dev-web`。

## 3. 初始化个人账号

密码从交互式输入或权限为 `600` 的受保护文件读取，不会出现在命令行参数、输出或导出文件中：

```bash
cd backend
uv run python -m test_lens.identity.cli create-user --username alice
uv run python -m test_lens.identity.cli create-user --username alice --password-file /run/secrets/alice-pw
```

命令输出稳定用户编号（例如 `created user usr_xxx (alice)`），用于写入 `BROWSER_TARGETS` 的 `allowed_users`。随后可禁用账号或重置密码；两者都会立刻撤销该用户的全部旧会话：

```bash
uv run python -m test_lens.identity.cli disable-user --username alice
uv run python -m test_lens.identity.cli reset-password --username alice --password-file /run/secrets/alice-pw
```

## 4. 项目侧 CLI 的受限身份

受保护部署中的项目侧 CLI 使用服务端签发的受限令牌。令牌写入权限为 `600` 的文件，不写入导出的探索/回归请求文件，也不出现在 URL 或终端输出中：

```bash
cd backend
uv run python -m test_lens.identity.cli issue-cli-token --username alice --output-file /run/secrets/alice-cli-token
```

运行 CLI 时通过环境变量提供令牌路径（或 `TEST_LENS_CLI_TOKEN`）：

```bash
export TEST_LENS_CLI_TOKEN_FILE=/run/secrets/alice-cli-token
node runner/bin/explore.js --request explore-req_xxx.json --api-url https://testlens.example.com
```

令牌通过 `Authorization: Bearer` 头发送，权限随账号禁用、密码重置与退出失效。

## 5. 退出与切换用户

网页退出会撤销当前会话、清理本地缓存与待提交内容，并通知长连接关闭。已批准的后台只读任务仍归属原发起人，重新登录后可继续查看；禁用账号或撤销站点授权后，后续入口会拒绝操作。

## 6. 隔离测试模式

仅隔离测试实例可设置 `TEST_LENS_ISOLATED_TEST_MODE=1` 运行旧的无账号自测；该模式会关闭身份校验，禁止在生产或启用服务端浏览器时使用。

## 7. 服务端浏览器私有执行器与部署自检

服务端浏览器由独立的 `browser-executor` 容器运行：非 root（UID 10001）、只读根文件系统、启用 Chromium 沙箱、限制 CPU/内存/进程数，并且只有一个浏览器名额。执行器没有数据库、Redis、对象存储或模型凭据，不向宿主机映射控制端口或调试端口。

- `BROWSER_EXECUTOR_TOKEN` 是后端/Worker 与执行器之间的共享密钥，必须配置为非空随机值；为空时执行器拒绝启动。密钥不会写入日志、错误信息或自检输出。
- 控制接口只监听 `browser-control` 私有内部网络上的执行器地址，目标页面所在容器只接入 `browser-egress` 网络，无法访问控制接口。`BROWSER_EXECUTOR_URL` 指向该内部控制地址。
- 托管浏览器不继承项目侧 CLI 的 `--no-sandbox`，使用锁文件对应 Playwright 安装的 Chromium。Linux 上 Chromium 用户命名空间沙箱需要允许非特权 user namespace，因此 `browser-executor` 使用 `seccomp=unconfined` 配合 `cap_drop: ALL`、`no-new-privileges` 与只读文件系统；不要用关闭沙箱代替。宿主机无法提供沙箱时执行器会保持未就绪，自检以非零退出码明确报告不可用。
- 浏览器线程只接受结构化只读动作（打开站内路径、按测试标识或角色与名称点击、读取文字），服务端按实时 DOM 重新分类控件并拒绝写入、任意脚本和文件路径。网络出口仅放行部署者明确授权的来源，并在实际连接前校验解析地址、端口、重定向、子资源与 WebSocket。

在仓库根目录运行独立 Compose 项目自检（不启动或停止已部署的 `test-lens` 项目，使用独立的子网、端口、网络与卷，结束后自动移除）：

```bash
docker compose config --quiet
make verify-browser-runtime
```

自检会构建并启动隔离的执行器与测试站容器，验证执行器就绪与沙箱、准备会话不访问目标站、打开页面、点击“展开”、读回页面标记、续租、停止会话、临时文件与名额回收，以及下一次会话成功。测试站实际请求计数与写入计数会在自检中核对。失败时命令返回非零退出码（就绪/沙箱不可用为 2，其他校验失败为 1）并输出脱敏诊断；直接查看退出码可运行 `node runner/bin/verify-browser-runtime.js`。
