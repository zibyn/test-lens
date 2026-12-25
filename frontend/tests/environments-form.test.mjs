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

test('环境表单通过下拉选择访问入口，不要求填写配置 JSON', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-environments-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const adminPassword = await writePassword(tempDir, 'admin', 'admin-password-1')
  const platform = await startIsolatedPlatform({
    label: 'environments_form',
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

  await page.goto(`${root}environments`)
  await page.waitForURL((url) => url.pathname === '/login')
  await page.getByLabel('用户名').fill('admin')
  await page.getByLabel('密码').fill('admin-password-1')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByTestId('current-user').waitFor()

  // 管理员预置一个被测对象访问入口，供浏览器环境选择。
  const targetResult = await page.evaluate(async () => {
    const session = await (await fetch('/api/v1/session')).json()
    const headers = {
      'Content-Type': 'application/json',
      'X-CSRF-Token': session.csrf_token,
    }
    const system = await fetch('/api/v1/systems', {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'sys_health', name: '健康检查系统', description: '' }),
    })
    const response = await fetch('/api/v1/browser-targets', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'health',
        name: '健康检查站',
        entry_url: 'https://health.example.com/',
        login_mode: 'none',
        system_id: 'sys_health',
      }),
    })
    return {
      systemStatus: system.status,
      status: response.status,
      body: await response.json(),
    }
  })
  assert.equal(targetResult.systemStatus, 201)
  assert.equal(targetResult.status, 201)

  await page.goto(`${root}environments`)
  await page.getByRole('button', { name: '保存环境', exact: true }).waitFor()
  assert.equal(await page.getByLabel('配置 JSON', { exact: true }).count(), 0)
  assert.equal(await page.getByLabel('访问入口', { exact: true }).count(), 0)

  // 浏览器环境必须选择访问入口，不再手填 target_id JSON，也不要求输入环境 ID。
  assert.equal(await page.getByLabel('环境 ID', { exact: true }).count(), 0)
  await page.getByLabel('名称', { exact: true }).fill('浏览器环境')
  await page.getByLabel('适配器', { exact: true }).selectOption('browser')
  await page.getByLabel('访问入口', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('配置 JSON', { exact: true }).count(), 0)
  assert.equal(await page.locator('textarea').count(), 0)
  const siteOptions = await page
    .getByLabel('访问入口', { exact: true })
    .locator('option')
    .evaluateAll((options) => options.map((option) => option.value))
  assert.deepEqual(siteOptions, ['', 'health'])
  await page.getByRole('button', { name: '保存环境', exact: true }).click()
  await page
    .locator('[data-slot="field-error"]', { hasText: '请选择访问入口' })
    .waitFor()
  assert.equal(
    await page.getByLabel('访问入口', { exact: true }).getAttribute('aria-invalid'),
    'true',
  )

  await page.getByLabel('访问入口', { exact: true }).selectOption('health')
  await page.getByRole('button', { name: '保存环境', exact: true }).click()
  const browserRow = page.getByRole('row').filter({ hasText: '浏览器环境' })
  await browserRow.waitFor()
  assert.match(await browserRow.innerText(), /访问入口：健康检查站（health）/)
  assert.equal((await browserRow.innerText()).includes('target_id'), false)

  const environments = await page.evaluate(async () => {
    const response = await fetch('/api/v1/environments')
    return response.json()
  })
  const browserEnv = environments.items.find((item) => item.name === '浏览器环境')
  assert.ok(browserEnv, '浏览器环境应出现在列表中')
  assert.match(browserEnv.id, /^env_[0-9a-f]{16}$/)
  assert.equal(browserEnv.adapter, 'browser')
  assert.deepEqual(browserEnv.config, { target_id: 'health' })

  // 沙箱环境不需要选择访问入口，配置保持空对象。
  await page.getByLabel('名称', { exact: true }).fill('沙盒环境')
  await page.getByLabel('适配器', { exact: true }).selectOption('sandbox')
  assert.equal(await page.getByLabel('访问入口', { exact: true }).count(), 0)
  await page.getByRole('button', { name: '保存环境', exact: true }).click()
  const sandboxRow = page.getByRole('row').filter({ hasText: '沙盒环境' })
  await sandboxRow.waitFor()

  const afterSandbox = await page.evaluate(async () => {
    const response = await fetch('/api/v1/environments')
    return response.json()
  })
  const sandboxEnv = afterSandbox.items.find((item) => item.name === '沙盒环境')
  assert.ok(sandboxEnv, '沙盒环境应出现在列表中')
  assert.match(sandboxEnv.id, /^env_[0-9a-f]{16}$/)
  assert.notEqual(sandboxEnv.id, browserEnv.id)
  assert.equal(sandboxEnv.adapter, 'sandbox')
  assert.deepEqual(sandboxEnv.config, {})
  assert.match(await sandboxRow.innerText(), /—/)
})
