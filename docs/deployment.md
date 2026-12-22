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
