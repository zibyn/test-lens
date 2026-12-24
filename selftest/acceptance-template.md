# 服务端交付验收记录模板（脱敏）

复制本模板到本地工作文件填写，不要把真实凭据、Cookie、验证码、原始画面或未脱敏截图写入记录。
自动化部分由 `make verify-online-browser` 生成；人工部分保存为 JSON，用 `--manual` 传给脚本，脚本会校验白名单字段、脱敏并合并到同一份记录。

```bash
make verify-online-browser
node selftest/acceptance.mjs --manual /path/to/manual-acceptance.json
```

脚本输出目录为 `runner/.runs/acceptance/<时间>/`，保留 `acceptance.md`、`acceptance.json` 与每个入口的脱敏日志：
- 退出码 `0`：自动化范围、第三方接入与真人操作全部通过，完整验收为 `PASS`。
- 退出码 `2`：没有失败，但缺少必需外部条件或人工记录，完整验收为 `UNVERIFIED`。
- 退出码 `1`：任一自动化检查、外部条件或真人检查失败，完整验收为 `FAIL`。
- 一项未就绪或失败时仍继续其余独立检查。

## 一、验收记录（生成的 Markdown 结构）

生成记录包含以下字段，验收报告须保留真实结果与限制，不把缺项写成全部通过：

- **版本**：代码版本（Git 提交，含 dirty 标记）、实际部署版本、镜像或构建标识。
- **执行条件**：访问入口（HTTPS 地址）、执行节点、浏览器、视口、机器与网络条件、是否另一台电脑。
- **来源**：隔离 Compose、隔离全栈、连接的 Chrome、获授权真实模型端点或真实站点；旧项目侧探索 CLI 已移除，模型验收统一由服务端托管入口记录。
- **首次完成耗时**：每项真人检查从开始到首次完成的秒数。
- **求助**：`none` 或具体求助位置与提示内容。
- **是否首次独立完成**：每项人工作答必须填写 `first_independent`（`true` / `false`）。
- **各项状态**：自动化为 `PASS` / `UNVERIFIED` / `FAIL`；外部条件与真人检查同；另列自动化范围与完整验收总状态。
- **限制**：单机隔离上下文不能冒充跨设备实测；隔离测试站不能代替获授权真实站点；模型未配置、未获得真实站点授权、没有真人登录时分别标记未验证。
- **脱敏声明**：不包含真实凭据、Cookie、验证码、登录画面或原始截图。

## 二、自动化范围（工程验证）与第三方检查

`make verify-online-browser` 串行复用以下入口，各自使用隔离数据库/Redis/端口或独立 Compose 项目，不启动或停止已部署的 `test-lens` 服务。自动化范围包含不依赖外部授权的检查；智能探索依赖启用项列在第三方接入，模型未配置时自动化范围仍可单独核对，完整验收保持未验证：

| 检查 | 入口 | 覆盖 |
| --- | --- | --- |
| 服务端浏览器运行时 | `make verify-browser-runtime` | 隔离 Compose 构建、沙箱与执行器就绪、打开/点击/读取、名额与临时文件回收、测试站零写入 |
| 首次无模型在线回归 | `make verify-online-run` | 网页发布三行清单、服务器浏览器执行、关闭工作台重登查看结果与脱敏截图、重启执行器后回读、另一账号可共享读取截图、退出登录后旧会话被拒绝（401）；另覆盖取消、Worker/执行器中断与下一任务成功 |
| 真实模型探索全链路（第三方模型） | `make verify-online-exploration` | 配置 `EXPLORATION_MODEL_*` 后由服务端调用兼容模型探索带稳定标记的页面，网页复核确认并明确发布，随后关闭该隔离实例的模型回放同一版本，核对真实标记、运行判定与零模型调用；未配置时返回未验证 |
| 只读实时观看 | `make verify-online-view` | 经部署代理的 WebSocket 观看、画面连续变化、断线重开、结束后拒绝重连与断网/过期控制 |
| 登录接管 | `make verify-online-login` | 同一标签页等待登录、接管、断线重连换代、交还身份核验、错误身份保持暂停、取消与登录等待超时回收名额；真实站点登录默认未验证 |
| 固定历史样本复核发布与复验 | `make verify-online-replay` | 从固定脱敏历史样本复核发布浏览器步骤、关闭模型后执行基线、制造显示变化、建立问题、局部与全量复验并核对旧报告不变；与真实模型全链路分开记录 |

真实模型探索全链路与固定历史样本回放分开保留在各自入口日志与验收记录的 `online-exploration`、`online-replay` 条目中，不互相替代。工程自测（`make lint`、`make typecheck`、`make test`、`make test-ux`、`make verify-decision`、`make self-test`、`runner` 测试）与上述验收命令分开记录，不互相替代。

## 三、第三方接入与外部条件

| 条件 | 自动化可核对 | 完整验收要求 | 缺失时的提示 |
| --- | --- | --- | --- |
| 获授权兼容模型端点 | `verify-online-exploration` 用部署侧 `EXPLORATION_MODEL_BASE_URL`、`EXPLORATION_MODEL_NAME`、`EXPLORATION_MODEL_API_KEY` 实跑 | 人工记录 `external.model: true`，且探索检查通过 | 未配置已授权的兼容模型端点；不得改用本机 `TEST_LENS_MODEL_COMMAND` 补救服务端缺口 |
| 获授权真实站点 | 隔离测试站只验证受控边界 | 人工记录 `external.real_site: true`，并记录脱敏任务编号 | 未获得真实站点测试授权；隔离测试站不能代替真实站点 |
| 真人同页登录 | 隔离站点自动验证接管与身份信号 | 人工记录 `external.human_login: true`，由账号本人在页面完成 | 未提供真人登录；不得脚本代填验证码或复用探索时 Cookie |
| 另一台电脑 | 同机仅能验证隔离会话和权限 | 人工记录 `external.cross_device: true`，注明另一台电脑与浏览器 | 只有一台电脑时保持未验证，禁止用同机隔离上下文冒充跨设备实测 |

## 四、真人操作与失败演练记录

人工验收记录 JSON（`version: 1`）格式如下。必须填写四项 `human_checks`，不得省略 `first_independent`；`PASS`/`FAIL` 必须填写 `elapsed_seconds` 与 `assistance`：

```json
{
  "version": 1,
  "deployment": {
    "version": "实际部署的镜像标签或提交号",
    "base_url": "https://testlens.example.com",
    "conditions": "HTTPS 反向代理；执行节点 Linux；Chromium 版本；另一台电脑系统与普通浏览器",
    "sources": [
      "隔离 Compose 自动化验收",
      "另一台电脑普通浏览器实测",
      "获授权真实站点与模型"
    ]
  },
  "external": {
    "model": true,
    "real_site": true,
    "human_login": true,
    "cross_device": true
  },
  "human_checks": [
    {
      "id": "ordinary_user_path",
      "status": "UNVERIFIED",
      "first_independent": true,
      "elapsed_seconds": 0,
      "assistance": "none",
      "notes": "脱敏说明：登录、无模型回归、关页重登查看三行与截图、探索、观看、接管登录、交还、复核发布、显示变化后的候选、问题、局部与全量复验；记录结果链接与阻塞点"
    },
    {
      "id": "second_user_isolation",
      "status": "UNVERIFIED",
      "first_independent": true,
      "elapsed_seconds": 0,
      "assistance": "none",
      "notes": "脱敏说明：用户乙通过列表、复制链接、直接下载、连接与旧控制权均被拒绝"
    },
    {
      "id": "real_site_login",
      "status": "UNVERIFIED",
      "first_independent": true,
      "elapsed_seconds": 0,
      "assistance": "none",
      "notes": "脱敏说明：获授权真实站点上核对身份与停止原因，重新建立会话，不复用探索时 Cookie 或验证码"
    },
    {
      "id": "failure_drills",
      "status": "UNVERIFIED",
      "first_independent": true,
      "elapsed_seconds": 0,
      "assistance": "none",
      "notes": "脱敏说明：断网重连、取消、执行器中断、模型未就绪、登录等待过期、站点撤权、存储缺失的原因、保留证据、过期访问拒绝与下一任务可用；只回收本次隔离容器"
    }
  ]
}
```

填写规则：

- 没有完成的真人检查保留 `UNVERIFIED`，并把 `elapsed_seconds` 设为 `null` 或留空说明；禁止把未做写成 `PASS`。
- 每项人工作答注明 `first_independent`：首次独立完成为 `true`，需要他人提示、代操作或属于重复尝试为 `false`，并在 `assistance` / `notes` 说明。
- `elapsed_seconds` 记录首次完成耗时；`assistance` 填 `none` 或具体求助内容。
- `notes` 只写脱敏结论、结果链接（不含令牌/查询凭据）与阻塞点；不得粘贴截图、`data:image`、Cookie、验证码或原始画面。

## 五、升级与停用检查

升级前后分别核对：

1. 版本与备份：记录升级前部署版本与提交号，确认 `postgres-data`、`redis-data`、`rustfs-data` 卷保留。
2. 数据可查：升级前后分别打开原构建、草稿、外部导入结果与已封存报告链接，核对系统/测试集/报告内容不变。
3. 迁移：按文档执行 `make migrate` 或由 `backend` 容器启动时执行 `alembic upgrade head`，不执行清库或 `docker compose down -v`。
4. 停用新执行能力：停止 `browser-executor`；撤销站点授权时由管理员在「站点」页面删除授权站点、自动登录凭据或构建历史核验目标（删除即时生效，无需重启 backend/worker）；停用模型清空 `EXPLORATION_MODEL_*` 后重建 `backend`/`worker`。旧构建、草稿、外部结果与封存报告仍可读取，恢复时在「站点」页面重新配置即可重新启用。
