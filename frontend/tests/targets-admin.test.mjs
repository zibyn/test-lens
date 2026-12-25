import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { serveFrontend } from './serve.mjs'

const execFileAsync = promisify(execFile)
const BACKEND_DIR = path.resolve(import.meta.dirname, '../../backend')

async function writePassword(dir, name, password) {
  const file = path.join(dir, `${name}.pw`)
  await writeFile(file, `${password}\n`, 'utf8')
  await chmod(file, 0o600)
  return file
}

async function createUser(databaseUrl, redisUrl, username, userId, passwordFile, admin = false) {
  const args = [
    '-m',
    'test_lens.identity.cli',
    'create-user',
    '--username',
    username,
    '--id',
    userId,
    '--password-file',
    passwordFile,
  ]
  if (admin) args.push('--admin')
  await execFileAsync(path.join(BACKEND_DIR, '.venv/bin/python'), args, {
    cwd: BACKEND_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl },
  })
}

test('管理员在被测对象下管理多个访问入口，普通用户只读且不能进入管理表单', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-targets-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const adminPassword = await writePassword(tempDir, 'admin', 'admin-password-1')
  const viewerPassword = await writePassword(tempDir, 'viewer', 'viewer-password-1')
  const platform = await startIsolatedPlatform({
    label: 'targets_admin',
    isolatedTestMode: false,
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/13',
      BROWSER_TARGETS: '',
      BROWSER_LOGIN_CREDENTIALS: '',
      CATALOG_TARGETS: '',
      HOSTED_BROWSER_ENABLED: 'false',
      EXPLORATION_MODEL_BASE_URL: '',
      EXPLORATION_MODEL_NAME: '',
      EXPLORATION_MODEL_API_KEY: '',
      TEST_LENS_MODEL_COMMAND: '',
      TEST_LENS_WORKER_LOOP: '',
      SESSION_COOKIE_SECURE: 'false',
    },
    prepare: async ({ databaseUrl, redisUrl }) => {
      await createUser(databaseUrl, redisUrl, 'admin', 'usr_admin', adminPassword, true)
      await createUser(databaseUrl, redisUrl, 'viewer', 'usr_viewer', viewerPassword)
    },
  })
  t.after(() => platform.stop())
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)

  async function login(username, password) {
    await page.getByLabel('用户名').fill(username)
    await page.getByLabel('密码').fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByTestId('current-user').waitFor()
    assert.equal(await page.getByTestId('current-user').innerText(), username)
  }

  async function logout() {
    await page.getByRole('button', { name: '退出登录', exact: true }).click()
    await page.waitForURL((url) => url.pathname === '/login')
    await page.getByLabel('用户名').waitFor()
  }

  await page.goto(`${root}systems`)
  await page.waitForURL((url) => url.pathname === '/login')
  await login('admin', 'admin-password-1')

  // 预置被测对象与自动登录凭据；访问入口在被测对象详情页维护。
  const seeded = await page.evaluate(async () => {
    const session = await (await fetch('/api/v1/session')).json()
    const headers = {
      'Content-Type': 'application/json',
      'X-CSRF-Token': session.csrf_token,
    }
    const post = async (url, body) => {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })
      return { status: response.status, body: await response.json() }
    }
    const system = await post('/api/v1/systems', {
      id: 'sys_demo',
      name: '演示被测对象',
      description: '',
    })
    const credential = await post('/api/v1/browser-login-credentials', {
      id: 'demo-cred',
      username: 'demo-user',
      password: 'demo-password-1',
    })
    return { system, credential }
  })
  assert.equal(seeded.system.status, 201)
  assert.equal(seeded.credential.status, 201)

  await page.goto(`${root}systems/sys_demo`)
  await page.getByText('还没有访问入口', { exact: true }).waitFor()
  assert.equal((await page.locator('body').innerText()).includes('BROWSER_TARGETS'), false)

  await page.getByRole('link', { name: '新增访问入口', exact: true }).click()
  await page.waitForURL(
    (url) => url.pathname === '/targets/new' && url.searchParams.get('systemId') === 'sys_demo',
  )

  // 结构化表单：全部字段通过输入框与列表编辑器完成，没有整段 JSON 文本框，所属对象不可改。
  assert.equal(await page.getByLabel('站点 ID', { exact: true }).count(), 0)
  assert.equal(await page.getByLabel('站点编号', { exact: true }).count(), 0)
  assert.equal(await page.getByLabel('被测版本', { exact: true }).count(), 0)
  assert.equal(await page.getByLabel('所属被测对象', { exact: true }).inputValue(), 'sys_demo')
  assert.equal(await page.getByLabel('所属被测对象', { exact: true }).isDisabled(), true)
  await page.getByLabel('访问入口名称', { exact: true }).fill('演示站点')
  await page.getByLabel('入口地址', { exact: true }).fill('https://app.example.com/login')

  await page.getByRole('button', { name: '添加授权来源', exact: true }).click()
  await page.getByLabel('授权来源 1', { exact: true }).fill('https://www.example.com')
  await page.getByRole('button', { name: '添加授权来源', exact: true }).click()
  await page.getByLabel('授权来源 2', { exact: true }).fill('https://auth.example.com')
  await page.getByRole('button', { name: '添加依赖来源', exact: true }).click()
  await page.getByLabel('依赖来源 1', { exact: true }).fill('https://cdn.example.com')

  await page.getByRole('radio', { name: '自动登录', exact: true }).click()
  await page.getByRole('button', { name: '添加登录页路径', exact: true }).click()
  await page.getByLabel('登录页路径 1', { exact: true }).fill('/login')
  await page.getByRole('button', { name: '添加登录页选择器', exact: true }).click()
  await page.getByLabel('登录页选择器 1', { exact: true }).fill('#login-form')
  await page.getByRole('button', { name: '添加登录允许来源', exact: true }).click()
  await page.getByLabel('登录允许来源 1', { exact: true }).fill('https://auth.example.com')
  await page.getByRole('button', { name: '添加允许请求', exact: true }).click()
  await page.getByLabel('允许请求 1 方法', { exact: true }).fill('POST')
  await page.getByLabel('允许请求 1 路径', { exact: true }).fill('/api/login')

  await page.getByLabel('账号核验选择器', { exact: true }).fill('[data-testid="account"]')
  await page.getByLabel('账号核验文本', { exact: true }).fill('演示账号')
  await page.getByLabel('项目空间核验选择器', { exact: true }).fill('.workspace')
  await page.getByLabel('项目空间核验文本', { exact: true }).fill('默认空间')

  await page.getByLabel('自动登录凭据', { exact: true }).selectOption('demo-cred')
  await page.getByLabel('用户名选择器', { exact: true }).fill('#username')
  await page.getByLabel('密码选择器', { exact: true }).fill('#password')
  await page.getByLabel('提交按钮选择器', { exact: true }).fill('button[type=submit]')
  await page.getByLabel('成功路径', { exact: true }).fill('/home')
  await page.getByLabel('超时（毫秒）', { exact: true }).fill('20000')

  await page.getByRole('checkbox', { name: '启用采集配置', exact: true }).click()
  await page.getByLabel('可采集区域', { exact: true }).fill('main')
  await page.getByRole('button', { name: '添加遮罩选择器', exact: true }).click()
  await page.getByLabel('采集遮罩选择器 1', { exact: true }).fill('.secret')
  await page.getByRole('button', { name: '添加敏感页面选择器', exact: true }).click()
  await page.getByLabel('敏感页面选择器 1', { exact: true }).fill('.token')

  await page.getByLabel('重置地址', { exact: true }).fill('https://app.example.com/reset')
  await page.getByLabel('清理地址', { exact: true }).fill('https://app.example.com/cleanup')

  assert.equal(await page.locator('textarea').count(), 0, '表单不应提供整段 JSON 文本框')

  await page.getByRole('button', { name: '创建访问入口', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/systems/sys_demo')
  await page.locator('[data-slot="card-title"]', { hasText: '演示站点' }).waitFor()

  const created = await page.evaluate(async () => {
    const response = await fetch('/api/v1/browser-targets')
    return response.json()
  })
  const demoSite = created.items.find((item) => item.name === '演示站点')
  assert.ok(demoSite, '创建后的访问入口应出现在被测对象的入口列表中')
  assert.match(demoSite.id, /^site_[0-9a-f]{16}$/)
  const demoSiteId = demoSite.id

  const saved = await page.evaluate(async (id) => {
    const response = await fetch(`/api/v1/browser-targets/${id}`)
    return response.json()
  }, demoSiteId)
  assert.equal(saved.id, demoSiteId)
  assert.equal(saved.name, '演示站点')
  assert.equal(saved.entry_url, 'https://app.example.com/login')
  assert.deepEqual(
    [...saved.allowed_origins].sort(),
    ['https://app.example.com', 'https://auth.example.com', 'https://www.example.com'],
  )
  assert.deepEqual(saved.dependency_origins, ['https://cdn.example.com'])
  assert.equal(saved.login_mode, 'auto')
  assert.deepEqual(saved.login.page_paths, ['/login'])
  assert.deepEqual(saved.login.page_selectors, ['#login-form'])
  assert.deepEqual(saved.login.allowed_origins, ['https://auth.example.com'])
  assert.deepEqual(saved.login.allowed_requests, [{ method: 'POST', path: '/api/login' }])
  assert.equal(saved.login.identity.account_selector, '[data-testid="account"]')
  assert.equal(saved.login.identity.account, '演示账号')
  assert.equal(saved.login.identity.workspace_selector, '.workspace')
  assert.equal(saved.login.identity.workspace, '默认空间')
  assert.equal(saved.login.auto.credential_ref, 'demo-cred')
  assert.equal(saved.login.auto.username_selector, '#username')
  assert.equal(saved.login.auto.password_selector, '#password')
  assert.equal(saved.login.auto.submit_selector, 'button[type=submit]')
  assert.equal(saved.login.auto.success_path, '/home')
  assert.equal(saved.login.auto.timeout_ms, 20000)
  assert.deepEqual(saved.capture, {
    region: 'main',
    mask_selectors: ['.secret'],
    sensitive_page_selectors: ['.token'],
  })
  assert.equal(saved.reset_url, 'https://app.example.com/reset')
  assert.equal(saved.cleanup_url, 'https://app.example.com/cleanup')
  assert.equal(saved.system_id, 'sys_demo')
  assert.equal('build_id' in saved, false)

  // 打开编辑页，确认表单读回全部嵌套值且所属被测对象不可改。
  await page
    .locator('[data-slot="card"]', { hasText: '演示站点' })
    .last()
    .getByRole('link', { name: '编辑', exact: true })
    .click()
  await page.waitForURL((url) => url.pathname === `/targets/${demoSiteId}`)
  await page.getByLabel('访问入口名称', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('入口编号', { exact: true }).inputValue(), demoSiteId)
  assert.equal(await page.getByLabel('入口编号', { exact: true }).isEditable(), false)
  assert.equal(await page.getByLabel('访问入口名称', { exact: true }).inputValue(), '演示站点')
  assert.equal(
    await page.getByLabel('入口地址', { exact: true }).inputValue(),
    'https://app.example.com/login',
  )
  assert.equal(await page.getByLabel('所属被测对象', { exact: true }).inputValue(), 'sys_demo')
  assert.equal(await page.getByLabel('所属被测对象', { exact: true }).isDisabled(), true)
  assert.equal(
    await page.getByRole('radio', { name: '自动登录', exact: true }).getAttribute('aria-checked'),
    'true',
  )
  assert.equal(await page.getByLabel('登录页路径 1', { exact: true }).inputValue(), '/login')
  assert.equal(await page.getByLabel('登录页选择器 1', { exact: true }).inputValue(), '#login-form')
  assert.equal(
    await page.getByLabel('登录允许来源 1', { exact: true }).inputValue(),
    'https://auth.example.com',
  )
  assert.equal(await page.getByLabel('允许请求 1 方法', { exact: true }).inputValue(), 'POST')
  assert.equal(await page.getByLabel('允许请求 1 路径', { exact: true }).inputValue(), '/api/login')
  assert.equal(
    await page.getByLabel('账号核验选择器', { exact: true }).inputValue(),
    '[data-testid="account"]',
  )
  assert.equal(await page.getByLabel('账号核验文本', { exact: true }).inputValue(), '演示账号')
  assert.equal(
    await page.getByLabel('项目空间核验选择器', { exact: true }).inputValue(),
    '.workspace',
  )
  assert.equal(await page.getByLabel('项目空间核验文本', { exact: true }).inputValue(), '默认空间')
  assert.equal(await page.getByLabel('自动登录凭据', { exact: true }).inputValue(), 'demo-cred')
  assert.equal(await page.getByLabel('用户名选择器', { exact: true }).inputValue(), '#username')
  assert.equal(await page.getByLabel('密码选择器', { exact: true }).inputValue(), '#password')
  assert.equal(
    await page.getByLabel('提交按钮选择器', { exact: true }).inputValue(),
    'button[type=submit]',
  )
  assert.equal(await page.getByLabel('成功路径', { exact: true }).inputValue(), '/home')
  assert.equal(await page.getByLabel('超时（毫秒）', { exact: true }).inputValue(), '20000')
  assert.equal(
    await page.getByRole('checkbox', { name: '启用采集配置', exact: true }).isChecked(),
    true,
  )
  assert.equal(await page.getByLabel('可采集区域', { exact: true }).inputValue(), 'main')
  assert.equal(await page.getByLabel('采集遮罩选择器 1', { exact: true }).inputValue(), '.secret')
  assert.equal(await page.getByLabel('敏感页面选择器 1', { exact: true }).inputValue(), '.token')
  assert.equal(
    await page.getByLabel('重置地址', { exact: true }).inputValue(),
    'https://app.example.com/reset',
  )
  assert.equal(
    await page.getByLabel('清理地址', { exact: true }).inputValue(),
    'https://app.example.com/cleanup',
  )
  const originValues = await page
    .locator('input[aria-label^="授权来源 "]')
    .evaluateAll((inputs) => inputs.map((input) => input.value))
  assert.deepEqual(
    originValues.sort(),
    ['https://app.example.com', 'https://auth.example.com', 'https://www.example.com'],
  )
  assert.equal(await page.locator('textarea').count(), 0)

  // 客户端校验：清空名称后保存提示错误且不发请求。
  await page.getByLabel('访问入口名称', { exact: true }).fill('')
  await page.getByRole('button', { name: '保存修改', exact: true }).click()
  await page.getByText('请填写访问入口名称', { exact: true }).first().waitFor()
  assert.equal(new URL(page.url()).pathname, `/targets/${demoSiteId}`)

  // 修改普通字段与嵌套列表后保存。
  await page.getByLabel('访问入口名称', { exact: true }).fill('演示站点（已更新）')
  await page.getByLabel('采集遮罩选择器 1', { exact: true }).fill('.secret-updated')
  await page.getByRole('button', { name: '添加遮罩选择器', exact: true }).click()
  await page.getByLabel('采集遮罩选择器 2', { exact: true }).fill('.secret-extra')
  await page.getByRole('button', { name: '添加允许请求', exact: true }).click()
  await page.getByLabel('允许请求 2 方法', { exact: true }).fill('GET')
  await page.getByLabel('允许请求 2 路径', { exact: true }).fill('/api/prefs')
  await page.getByLabel('超时（毫秒）', { exact: true }).fill('25000')
  await page.getByRole('button', { name: '保存修改', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/systems/sys_demo')
  await page.locator('[data-slot="card-title"]', { hasText: '演示站点（已更新）' }).waitFor()

  const updated = await page.evaluate(async (id) => {
    const response = await fetch(`/api/v1/browser-targets/${id}`)
    return response.json()
  }, demoSiteId)
  assert.equal(updated.id, demoSiteId)
  assert.equal(updated.name, '演示站点（已更新）')
  assert.equal(updated.login.auto.timeout_ms, 25000)
  assert.deepEqual(updated.capture.mask_selectors, ['.secret-updated', '.secret-extra'])
  assert.deepEqual(updated.login.allowed_requests, [
    { method: 'POST', path: '/api/login' },
    { method: 'GET', path: '/api/prefs' },
  ])
  assert.deepEqual(updated.login.page_paths, ['/login'])
  assert.deepEqual(updated.capture.sensitive_page_selectors, ['.token'])

  // 再创建一个访问入口，确认同一被测对象下可有多个入口且编号互不重复。
  await page.getByRole('link', { name: '新增访问入口', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/targets/new')
  assert.equal(await page.getByLabel('所属被测对象', { exact: true }).inputValue(), 'sys_demo')
  await page.getByLabel('访问入口名称', { exact: true }).fill('只读站点')
  await page.getByLabel('入口地址', { exact: true }).fill('https://readonly.example.com/')
  await page.getByRole('button', { name: '创建访问入口', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/systems/sys_demo')
  await page.locator('[data-slot="card-title"]', { hasText: '只读站点' }).waitFor()
  const afterSecond = await page.evaluate(async () => {
    const response = await fetch('/api/v1/browser-targets')
    return response.json()
  })
  const readonlySite = afterSecond.items.find((item) => item.name === '只读站点')
  assert.ok(readonlySite, '第二个访问入口应出现在同一被测对象下')
  assert.match(readonlySite.id, /^site_[0-9a-f]{16}$/)
  assert.notEqual(readonlySite.id, demoSiteId)
  assert.equal(readonlySite.system_id, 'sys_demo')
  const readonlySiteId = readonlySite.id

  // 删除：先确认再删除。
  await page
    .locator('[data-slot="card"]', { hasText: '演示站点（已更新）' })
    .last()
    .getByRole('button', { name: '删除', exact: true })
    .click()
  await page.getByRole('alertdialog').getByText('删除访问入口？', { exact: true }).waitFor()
  await page.getByRole('button', { name: '确认删除', exact: true }).click()
  await page
    .locator('[data-slot="card-title"]', { hasText: '演示站点（已更新）' })
    .waitFor({ state: 'detached' })
  const remaining = await page.evaluate(async () => {
    const response = await fetch('/api/v1/browser-targets')
    return response.json()
  })
  assert.deepEqual(
    remaining.items.map((item) => item.id),
    [readonlySiteId],
  )

  // 普通账号：只读浏览，没有管理入口，也不能进入管理表单。
  await logout()
  await login('viewer', 'viewer-password-1')
  await page.goto(`${root}systems/sys_demo`)
  await page.locator('[data-slot="card-title"]', { hasText: '只读站点' }).waitFor()
  assert.equal(await page.getByRole('link', { name: '新增访问入口', exact: true }).count(), 0)
  assert.equal(await page.getByRole('link', { name: '编辑', exact: true }).count(), 0)
  assert.equal(await page.getByRole('button', { name: '删除', exact: true }).count(), 0)
  assert.equal(await page.getByRole('link', { name: '探索此入口', exact: true }).count(), 1)

  await page.goto(`${root}targets/new?systemId=sys_demo`)
  await page.getByText('需要管理员权限', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '创建访问入口', exact: true }).count(), 0)
  assert.equal(await page.locator('form').count(), 0)

  await page.goto(`${root}targets/${readonlySiteId}`)
  await page.getByText('需要管理员权限', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '保存修改', exact: true }).count(), 0)

  const attempt = await page.evaluate(async (id) => {
    const session = await (await fetch('/api/v1/session')).json()
    const response = await fetch(`/api/v1/browser-targets/${id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': session.csrf_token,
      },
      body: JSON.stringify({
        id,
        name: '越权修改',
        entry_url: 'https://readonly.example.com/',
        login_mode: 'none',
        system_id: 'sys_demo',
      }),
    })
    return { status: response.status, body: await response.json() }
  }, readonlySiteId)
  assert.equal(attempt.status, 403)
  assert.equal(attempt.body.code, 'FORBIDDEN')

  const stillReadonly = await page.evaluate(async () => {
    const response = await fetch('/api/v1/browser-targets')
    return response.json()
  })
  assert.equal(
    stillReadonly.items.find((item) => item.id === readonlySiteId).name,
    '只读站点',
  )
})
