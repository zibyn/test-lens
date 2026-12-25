import type { components } from '@/api/schema'
import { ID_PATTERN, parseHttpUrl } from '@/lib/exploration'
import { newClientId } from '@/lib/ids'

export type TargetConfig = components['schemas']['TargetConfig']
export type LoginMode = TargetConfig['login_mode']

export interface TargetRequestRuleForm {
  method: string
  path: string
}

export interface TargetFormState {
  id: string
  name: string
  entry_url: string
  allowed_origins: string[]
  dependency_origins: string[]
  login_mode: LoginMode
  page_paths: string[]
  page_selectors: string[]
  login_allowed_origins: string[]
  allowed_requests: TargetRequestRuleForm[]
  account_selector: string
  account: string
  workspace_selector: string
  workspace: string
  credential_ref: string
  username_selector: string
  password_selector: string
  submit_selector: string
  success_path: string
  timeout_ms: string
  capture_enabled: boolean
  capture_region: string
  mask_selectors: string[]
  sensitive_page_selectors: string[]
  reset_url: string
  cleanup_url: string
  system_id: string
}

export interface TargetFormIssue {
  field: string
  message: string
}

// 已登记的关联对象编号。为 null 表示列表尚未加载成功（或无需校验），不做存在性检查。
export interface TargetReferenceOptions {
  system_ids?: ReadonlySet<string> | null
  credential_ids?: ReadonlySet<string> | null
}

const DEFAULT_TIMEOUT_MS = 15_000
const CREDENTIAL_REF_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const REQUEST_METHOD_PATTERN = /^[A-Za-z]{1,10}$/

export function newTargetId(): string {
  return newClientId('site')
}

export function emptyTargetFormState(systemId = ''): TargetFormState {
  return {
    id: newTargetId(),
    name: '',
    entry_url: '',
    allowed_origins: [],
    dependency_origins: [],
    login_mode: 'none',
    page_paths: [],
    page_selectors: [],
    login_allowed_origins: [],
    allowed_requests: [],
    account_selector: '',
    account: '',
    workspace_selector: '',
    workspace: '',
    credential_ref: '',
    username_selector: '',
    password_selector: '',
    submit_selector: '',
    success_path: '',
    timeout_ms: String(DEFAULT_TIMEOUT_MS),
    capture_enabled: false,
    capture_region: '',
    mask_selectors: [],
    sensitive_page_selectors: [],
    reset_url: '',
    cleanup_url: '',
    system_id: systemId,
  }
}

export function targetFormStateFromConfig(config: TargetConfig): TargetFormState {
  const login = config.login ?? null
  const auto = login?.auto ?? null
  const capture = config.capture ?? null
  return {
    id: config.id,
    name: config.name,
    entry_url: config.entry_url,
    allowed_origins: [...(config.allowed_origins ?? [])],
    dependency_origins: [...(config.dependency_origins ?? [])],
    login_mode: config.login_mode,
    page_paths: [...(login?.page_paths ?? [])],
    page_selectors: [...(login?.page_selectors ?? [])],
    login_allowed_origins: [...(login?.allowed_origins ?? [])],
    allowed_requests: (login?.allowed_requests ?? []).map((rule) => ({
      method: rule.method,
      path: rule.path,
    })),
    account_selector: login?.identity.account_selector ?? '',
    account: login?.identity.account ?? '',
    workspace_selector: login?.identity.workspace_selector ?? '',
    workspace: login?.identity.workspace ?? '',
    credential_ref: auto?.credential_ref ?? '',
    username_selector: auto?.username_selector ?? '',
    password_selector: auto?.password_selector ?? '',
    submit_selector: auto?.submit_selector ?? '',
    success_path: auto?.success_path ?? '',
    timeout_ms: String(auto?.timeout_ms ?? DEFAULT_TIMEOUT_MS),
    capture_enabled: capture !== null,
    capture_region: capture?.region ?? '',
    mask_selectors: [...(capture?.mask_selectors ?? [])],
    sensitive_page_selectors: [...(capture?.sensitive_page_selectors ?? [])],
    reset_url: config.reset_url ?? '',
    cleanup_url: config.cleanup_url ?? '',
    system_id: config.system_id,
  }
}

function cleanStrings(values: string[]): string[] {
  return values.map((value) => value.trim()).filter((value) => value.length > 0)
}

function cleanRequestRules(rules: TargetRequestRuleForm[]): TargetRequestRuleForm[] {
  return rules
    .map((rule) => ({ method: rule.method.trim().toUpperCase(), path: rule.path.trim() }))
    .filter((rule) => rule.method.length > 0 || rule.path.length > 0)
}

export function toTargetConfig(state: TargetFormState): TargetConfig {
  const login =
    state.login_mode === 'none'
      ? null
      : {
          page_paths: cleanStrings(state.page_paths),
          page_selectors: cleanStrings(state.page_selectors),
          allowed_origins: cleanStrings(state.login_allowed_origins),
          allowed_requests: cleanRequestRules(state.allowed_requests),
          identity: {
            account_selector: state.account_selector.trim(),
            account: state.account.trim(),
            workspace_selector: state.workspace_selector.trim() || null,
            workspace: state.workspace.trim() || null,
          },
          auto:
            state.login_mode === 'auto'
              ? {
                  credential_ref: state.credential_ref.trim(),
                  username_selector: state.username_selector.trim(),
                  password_selector: state.password_selector.trim(),
                  submit_selector: state.submit_selector.trim(),
                  success_path: state.success_path.trim() || null,
                  timeout_ms: Number(state.timeout_ms.trim()) || DEFAULT_TIMEOUT_MS,
                }
              : null,
        }
  return {
    id: state.id.trim(),
    name: state.name.trim(),
    entry_url: state.entry_url.trim(),
    allowed_origins: cleanStrings(state.allowed_origins),
    dependency_origins: cleanStrings(state.dependency_origins),
    login_mode: state.login_mode,
    login,
    capture: state.capture_enabled
      ? {
          region: state.capture_region.trim(),
          mask_selectors: cleanStrings(state.mask_selectors),
          sensitive_page_selectors: cleanStrings(state.sensitive_page_selectors),
        }
      : null,
    reset_url: state.reset_url.trim() || null,
    cleanup_url: state.cleanup_url.trim() || null,
    system_id: state.system_id.trim(),
  }
}

function isHttpOrigin(value: string): boolean {
  const parsed = parseHttpUrl(value)
  return (
    parsed !== null &&
    parsed.pathname === '/' &&
    parsed.search === '' &&
    parsed.hash === ''
  )
}

function validateOriginList(
  values: string[],
  field: string,
  label: string,
  issues: TargetFormIssue[],
) {
  values.forEach((value, index) => {
    const trimmed = value.trim()
    if (!trimmed) return
    if (!isHttpOrigin(trimmed)) {
      issues.push({
        field: `${field}.${index}`,
        message: `${label}第 ${index + 1} 项必须是仅包含协议与主机的 http 或 https 来源`,
      })
    }
  })
}

export function validateTargetForm(
  state: TargetFormState,
  references?: TargetReferenceOptions,
): TargetFormIssue[] {
  const issues: TargetFormIssue[] = []

  const id = state.id.trim()
  if (!id) {
    issues.push({ field: 'id', message: '请填写访问入口 ID' })
  } else if (!ID_PATTERN.test(id)) {
    issues.push({
      field: 'id',
      message: '访问入口 ID 需以字母开头，仅包含字母、数字、下划线或短横线',
    })
  }

  const name = state.name.trim()
  if (!name) {
    issues.push({ field: 'name', message: '请填写访问入口名称' })
  }

  if (!state.entry_url.trim()) {
    issues.push({ field: 'entry_url', message: '请填写入口地址' })
  } else if (!parseHttpUrl(state.entry_url)) {
    issues.push({ field: 'entry_url', message: '入口地址必须是有效的 http 或 https 地址' })
  }

  validateOriginList(state.allowed_origins, 'allowed_origins', '授权来源', issues)
  validateOriginList(state.dependency_origins, 'dependency_origins', '依赖来源', issues)

  const systemId = state.system_id.trim()
  if (!systemId) {
    issues.push({
      field: 'system_id',
      message: '请选择被测对象',
    })
  } else if (!ID_PATTERN.test(systemId)) {
    issues.push({
      field: 'system_id',
      message: '被测对象编号无效，请重新选择',
    })
  } else if (references?.system_ids && !references.system_ids.has(systemId)) {
    issues.push({
      field: 'system_id',
      message: '所选被测对象已不存在，请重新选择',
    })
  }

  if (state.login_mode !== 'none') validateLogin(state, issues, references)

  if (state.capture_enabled) {
    if (!state.capture_region.trim()) {
      issues.push({ field: 'capture.region', message: '请填写可采集区域选择器' })
    }
  }

  const resetUrl = state.reset_url.trim()
  const cleanupUrl = state.cleanup_url.trim()
  if (Boolean(resetUrl) !== Boolean(cleanupUrl)) {
    if (!resetUrl) {
      issues.push({
        field: 'reset_url',
        message: '访问入口重置与清理地址必须同时配置或同时省略',
      })
    } else {
      issues.push({
        field: 'cleanup_url',
        message: '访问入口重置与清理地址必须同时配置或同时省略',
      })
    }
  } else {
    if (resetUrl && !parseHttpUrl(resetUrl)) {
      issues.push({
        field: 'reset_url',
        message: '访问入口重置地址必须是有效的 http 或 https 地址',
      })
    }
    if (cleanupUrl && !parseHttpUrl(cleanupUrl)) {
      issues.push({
        field: 'cleanup_url',
        message: '访问入口清理地址必须是有效的 http 或 https 地址',
      })
    }
  }

  return issues
}

function validateLogin(
  state: TargetFormState,
  issues: TargetFormIssue[],
  references?: TargetReferenceOptions,
) {
  const pagePaths = cleanStrings(state.page_paths)
  state.page_paths.forEach((value, index) => {
    const trimmed = value.trim()
    if (!trimmed) return
    const wildcardValid =
      trimmed === '/*' || !trimmed.includes('*') || trimmed.endsWith('/*')
    if (!trimmed.startsWith('/') || !wildcardValid) {
      issues.push({
        field: `login.page_paths.${index}`,
        message: `登录页路径需以 / 开头，只支持精确路径或 /* 前缀（第 ${index + 1} 项）`,
      })
    }
  })
  const pageSelectors = cleanStrings(state.page_selectors)
  if (pagePaths.length === 0 && pageSelectors.length === 0) {
    issues.push({
      field: 'login',
      message: '登录策略必须配置登录页路径或页面选择器',
    })
  }

  validateOriginList(
    state.login_allowed_origins,
    'login.allowed_origins',
    '登录允许来源',
    issues,
  )

  state.allowed_requests.forEach((rule, index) => {
    const method = rule.method.trim()
    const path = rule.path.trim()
    if (!method && !path) return
    if (!method) {
      issues.push({
        field: `login.allowed_requests.${index}.method`,
        message: `请填写第 ${index + 1} 条登录允许请求的方法`,
      })
    } else if (!REQUEST_METHOD_PATTERN.test(method)) {
      issues.push({
        field: `login.allowed_requests.${index}.method`,
        message: `第 ${index + 1} 条登录允许请求的方法只能包含字母（最多 10 位）`,
      })
    }
    if (!path) {
      issues.push({
        field: `login.allowed_requests.${index}.path`,
        message: `请填写第 ${index + 1} 条登录允许请求的路径`,
      })
    } else if (!path.startsWith('/')) {
      issues.push({
        field: `login.allowed_requests.${index}.path`,
        message: `第 ${index + 1} 条登录允许请求的路径需以 / 开头`,
      })
    }
  })

  if (!state.account_selector.trim()) {
    issues.push({
      field: 'login.identity.account_selector',
      message: '请填写账号核验选择器',
    })
  }
  if (!state.account.trim()) {
    issues.push({
      field: 'login.identity.account',
      message: '请填写账号核验文本',
    })
  }
  const workspaceSelector = state.workspace_selector.trim()
  const workspace = state.workspace.trim()
  if (Boolean(workspaceSelector) !== Boolean(workspace)) {
    issues.push({
      field: 'login.identity',
      message: '登录项目空间核验必须同时配置选择器与预期值',
    })
  }

  if (state.login_mode !== 'auto') return

  const credentialRef = state.credential_ref.trim()
  if (!credentialRef) {
    issues.push({
      field: 'login.auto.credential_ref',
      message: '请选择自动登录凭据',
    })
  } else if (!CREDENTIAL_REF_PATTERN.test(credentialRef)) {
    issues.push({
      field: 'login.auto.credential_ref',
      message: '自动登录凭据编号无效，请重新选择',
    })
  } else if (
    references?.credential_ids &&
    !references.credential_ids.has(credentialRef)
  ) {
    issues.push({
      field: 'login.auto.credential_ref',
      message: '所选自动登录凭据已不存在，请重新选择',
    })
  }
  if (!state.username_selector.trim()) {
    issues.push({
      field: 'login.auto.username_selector',
      message: '请填写自动登录用户名选择器',
    })
  }
  if (!state.password_selector.trim()) {
    issues.push({
      field: 'login.auto.password_selector',
      message: '请填写自动登录密码选择器',
    })
  }
  if (!state.submit_selector.trim()) {
    issues.push({
      field: 'login.auto.submit_selector',
      message: '请填写自动登录提交按钮选择器',
    })
  }
  const successPath = state.success_path.trim()
  if (successPath && (!successPath.startsWith('/') || successPath.startsWith('//'))) {
    issues.push({
      field: 'login.auto.success_path',
      message: '自动登录成功路径需以 / 开头',
    })
  }
  const timeoutText = state.timeout_ms.trim()
  const timeout = Number(timeoutText)
  if (
    !timeoutText ||
    !Number.isInteger(timeout) ||
    timeout < 1_000 ||
    timeout > 60_000
  ) {
    issues.push({
      field: 'login.auto.timeout_ms',
      message: '自动登录超时需为 1000 到 60000 之间的整数（毫秒）',
    })
  }

  if (!state.allowed_requests.some((rule) => rule.method.trim() || rule.path.trim())) {
    issues.push({
      field: 'login.allowed_requests',
      message: '自动登录访问入口必须在允许请求中声明至少一条登录请求',
    })
  }
}
