# 见微领域设计（历史草案）

> 本文保留早期设计与迁移过程。新的职责和用词建议见[领域设计](../domain-design.md)，运行中的实现见[当前架构](../architecture.md)。

原始领域设计草案，2026-12-18。以下背景描述重构前的问题。后续的多维测评设计见[从见微自测开始](../evaluation.md)。

本文定义见微的业务上下文边界、核心对象、不变量、接口形态，以及从当前实现迁移的路径。本文是解释性设计文档，接口字段以未来实现的 OpenAPI 为准。

## 背景与问题

重构前的实现按数据表和 API 资源组织模块，`targets`、`suites`、`runs`、`trials` 直接成为用户概念。这套结构把存储与执行所需的机制提升成了业务对象，页面上难以解释的字段都来自这里。

具体表现如下。

- `Target` 混合了三个概念。`backend/src/test_lens/schemas.py` 的 `Target` 包含 `name`、`profile`、`build`。`id` 是被测系统的身份，`profile` 是执行器的运行环境与连接策略，`build` 是被测系统的构建版本。`profile` 在 `worker.py` 中作为 `allowed_connections` 传给执行器，在 `compiler.py` 中决定 live 执行能否通过校验。三个概念生命周期不同，却共用一个修订。
- 修订号成为业务主键。`targets` 和 `suites` 以 `(id, rev)` 存储不可变修订，用户需要理解「修订」才能修改一个构建号。不可变修订是保障可复现性的存储机制，不应该成为用户操作的对象。
- `Run` 混合了执行与导入。`StartRun` 同时包含 `mode=live|import`、`scope=all|selected|failed`、`observations`、`basis_id`、`parent_id`。worker 里 live 与 import 走两条不同路径。前端创建运行的表单因此需要按条件展示观测 JSON 和父运行。
- 判定混入了发布门禁。`Summary.decision` 的 `BLOCKED`、`INCOMPLETE`、`REGRESSION`、`FAILED`、`CLEAR` 同时表达测试统计结果和发布结论。指标计算与门禁策略没有分开。
- 模块按技术层堆放。`models.py` 放全部表，`application.py` 放全部用例，`worker.py` 同时负责调度、租约、执行器、导入、报告封存和守护循环。前端路由逐一对齐 API 资源。没有模块对一个业务上下文负责。
- 早期验收样例把特定业务字段带进了通用模型。构建、执行和判定应围绕平台可核验的事实设计。

## 设计目标

- 按业务上下文划分模块。每个上下文拥有自己的对象、持久化表和写入路径。
- 用户只看到业务对象。被测系统、构建版本、运行环境和测试集版本都是用户能说出口的概念。
- 非法组合在类型上不可表达。live 运行不能携带观测数据，选定范围的运行必须携带选中项，失败复跑必须指向父运行。
- 保留现有可靠性机制。不可变版本、冻结清单、幂等创建、租约、尝试记录、报告封存都继续使用，只是退到实现层。
- 为当前 v1 提供可执行的迁移路径。不要求一次重写完所有模块。

本文不涉及鉴权、多租户、真实浏览器与 HTTP 适配器的实现，也不展开具体页面布局。

## 上下文地图

| 上下文 | 核心对象 | 职责 | 不负责 |
| --- | --- | --- | --- |
| 个人身份 | `User`、`Session`、`BrowserTarget`、`BrowserLoginCredential` | 管理个人账号、可撤销会话、管理员角色、授权站点与自动登录凭据 | 运行执行、catalog 目标、判定 |
| 被测资产 | `System`、`Environment`、`Build`、`CatalogTarget` | 管理被测系统、运行环境配置、不可变构建版本与构建历史核验目标 | 测试定义、执行调度、判定 |
| 测试资产 | `Suite`、`SuiteVersion`、`Case`、`Row`、`Step`、`Check`、操作契约 | 编写测试定义，校验引用、类型与操作能力 | 运行状态、环境连接、判定汇总 |
| 执行 | `Run`、`Trial`、`Attempt`、`Lease`、`Artifact` | 冻结一次运行的计划，调度并执行 live 试验 | 判定规则、分数计算、门禁策略 |
| 评测结果 | `Observation`、`TrialResult`、`Verdict`、`Score`、`Summary` | 根据事实与检查项计算判定、分数和统计，接收外部观测导入 | 任务调度、环境连接、发布结论 |
| 对比与报告 | `Comparison`、`Delta`、`GatePolicy`、`GateDecision`、`Report` | 基线对比、门禁判断、报告渲染与封存 | 原始试验执行、判定公式 |

上下文依赖方向如下。

```mermaid
flowchart LR
    Catalog[被测资产] --> Exec[执行]
    Suites[测试资产] --> Exec
    Exec --> Eval[评测结果]
    Suites --> Eval
    Eval --> Report[对比与报告]
    Exec --> Report
    Catalog --> Report
```

写操作只由对象所属上下文负责。其他上下文通过 ID 引用对象，不直接修改它的表。运行创建时，执行上下文读取被测资产与测试资产的数据并写入冻结清单。查询页面可以读取跨上下文投影，但不获得写权限。

## 上下文定义

### 被测资产

这个上下文回答两个问题：被测的是哪个系统，测试在哪个环境运行。

对象如下。

| 对象 | 字段 | 说明 |
| --- | --- | --- |
| `System` | `id`、`name`、`description`、`created_ms` | 被测系统的稳定身份。`id` 创建后不可修改，名称可以更新。 |
| `Build` | `id`、`system_id`、`build`、`commit`、`created_ms` | 被测系统的一个不可变构建版本。`(system_id, build)` 唯一。 |
| `Environment` | `id`、`name`、`adapter`、`config`、`created_ms` | 运行环境配置。`adapter` 选择执行器驱动，例如 `sandbox` 或 `http`。`config` 由对应适配器校验。 |
| `CatalogTarget` | `build_id`、`base_url`、`systems`、`created_ms`、`updated_ms` | 构建历史核验目标：按平台侧 `build_id` 映射部署侧 `base_url` 与允许查询的 `systems`。 |

规则如下。

- `System` 长期存在，一个系统有多个 `Build`，例如 `v1`、`v2`、`v3`。新增构建不会生成新的系统。
- `Build` 不可变。构建号 `build` 是业务标识，可以是 `v2` 或 CI 构建号。执行器只读运行冻结的构建字段，构建名称不决定通过或失败。
- `Environment` 是工作区内可复用的运行配置，不是构建版本的属性。连接地址、认证引用和连接白名单都属于 `config` 或环境策略。
- 运行创建时，`Run` 冻结 `System`、`Build`、`Environment` 的展示信息与配置快照。之后修改系统名称或环境配置不会改变历史运行的输入。
- 适配器注册表属于执行上下文。环境只保存适配器名称与配置，不保存适配器实现。
- 构建历史核验目标的配置行、校验与查询归被测资产（`catalog`）上下文，存于 `catalog_targets`，仅管理员可维护；超时、分页与响应上限等标量仍来自部署配置。运行时每次核验从数据库解析，执行适配器只接收已解析的目标。

### 测试资产

这个上下文保存测试定义，并把定义编译成可执行的运行计划。

对象如下。

| 对象 | 说明 |
| --- | --- |
| `Suite` | 测试集身份与名称。 |
| `SuiteVersion` | 测试集的不可变版本，包含名称、用例、数据行、步骤与检查项。版本号在内部保证可复现，在界面上作为版本历史展示。 |
| `Case` | 一组共享数据行、步骤与检查项的用例。 |
| `Row` | 一次试验的输入数据。 |
| `Step` | 调用某个操作契约的步骤，包含角色、参数与超时。 |
| `Check` | 对步骤输出的事实做值检查或评分检查。 |
| 操作契约 | 步骤可以调用的操作及其版本、参数、输出与允许角色。 |

规则如下。

- `SuiteVersion` 一经保存不可修改。版本包含的用例、检查项与操作版本进入运行清单。
- 操作契约是测试定义与执行适配器之间的端口。`suites` 用契约校验参数、输出类型与引用。执行适配器实现契约。`suites/registry.py` 声明了当前只读的构建字段读取和文本检查操作。
- 测试资产不判断当前环境是否支持某个检查项。环境与操作能力是否匹配由执行上下文在运行编译时校验。
- 运行编译依赖的 `Case`、`Step`、`Check` 结构继续保存在不可变版本中，运行清单冻结实际使用的用例与操作版本。

### 执行

这个上下文负责把一次评测运行稳定地执行完。

对象如下。

| 对象 | 说明 |
| --- | --- |
| `Run` | 一次评测运行。保存冻结计划、来源、选择范围、重复次数、状态与幂等键。 |
| `Trial` | 计划中的一个执行单元，由 `case_id`、`row_id`、`rep` 唯一确定。保存执行状态、当前 epoch 与租约。 |
| `Attempt` | 某个 `Trial` 的一次尝试。保存执行 worker、派发时间、结束时间与错误码。 |
| `Lease` | 执行 worker 对 `Trial` 的限时占用，与 `Attempt` 同生命周期管理。 |
| `Artifact` | 某次尝试产出的证据文件元数据，文件体存入对象存储。 |

`Run` 用明确的关系替代散落字段。

```text
Run
  plan: PlanSnapshot
    system: SystemSnapshot
    build: BuildRef
    environment: EnvironmentSnapshot | None
    suite: SuiteVersionRef
    repeats: int
  selection: RunSelection
  source: RunSource
  state: RunState
  idempotency_key: str
  manifest_sha: str
  created_ms: int
  ended_ms: int | None

RunSelection =
  | All
  | Selected(pairs: list<SelectionPair>)
  | Failed(parent_run_id: RunId)

RunSource =
  | Live
  | Imported(source_label: str)
```

规则如下。

- 新建 live 运行时必须提供被测系统、构建版本、运行环境、测试集版本、重复次数和选择范围。`Run` 冻结这些对象的快照与编译结果。
- `RunSelection` 是判别联合。`Selected` 必须携带至少一行，`Failed` 必须携带父运行。不存在「范围为 all 却带 `parent_id`」或「范围为 failed 却没有父运行」的状态。
- `RunSource` 区分执行来源。`Live` 运行在计划中冻结环境快照，创建 `Trial` 与 `Attempt`，由 worker 使用环境配置调用适配器。`Imported` 运行没有环境快照，不创建尝试，也不持有租约，试验事实由评测结果上下文提供。
- `Run` 继续使用 `QUEUED`、`RUNNING`、`CANCELLING`、`FINISHED`、`CANCELLED` 状态机，取消宽限、租约回收和封存扫描保持现有语义。
- 幂等键与请求摘要保留。相同幂等键与相同请求返回同一运行，相同键与不同请求返回冲突。
- 父运行关系属于 `RunSelection.Failed`。基线运行不属于执行上下文，它属于对比与报告。
- `Trial` 只负责执行状态。判定、检查结果与事实属于评测结果上下文的 `TrialResult`，通过 `trial_id` 关联。

### 评测结果

这个上下文把事实变成判定、分数和汇总。它同时承接 live 执行产生的事实与外部导入的观测。

对象如下。

| 对象 | 说明 |
| --- | --- |
| `Observation` | 一次试验获得的输入事实，包含 `case_id`、`row_id`、`rep`、`source_id` 与 `facts`。 |
| `TrialResult` | 一个试验的评测结果，包含判定、原因、检查结果、事实快照、来源 ID 与阻断标记。 |
| `Verdict` | `PASS`、`FAIL` 或 `UNKNOWN`。 |
| `Score` | 某个评分检查项在当前运行中的均值、样本数与缺失数。 |
| `Summary` | 本次运行的通过、失败、未知、阻断与稳定性统计，以及按用例统计与评分汇总。 |

规则如下。

- 判定函数保持纯函数。输入是测试资产中的检查项与数据行，加上事实，输出 `Verdict`、原因和检查结果。
- live 执行结束后，worker 把步骤事实交给评测上下文计算并保存 `TrialResult`。
- 外部导入由评测结果上下文负责。导入请求提供观测列表与来源标识。上下文校验观测键属于本次计划范围，拒绝重复的观测键和重复的来源 ID，并把结果保存为同一份 `TrialResult` 结构。
- 没有观测记录的导入试验记为 `DONE`、`UNKNOWN`、`MISSING_RECORD`，与当前行为保持一致。
- `Summary` 只包含度量。是否回归、是否阻断发布不属于这里。
- 计算版本作为 `Summary` 字段保存，例如 `metric_version = "v1"`，保证历史快照可解释。

### 对比与报告

这个上下文在运行封存后回答「与基线相比有没有退化」和「这次结果是否足以发布」。

对象如下。

| 对象 | 说明 |
| --- | --- |
| `Comparison` | 当前运行与基线运行之间的对比结果，包含 `basis_run_id`、对比口径指纹和按用例、数据行计算的 `Delta`。 |
| `Delta` | 同一逻辑试验在基线与当前运行之间的稳定性变化，取值为 `STABLE`、`UNSTABLE`、`INCOMPLETE`。 |
| `GatePolicy` | 发布门禁策略与版本，定义阻断、回归和完整的判定规则。 |
| `GateDecision` | 按策略计算出的结论，例如 `CLEAR`、`REGRESSION`、`FAILED`、`INCOMPLETE`、`BLOCKED`。 |
| `Report` | 已封存运行的展示快照，包含测试报告与分析报告的 Markdown 文本与生成时间。 |

规则如下。

- 基线是显式的对比输入。`Comparison` 保存 `basis_run_id`，并继续校验两次运行的对比口径指纹一致。
- 对比与门禁都基于已封存的 `Summary` 与 `TrialResult` 计算，不修改运行状态。
- 当前 `Summary.decision` 的实现迁移为默认 `GatePolicy` 的结果。指标字段与门禁结论分属两个上下文，后续修改门禁阈值不会改变历史指标含义。
- 测试报告与分析报告都由同一份封存快照渲染。证据附件仍由执行上下文维护，报告只引用附件元数据。
- 报告生成发生在运行封存阶段，封存后不可修改。

### 个人身份与站点授权

这个上下文负责个人账号、可撤销会话，以及由管理员维护的授权站点与自动登录凭据。

对象如下。

| 对象 | 字段 / 说明 |
| --- | --- |
| `User` | 个人账号，含 `username`、`password_hash`、`disabled` 与管理员标记 `is_admin`。 |
| `Session` | 可撤销的网页/CLI 会话，绑定用户、有效期与防伪令牌。 |
| `BrowserTarget` | 授权站点配置，存于 `browser_targets`：入口、允许来源、登录策略、截图采集、可选系统/构建绑定与重置/清理钩子。 |
| `BrowserLoginCredential` | 自动登录凭据，存于 `browser_login_credentials`：`credential_ref`、账号与加密后的密码密文。 |

规则如下。

- 管理员由 `users.is_admin` 标识，可通过 CLI（`create-user --admin`、`grant-admin`、`revoke-admin`）维护；每次鉴权读取数据库当前角色，授权或撤销在下一次请求即生效；隔离测试模式的主体视为管理员。
- 授权站点、自动登录凭据与构建历史核验目标由管理员在「站点」页面（`/targets` 及其子页面）以结构化表单维护；普通登录账号只读可见站点摘要列表（`GET /api/v1/browser-targets`），写接口与非摘要读接口对非管理员返回 `403 FORBIDDEN`。
- 自动登录凭据密码使用 `APP_ENCRYPTION_KEY`（32 字节 URL-safe Base64）做 AES-256-GCM 加密，密文格式 `v1:<base64url(nonce || ciphertext)>`；接口与页面只写不读，永不返回密码或密文，编辑时密码留空保留原密码。backend/worker 在每次自动登录时解密，经私有控制协议按次传给执行器，明文不进入目标策略快照、证据、日志或模型输入；密钥缺失/非法时写入返回 `503 CONFIGURATION_ERROR`，解密失败按 `LOGIN_CREDENTIALS_INVALID` 处理。
- 运行时不做进程内缓存：站点列表、探索创建、每步再授权、运行创建冻结策略版本、worker 再校验与直播/接管每次直接读库。配置修改对新请求与新登录立即生效，无需重启；已冻结的运行/探索快照不变，删除站点或收窄来源会在下一次再授权时阻止进行中的动作。
- 空站点表允许启动（`HOSTED_BROWSER_ENABLED=true` 时仅记录告警），运行时返回 `TARGET_NOT_CONFIGURED`。旧环境变量 `BROWSER_TARGETS`、`BROWSER_LOGIN_CREDENTIALS`、`CATALOG_TARGETS` 仅由一次性导入命令 `make import-config` 读取，运行时无兜底且不自动导入。

## 跨上下文主流程

### live 运行

1. 用户在被测资产中已有 `System`、`Build` 与 `Environment`，在测试资产中已有 `SuiteVersion`。
2. 客户端提交创建 live 运行请求，携带被测对象引用、测试集版本、重复次数与 `RunSelection.All` 或 `Selected`。
3. 执行上下文加载被测资产和测试资产，校验引用、范围、操作版本与环境能力，生成冻结清单和全部 `Trial`。
4. 服务端在事务内写入 `Run` 和 `Trial`，提交后发送 Taskiq 唤醒提示。幂等与冲突处理保持现有语义。
5. Worker 通过租约领取 `Trial`，创建 `Attempt`，在 `dispatched_ms` 落库后启动独立执行进程。
6. 执行适配器按环境配置执行步骤，产出事实与附件。执行上下文记录尝试结果与附件索引。
7. 评测结果上下文根据测试集检查项计算 `TrialResult`。全部试验终态后生成 `Summary`。
8. 对比与报告上下文按需计算 `Comparison` 与 `GateDecision`，并在封存事务内写入报告快照。

### 导入评测

1. 客户端提交导入请求，提供被测对象引用、测试集版本、重复次数、选择范围与观测列表。这个流程不需要环境或 worker。
2. 执行上下文创建 `Run`，`source` 为 `Imported`，冻结计划并生成 `Trial`。
3. 评测结果上下文校验观测键与来源 ID，计算每个 `Trial` 的 `TrialResult`。缺少观测的试验记为 `UNKNOWN`。
4. 运行封存后生成 `Summary` 与报告，后续对比、门禁和查询流程与 live 运行一致。

### 对比与门禁

1. 运行封存后，客户端选择一次已完成运行作为基线。
2. 对比上下文校验口径指纹，计算 `Delta` 并保存 `Comparison`。
3. 门禁上下文使用指定版本的 `GatePolicy` 计算 `GateDecision`。
4. 报告渲染可以引用 `Comparison` 与 `GateDecision`，生成新的报告版本，不修改原始运行快照。

## 接口形态

接口使用业务语言，资源边界与上下文一致。错误响应继续使用 `{"code","message","field","retryable"}`。

| 方法与路径 | 上下文 | 用途 |
| --- | --- | --- |
| `GET /api/v1/systems`、`POST /api/v1/systems` | 被测资产 | 列出或创建被测系统 |
| `GET /api/v1/systems/{system_id}`、`PATCH /api/v1/systems/{system_id}` | 被测资产 | 读取或修改系统展示信息 |
| `GET /api/v1/systems/{system_id}/builds`、`POST /api/v1/systems/{system_id}/builds` | 被测资产 | 列出或登记不可变构建版本 |
| `GET /api/v1/environments`、`POST /api/v1/environments` | 被测资产 | 管理运行环境配置 |
| `GET /api/v1/suites`、`POST /api/v1/suites/{suite_id}/versions` | 测试资产 | 列出测试集或追加不可变版本 |
| `POST /api/v1/runs` | 执行 | 创建 live 运行 |
| `POST /api/v1/runs/import` | 执行与评测结果 | 创建导入评测运行 |
| `GET /api/v1/runs/{run_id}`、`POST /api/v1/runs/{run_id}/cancel` | 执行 | 查询进度或请求取消 |
| `GET /api/v1/runs/{run_id}/trials`、`GET /api/v1/trials/{trial_id}` | 执行与评测结果 | 查询试验与结果明细 |
| `GET /api/v1/runs/{run_id}/summary` | 评测结果 | 读取已封存度量快照 |
| `POST /api/v1/runs/{run_id}/comparisons` | 对比与报告 | 基于指定基线计算对比 |
| `GET /api/v1/runs/{run_id}/reports/{kind}` | 对比与报告 | 读取已封存报告 |
| `GET /api/v1/artifacts/{artifact_id}` | 执行 | 下载证据附件 |
| `GET /api/v1/browser-targets` | 个人身份 | 所有登录账号只读查看站点摘要列表 |
| `POST/GET/PUT/DELETE /api/v1/browser-targets...` | 个人身份 | 管理员维护授权站点完整配置 |
| `GET/POST/PUT/DELETE /api/v1/browser-login-credentials...` | 个人身份 | 管理员维护自动登录凭据（密码只写不读） |
| `GET/POST/PUT/DELETE /api/v1/catalog-targets...` | 被测资产 | 管理员维护构建历史核验目标 |

创建 live 运行的请求示例。

```json
{
  "system_id": "test-lens",
  "build_id": "bld_example",
  "environment_id": "sandbox",
  "suite": {
    "id": "metadata",
    "version": 2
  },
  "repeats": 1,
  "selection": {
    "kind": "all"
  }
}
```

失败复跑的 `selection` 示例。

```json
{
  "kind": "failed",
  "parent_run_id": "run_0123456789abcdef"
}
```

导入评测的请求使用独立入口，避免把 `observations` 作为 live 请求的可选字段。

```json
{
  "system_id": "test-lens",
  "build_id": "bld_example",
  "suite": {
    "id": "metadata",
    "version": 2
  },
  "repeats": 1,
  "selection": {
    "kind": "all"
  },
  "source_label": "ci-import-2026-12-18",
  "observations": [
    {
      "case_id": "metadata",
      "row_id": "build",
      "rep": 1,
      "source_id": "obs-1",
      "facts": {"read": {"text": "dev"}, "inspect": {"present": true, "length": 3}}
    }
  ]
}
```

接口规则如下。

- 不再提供 `targets` 资源。运行创建直接引用 `system_id`、`build_id` 与 `environment_id`。
- 创建 live 运行的请求不需要 `observations`、`parent_id`、`basis_id`。导入请求不需要 `environment_id`。互斥字段由请求模型表达，客户端不再拼装条件字段。
- 基线只出现在对比请求中，不再写入创建运行的请求。
- 运行响应可以返回冻结对象的展示快照，例如系统名称、构建号和环境名称，方便列表与详情展示。
- 接口继续使用 `/api/v1` 前缀。当前项目尚未对外发布，直接以新契约替换旧契约，不保留并行版本。

## 后端模块结构

后端按上下文组织为垂直模块。每个模块拥有自己的模型、请求模型、用例、路由和纯函数。

```text
backend/src/test_lens/
  catalog/
    models.py       System, Environment, Build
    schemas.py      请求与响应模型
    service.py      创建、修改、查询用例
    api.py          /systems, /environments 路由
  suites/
    models.py       Suite, SuiteVersion
    schemas.py      SuiteVersion 定义
    compiler.py     定义校验与运行编译
    registry.py     操作契约
    service.py      版本保存与查询
    api.py          /suites 路由
  execution/
    models.py       Run, Trial, Attempt, Artifact
    schemas.py      运行创建与查询模型
    scheduler.py    租约领取、续租、回收与封存扫描
    worker.py       Supervisor 与任务处理
    runners/live.py 独立进程执行
    adapters/       环境适配器与 sandbox 实现
    service.py      创建运行、取消、查询
    api.py          /runs 路由
  evaluation/
    results.py      纯函数判定、评分与汇总
    models.py       Observation, TrialResult, Summary
    service.py      live 结果落库与导入校验
    api.py          /summary 与导入路由
  reporting/
    comparison.py   基线与 Delta 计算
    gate.py         门禁策略与结论
    reports.py      Markdown 渲染
    models.py       Comparison, Report
    service.py      封存与报告读取
    api.py          /comparisons 与 /reports 路由
  shared/
    db.py
    clock.py
    ids.py
    errors.py
    storage.py
    task_broker.py
```

模块规则如下。

- `application.py` 拆散到各上下文的 `service.py`。路由只做 HTTP 映射和错误转换，不写业务规则。
- `models.py` 按上下文拆分，共享 `Base` 与数据库会话工厂。跨上下文只保存 ID 引用，需要外键时由所属上下文提供稳定 ID。
- `domain/` 中的纯函数按归属移动。`compiler.py` 与 `registry.py` 进入 `suites`，`evaluation.py` 进入 `evaluation`，`reports.py` 与对比逻辑进入 `reporting`，`states.py` 中各类状态枚举跟随所属对象。
- `worker.py` 拆成调度、执行和适配器。Taskiq 入口只负责唤醒，具体租约与执行逻辑由 `execution` 模块负责。
- `tasks.py` 保持为队列入口与唤醒提示，不保存业务判定。
- 环境适配器实现 `suites` 定义的操作契约。适配器不再从 `target.spec` 读取 `profile` 与 `build`，而是接收环境配置与构建信息。
- `SUPPORTED_PROFILES` 被环境适配器能力查询替代。运行编译向执行上下文询问某个环境是否支持计划中的操作与连接白名单。

## 前端信息架构

前端页面按业务任务组织，不再逐页对应接口资源。

- 主导航保留被测系统、测试集和运行。原来的目标页改为被测系统列表。系统详情展示系统信息、构建版本历史和新增构建操作。
- 运行环境作为独立配置维护。当前只有 `sandbox` 时，系统使用默认环境，不在新建系统流程中要求用户填写环境名称。接入真实环境后，环境和适配器配置出现在设置或运行创建选择器中。
- 新建运行先选择被测系统，再选择该系统的构建版本、运行环境与测试集版本。选择范围用三种明确模式展示，失败复跑时再选择父运行。
- 导入评测作为独立入口，展示观测列表与来源标识，不与 live 运行共用同一组条件字段。
- 版本历史放在对象详情中。列表页展示每个对象的最新状态，不展示一条版本一行。

## 从现有模型迁移

迁移保留现有数据与报告，不重写历史快照。现有运行清单已经冻结了目标与测试集信息，历史运行可以继续按原快照渲染。

### 数据映射

| 现有数据 | 新对象 | 映射规则 |
| --- | --- | --- |
| `targets` 中相同 `id` 的多条修订 | `System` | 每个 `id` 生成一个系统。名称取最新修订的 `spec.name`，创建时间取最早修订。 |
| `targets` 中不同的 `spec.build` | `Build` | 按 `(system_id, build)` 生成不可变构建。相同构建号只保留一条记录。 |
| `targets` 中不同的 `spec.profile` | `Environment` | 按 profile 值生成环境。`adapter` 取 profile 值，当前数据生成一个 `sandbox` 环境。 |
| 历史 `targets` 修订 | 迁移映射表 | 保留 `(target_id, target_rev)` 到 `(system_id, build_id, environment_id)` 的映射，供历史运行与报告解释。 |
| `suites` | `Suite` 与 `SuiteVersion` | 按 `(id, rev)` 保留版本与版本号，内容不变。 |
| `runs` | `Run` | 目标引用改为系统、构建、环境三个引用，同时保留原清单快照。`scope` 映射到 `RunSelection`。`mode=import` 映射到 `RunSource.Imported`。 |
| `runs.manifest.observations` | `Observation` | 导入运行的观测从清单搬到评测结果上下文，原清单继续保留只读快照。 |
| `trials` 的状态与租约字段 | `Trial` | 保留执行状态、epoch 与租约字段。 |
| `trials` 的 `verdict`、`reason`、`result` | `TrialResult` | 按 `trial_id` 迁入评测结果表，判定与检查结构不变。 |
| `runs.basis_id` | `Comparison` | 已完成的对比生成基线记录。缺少对比数据的旧运行保持只读。 |
| `Summary.decision` | `GateDecision` | 按当前规则生成默认策略 `v1` 的结论，保留原值以便历史查询。 |
| `reports` | `Report` | 表结构保持不变，报告内容继续引用原快照。 |

### 迁移阶段

每个阶段结束时，现有后端集成测试应在对应新接口上通过。阶段之间通过兼容读取或适配层衔接，不长期保留双写。

1. 建立新上下文骨架与迁移表。新增 `catalog` 的 `System`、`Build`、`Environment` 和 `(target_id, target_rev)` 映射。从 `targets` 回填数据。此阶段保持 `/api/v1` 行为不变。
2. 拆分被测资产接口并切换运行创建。实现 `/systems` 与 `/environments`，创建运行改用系统、构建、环境三个引用。前端切换系统页与运行创建页后，删除 `targets` 写入接口。
3. 重组测试资产。移动编译与操作契约到 `suites`，删除编译期对 `profile` 的校验，把环境能力校验交给执行适配器注册表。测试集版本接口保持不变或按新接口版本升级。
4. 拆分执行与评测结果。拆出 `TrialResult` 与 `Observation` 表，worker 执行结束后调用评测上下文落库。把导入流程移到评测结果入口，从 live 请求模型删除 `observations`。
5. 拆分对比与门禁。把 `basis_id` 移到 `Comparison`，把 `Summary.decision` 移到 `GateDecision`。报告封存时按默认策略写入结论。
6. 切换前端信息架构并清理旧实现。删除 `targets` 表、旧路由与旧请求模型，`/api/v1` 直接由新模型提供。

### 必须保留的不变量

- `SuiteVersion` 与 `Build` 创建后不可修改。数据库继续用触发器或等价约束阻止更新和删除。
- 运行创建在单个事务内写入冻结清单和全部试验。幂等键与请求摘要保证重复提交返回同一运行。
- worker 租约、尝试唯一性、派发标记只写一次、终态不可修改、取消宽限和过期回收保持当前语义。
- 报告封存要求全部试验终态，且结构化快照与 Markdown 同时写入。封存后运行进入终态。
- 证据附件校验大小与 SHA-256，对象键唯一，下载时再次校验。

## 未决问题

以下问题不影响上下文边界，在进入实现前需要确认。

- 测试集接口使用 `version` 还是继续保留 `rev` 字段名。设计倾向在新接口使用 `version`，迁移映射层保留 `rev` 到 `version` 的对应关系。
- `Environment` 是否始终工作区共享，还是需要按系统绑定。当前设计按工作区共享，运行清单冻结环境快照。若真实系统需要同一环境名对应不同系统地址，应增加系统级环境绑定。
- 构建版本由用户手动登记还是由 CI 回调创建。领域模型只要求 `Build` 不可变，创建入口可以后续扩展。
- 门禁策略由谁配置。设计把策略与指标分开，默认策略 `v1` 复现当前 `Summary.decision` 规则，后续支持按项目选择策略。
- 导入评测是否需要独立的聚合根。当前设计把它放在 `RunSource.Imported`，以便复用报告与对比能力。如果导入数据量或来源管理继续增长，可以提升为独立 `ImportBatch` 聚合。
- 已确认接口保持 `/api/v1`：当前项目尚未对外发布，直接一次性替换旧契约，不引入 `/api/v2`。
