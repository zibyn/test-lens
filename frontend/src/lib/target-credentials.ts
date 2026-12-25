import type { components } from '@/api/schema'
import { newClientId } from '@/lib/ids'

export type BrowserLoginCredential = components['schemas']['BrowserLoginCredential']
export type BrowserLoginCredentialCreate =
  components['schemas']['BrowserLoginCredentialCreate']
export type BrowserLoginCredentialUpdate =
  components['schemas']['BrowserLoginCredentialUpdate']

export interface CredentialFormState {
  id: string
  username: string
  password: string
}

export interface CredentialFormIssue {
  field: string
  message: string
}

const CREDENTIAL_REF_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const MAX_USERNAME_LENGTH = 200
const MAX_PASSWORD_LENGTH = 1024

export function emptyCredentialFormState(): CredentialFormState {
  return { id: newClientId('cred'), username: '', password: '' }
}

export function credentialFormStateFromCredential(
  credential: BrowserLoginCredential,
): CredentialFormState {
  return { id: credential.id, username: credential.username, password: '' }
}

export function validateCredentialForm(
  state: CredentialFormState,
  mode: 'create' | 'edit',
): CredentialFormIssue[] {
  const issues: CredentialFormIssue[] = []

  const id = state.id.trim()
  if (!id) {
    issues.push({ field: 'id', message: '凭据编号无效' })
  } else if (!CREDENTIAL_REF_PATTERN.test(id)) {
    issues.push({
      field: 'id',
      message: '凭据编号需以字母开头，仅包含字母、数字、下划线或短横线',
    })
  }

  const username = state.username.trim()
  if (!username) {
    issues.push({ field: 'username', message: '请填写账号' })
  } else if (username.length > MAX_USERNAME_LENGTH) {
    issues.push({
      field: 'username',
      message: `账号长度不能超过 ${MAX_USERNAME_LENGTH} 个字符`,
    })
  }

  if (mode === 'create') {
    if (!state.password) {
      issues.push({ field: 'password', message: '请填写密码' })
    } else if (state.password.length > MAX_PASSWORD_LENGTH) {
      issues.push({
        field: 'password',
        message: `密码长度不能超过 ${MAX_PASSWORD_LENGTH} 个字符`,
      })
    }
  } else if (state.password && state.password.length > MAX_PASSWORD_LENGTH) {
    issues.push({
      field: 'password',
      message: `密码长度不能超过 ${MAX_PASSWORD_LENGTH} 个字符`,
    })
  }

  return issues
}

export function toCredentialPayload(
  state: CredentialFormState,
  mode: 'create',
): BrowserLoginCredentialCreate
export function toCredentialPayload(
  state: CredentialFormState,
  mode: 'edit',
): BrowserLoginCredentialUpdate
export function toCredentialPayload(
  state: CredentialFormState,
  mode: 'create' | 'edit',
): BrowserLoginCredentialCreate | BrowserLoginCredentialUpdate {
  if (mode === 'create') {
    return {
      id: state.id.trim(),
      username: state.username.trim(),
      password: state.password,
    }
  }
  const update: BrowserLoginCredentialUpdate = { username: state.username.trim() }
  // 留空表示保留原密码：不发送 password 字段。
  if (state.password !== '') {
    update.password = state.password
  }
  return update
}
