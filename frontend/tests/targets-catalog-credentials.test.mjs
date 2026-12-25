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

test('管理员管理自动登录凭据与构建历史核验目标，普通用户无权访问', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-catalog-credentials-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const adminPassword = await writePassword(tempDir, 'admin', 'admin-password-1')
  const viewerPassword = await writePassword(tempDir, 'viewer', 'viewer-password-1')
  const platform = await startIsolatedPlatform({
    label: 'targets_catalog_credentials',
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } })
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

  await page.goto(`${root}targets`)
  await page.waitForURL((url) => url.pathname === '/login')
  await login('admin', 'admin-password-1')

  // 管理员在被测对象页看到接入配置管理入口。
  await page.goto(`${root}systems`)
  await page.getByRole('link', { name: '自动登录凭据', exact: true }).waitFor()
  await page
    .getByRole('link', { name: '构建历史核验目标', exact: true })
    .waitFor()

  // ===== 自动登录凭据 =====
  await page.getByRole('link', { name: '自动登录凭据', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/targets/credentials')
  await page.getByText('还没有配置自动登录凭据', { exact: true }).waitFor()

  await page.getByRole('button', { name: '新增凭据', exact: true }).click()
  await page.getByLabel('账号', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('凭据引用', { exact: true }).count(), 0)

  // 客户端必填校验。
  await page.getByRole('button', { name: '创建凭据', exact: true }).click()
  await page.getByText('请填写账号', { exact: true }).waitFor()
  await page.getByText('请填写密码', { exact: true }).waitFor()

  const secretPassword = 's3cr3t-pass-1'
  await page.getByLabel('账号', { exact: true }).fill('portal-user')
  await page.getByLabel('密码', { exact: true }).fill(secretPassword)
  await page.getByRole('button', { name: '创建凭据', exact: true }).click()

  const credentialCard = page.locator('[data-slot="card"]', { hasText: 'portal-user' })
  await credentialCard.waitFor()
  await credentialCard.getByRole('button', { name: '编辑', exact: true }).waitFor()
  const listedCredentials = await page.evaluate(async () => {
    const response = await fetch('/api/v1/browser-login-credentials')
    return response.json()
  })
  assert.equal(listedCredentials.total, 1)
  const credentialId = listedCredentials.items[0].id
  assert.match(credentialId, /^cred_[0-9a-f]{16}$/)
  assert.equal(listedCredentials.items[0].username, 'portal-user')
  assert.equal(typeof listedCredentials.items[0].updated_ms, 'number')
  assert.equal('password' in listedCredentials.items[0], false)
  assert.equal('password_ciphertext' in listedCredentials.items[0], false)
  assert.equal(JSON.stringify(listedCredentials).includes(secretPassword), false)
  const credentialCardText = await credentialCard.innerText()
  assert.equal(credentialCardText.includes(credentialId), true)
  assert.equal(credentialCardText.includes('portal-user'), true)
  assert.equal(credentialCardText.includes('更新时间：'), true)
  assert.equal((await page.locator('body').innerText()).includes(secretPassword), false)
  assert.equal(await page.locator('input[type="password"]').count(), 0)

  // 编辑：密码输入框为空且不回显；留空保存后账号更新、密码不变。
  await credentialCard.getByRole('button', { name: '编辑', exact: true }).click()
  await page.getByLabel('账号', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('凭据引用', { exact: true }).count(), 0)
  assert.equal(await page.getByLabel('账号', { exact: true }).inputValue(), 'portal-user')
  assert.equal(await page.getByLabel('密码', { exact: true }).inputValue(), '')
  assert.equal(
    await page.getByLabel('密码', { exact: true }).getAttribute('type'),
    'password',
  )
  assert.equal((await page.locator('body').innerText()).includes(secretPassword), false)

  await page.getByLabel('账号', { exact: true }).fill('portal-user-renamed')
  await page.getByRole('button', { name: '保存修改', exact: true }).click()
  const renamedCard = page.locator('[data-slot="card"]', { hasText: 'portal-user-renamed' })
  await renamedCard.waitFor()
  assert.equal((await page.locator('body').innerText()).includes(secretPassword), false)

  const updatedCredentials = await page.evaluate(async () => {
    const response = await fetch('/api/v1/browser-login-credentials')
    return response.json()
  })
  assert.equal(updatedCredentials.items.length, 1)
  assert.equal(updatedCredentials.items[0].id, credentialId)
  assert.equal(updatedCredentials.items[0].username, 'portal-user-renamed')
  assert.equal('password' in updatedCredentials.items[0], false)

  // 删除凭据：确认后从列表消失。
  await renamedCard.getByRole('button', { name: '删除', exact: true }).click()
  await page.getByRole('alertdialog').getByText('删除凭据？', { exact: true }).waitFor()
  await page.getByRole('button', { name: '确认删除', exact: true }).click()
  await renamedCard.waitFor({ state: 'detached' })
  await page.getByText('还没有配置自动登录凭据', { exact: true }).waitFor()
  const noCredentials = await page.evaluate(async () => {
    const response = await fetch('/api/v1/browser-login-credentials')
    return response.json()
  })
  assert.equal(noCredentials.items.length, 0)

  // ===== 构建历史核验目标 =====
  await page.getByRole('link', { name: '返回被测对象', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/systems')
  await page
    .getByRole('link', { name: '构建历史核验目标', exact: true })
    .click()
  await page.waitForURL((url) => url.pathname === '/targets/catalog')
  await page.getByText('还没有配置构建历史核验目标', { exact: true }).waitFor()

  // 预置被测对象与被测版本，供核验目标通过下拉选择。
  const seededCatalog = await page.evaluate(async () => {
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
    const build = await post('/api/v1/systems/sys_demo/builds', {
      build: 'v2',
      commit: 'abc123',
    })
    return { system, build }
  })
  assert.equal(seededCatalog.system.status, 201)
  assert.equal(seededCatalog.build.status, 201)
  const catalogBuildId = seededCatalog.build.body.id

  await page.getByRole('button', { name: '新增目标', exact: true }).click()
  await page.getByLabel('被测对象', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('构建 ID', { exact: true }).count(), 0)
  await page.getByLabel('服务根地址', { exact: true }).fill('https://build.example.com/path')
  await page.getByRole('button', { name: '创建目标', exact: true }).click()
  await page.getByText('请选择被测版本', { exact: true }).waitFor()
  await page
    .getByText('服务根地址必须是仅包含协议与主机的 http 或 https 地址', { exact: true })
    .waitFor()
  await page.getByText('请至少填写一个允许系统', { exact: true }).waitFor()
  assert.equal(
    await page.getByLabel('服务根地址', { exact: true }).getAttribute('aria-invalid'),
    'true',
  )

  await page.getByLabel('被测对象', { exact: true }).selectOption('sys_demo')
  await page
    .getByLabel('被测版本', { exact: true })
    .locator(`option[value="${catalogBuildId}"]`)
    .waitFor({ state: 'attached' })
  await page.getByLabel('被测版本', { exact: true }).selectOption(catalogBuildId)
  await page.getByLabel('服务根地址', { exact: true }).fill('https://build.example.com/')
  await page.getByRole('button', { name: '添加允许系统', exact: true }).click()
  await page.getByLabel('允许系统 1', { exact: true }).fill('sys_a')
  await page.getByRole('button', { name: '添加允许系统', exact: true }).click()
  await page.getByLabel('允许系统 2', { exact: true }).fill('sys_b')
  await page.getByRole('button', { name: '创建目标', exact: true }).click()

  const catalogCard = page.locator('[data-slot="card"]', { hasText: catalogBuildId })
  await catalogCard.waitFor()
  await catalogCard.getByRole('button', { name: '编辑', exact: true }).waitFor()
  const catalogCardText = await catalogCard.innerText()
  assert.equal(catalogCardText.includes(catalogBuildId), true)
  assert.equal(catalogCardText.includes('https://build.example.com'), true)
  assert.equal(catalogCardText.includes('sys_a'), true)
  assert.equal(catalogCardText.includes('sys_b'), true)

  const createdCatalog = await page.evaluate(async () => {
    const response = await fetch('/api/v1/catalog-targets')
    return response.json()
  })
  assert.equal(createdCatalog.total, 1)
  assert.equal(createdCatalog.items[0].build_id, catalogBuildId)
  assert.equal(createdCatalog.items[0].base_url, 'https://build.example.com')
  assert.deepEqual(createdCatalog.items[0].systems, ['sys_a', 'sys_b'])

  // 编辑：被测版本编号只读，修改根地址与系统列表后保存。
  await catalogCard.getByRole('button', { name: '编辑', exact: true }).click()
  await page.getByLabel('被测版本编号', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('被测版本编号', { exact: true }).inputValue(), catalogBuildId)
  assert.equal(await page.getByLabel('被测版本编号', { exact: true }).isEditable(), false)
  assert.equal(
    await page.getByLabel('服务根地址', { exact: true }).inputValue(),
    'https://build.example.com',
  )
  assert.equal(await page.getByLabel('允许系统 1', { exact: true }).inputValue(), 'sys_a')
  assert.equal(await page.getByLabel('允许系统 2', { exact: true }).inputValue(), 'sys_b')

  await page.getByLabel('服务根地址', { exact: true }).fill('https://build-v2.example.com')
  await page.getByLabel('允许系统 1', { exact: true }).fill('sys_a2')
  await page.getByRole('button', { name: '添加允许系统', exact: true }).click()
  await page.getByLabel('允许系统 3', { exact: true }).fill('sys_c')
  await page.getByRole('button', { name: '保存修改', exact: true }).click()
  await catalogCard.getByText('https://build-v2.example.com', { exact: true }).waitFor()
  const updatedCardText = await catalogCard.innerText()
  assert.equal(updatedCardText.includes('sys_a2'), true)
  assert.equal(updatedCardText.includes('sys_b'), true)
  assert.equal(updatedCardText.includes('sys_c'), true)

  const updatedCatalog = await page.evaluate(async () => {
    const response = await fetch('/api/v1/catalog-targets')
    return response.json()
  })
  assert.equal(updatedCatalog.items.length, 1)
  assert.equal(updatedCatalog.items[0].base_url, 'https://build-v2.example.com')
  assert.deepEqual(updatedCatalog.items[0].systems, ['sys_a2', 'sys_b', 'sys_c'])

  // 重复创建：同一被测版本再次创建返回 409 字段错误并显示提示。
  await page.getByRole('button', { name: '新增目标', exact: true }).click()
  await page.getByLabel('被测对象', { exact: true }).selectOption('sys_demo')
  await page
    .getByLabel('被测版本', { exact: true })
    .locator(`option[value="${catalogBuildId}"]`)
    .waitFor({ state: 'attached' })
  await page.getByLabel('被测版本', { exact: true }).selectOption(catalogBuildId)
  await page.getByLabel('服务根地址', { exact: true }).fill('https://dup.example.com')
  await page.getByRole('button', { name: '添加允许系统', exact: true }).click()
  await page.getByLabel('允许系统 1', { exact: true }).fill('sys_dup')
  await page.getByRole('button', { name: '创建目标', exact: true }).click()
  await page.getByText('构建历史核验目标已存在', { exact: false }).first().waitFor()
  await page.getByText('字段：build_id', { exact: false }).first().waitFor()
  assert.equal(
    await page.getByLabel('被测版本', { exact: true }).getAttribute('aria-invalid'),
    'true',
  )
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await page.getByRole('button', { name: '新增目标', exact: true }).waitFor()

  // 删除构建历史核验目标：确认后消失。
  await catalogCard.getByRole('button', { name: '删除', exact: true }).click()
  await page
    .getByRole('alertdialog')
    .getByText('删除构建历史核验目标？', { exact: true })
    .waitFor()
  await page.getByRole('button', { name: '确认删除', exact: true }).click()
  await catalogCard.waitFor({ state: 'detached' })
  await page.getByText('还没有配置构建历史核验目标', { exact: true }).waitFor()
  const noCatalog = await page.evaluate(async () => {
    const response = await fetch('/api/v1/catalog-targets')
    return response.json()
  })
  assert.equal(noCatalog.items.length, 0)

  // ===== 普通用户：无管理入口，直接访问得到 API 403 错误提示 =====
  await logout()
  await login('viewer', 'viewer-password-1')
  await page.goto(`${root}systems`)
  await page.getByRole('heading', { level: 1, name: '被测对象', exact: true }).waitFor()
  await page.getByText('演示被测对象', { exact: true }).waitFor()
  assert.equal(await page.getByRole('link', { name: '自动登录凭据', exact: true }).count(), 0)
  assert.equal(
    await page.getByRole('link', { name: '构建历史核验目标', exact: true }).count(),
    0,
  )

  await page.goto(`${root}targets/credentials`)
  await page.getByText('需要管理员权限', { exact: false }).first().waitFor()
  assert.equal(await page.locator('form').count(), 0)
  assert.equal(await page.getByRole('button', { name: '新增凭据', exact: true }).count(), 0)
  assert.equal(await page.getByText('还没有配置自动登录凭据', { exact: true }).count(), 0)

  await page.goto(`${root}targets/catalog`)
  await page.getByText('需要管理员权限', { exact: false }).first().waitFor()
  assert.equal(await page.locator('form').count(), 0)
  assert.equal(await page.getByRole('button', { name: '新增目标', exact: true }).count(), 0)
  assert.equal(await page.getByText('还没有配置构建历史核验目标', { exact: true }).count(), 0)

  const denied = await page.evaluate(async () => {
    const credentials = await fetch('/api/v1/browser-login-credentials')
    const catalog = await fetch('/api/v1/catalog-targets')
    return {
      credentialsStatus: credentials.status,
      credentialsBody: await credentials.json(),
      catalogStatus: catalog.status,
      catalogBody: await catalog.json(),
    }
  })
  assert.equal(denied.credentialsStatus, 403)
  assert.equal(denied.credentialsBody.code, 'FORBIDDEN')
  assert.equal(denied.catalogStatus, 403)
  assert.equal(denied.catalogBody.code, 'FORBIDDEN')
})
