import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'

const execFileAsync = promisify(execFile)
const BACKEND_DIR = path.resolve(import.meta.dirname, '../../backend')
const SYSTEM_ID = 'acceptance-app'
const SUITE_ID = 'acceptance-retest'

async function writePassword(dir, name, password) {
  const file = path.join(dir, `${name}.pw`)
  await writeFile(file, `${password}\n`, 'utf8')
  await chmod(file, 0o600)
  return file
}

async function createUser(databaseUrl, redisUrl, username, userId, passwordFile) {
  await execFileAsync(
    path.join(BACKEND_DIR, '.venv/bin/python'),
    [
      '-m',
      'test_lens.identity.cli',
      'create-user',
      '--username',
      username,
      '--id',
      userId,
      '--password-file',
      passwordFile,
    ],
    {
      cwd: BACKEND_DIR,
      env: { ...process.env, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl },
    },
  )
}

async function waitUntil(check, message, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`${message}${lastError ? `: ${lastError.message}` : ''}`)
}

test('普通用户从登录到复验的网页路径，保留旧报告并共享访问且退出撤销会话', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-acceptance-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const alicePassword = await writePassword(tempDir, 'alice', 'alice-password-1')
  const bobPassword = await writePassword(tempDir, 'bob', 'bob-password-1')
  const targets = [
    {
      id: 'site-a',
      name: '站点甲',
      entry_url: 'https://site-a.example/app/',
      allowed_origins: ['https://site-a.example'],
      login_mode: 'none',
    },
    {
      id: 'site-b',
      name: '站点乙',
      entry_url: 'https://site-b.example/',
      allowed_origins: ['https://site-b.example'],
      login_mode: 'manual',
    },
  ]
  const platform = await startIsolatedPlatform({
    label: 'acceptance_path',
    worker: true,
    isolatedTestMode: false,
    env: {
      ...process.env,
      BROWSER_TARGETS: JSON.stringify(targets),
      HOSTED_BROWSER_ENABLED: 'false',
      EXPLORATION_MODEL_BASE_URL: '',
      EXPLORATION_MODEL_NAME: '',
      EXPLORATION_MODEL_API_KEY: '',
      TEST_LENS_MODEL_COMMAND: '',
      TEST_LENS_WORKER_LOOP: '',
      SESSION_COOKIE_SECURE: 'false',
    },
    prepare: async ({ databaseUrl, redisUrl }) => {
      await createUser(databaseUrl, redisUrl, 'alice', 'usr_alice', alicePassword)
      await createUser(databaseUrl, redisUrl, 'bob', 'usr_bob', bobPassword)
    },
  })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  await api.signIn({ username: 'alice', password: 'alice-password-1' })
  await api.createSystem({ id: SYSTEM_ID, name: '验收应用' })
  const v1 = (await api.createBuild(SYSTEM_ID, { build: 'v1' })).data
  const v2 = (await api.createBuild(SYSTEM_ID, { build: 'v2', commit: 'b123456' })).data
  await api.request('POST', '/api/v1/environments', {
    body: { id: 'sandbox', name: '默认沙盒', adapter: 'sandbox', config: {} },
    expect: [201, 409],
  })
  await api.saveSuiteVersion(SUITE_ID, {
    name: '验收复验样例',
    cases: [
      {
        id: 'checks',
        name: '提交号长度',
        rows: [{ id: 'target', values: { field: 'commit', min_length: 7 } }],
        steps: [
          {
            id: 'read',
            uses: 'build.field@1',
            role: 'reader',
            args: { field: { $: 'row.field' } },
            timeout_ms: 10000,
          },
          {
            id: 'inspect',
            uses: 'text.inspect@1',
            role: 'reader',
            args: { text: { $: 'facts.read.text' } },
            timeout_ms: 10000,
          },
        ],
        checks: [
          {
            id: 'present',
            actual: 'facts.inspect.present',
            op: 'eq',
            expected: true,
            block: true,
          },
          {
            id: 'length',
            actual: 'facts.inspect.length',
            op: 'gte',
            expected: { $: 'row.min_length' },
            block: true,
          },
        ],
      },
    ],
  })

  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())

  async function loginPage(page, username, password) {
    await page.goto(root, { waitUntil: 'domcontentloaded' })
    await page.getByLabel('用户名').fill(username)
    await page.getByLabel('密码').fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByTestId('current-user').waitFor()
    assert.equal(await page.getByTestId('current-user').innerText(), username)
  }

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  t.after(() => context.close())
  let page = await context.newPage()
  page.setDefaultTimeout(20_000)
  page.setDefaultNavigationTimeout(20_000)

  // 匿名访问受保护页面先进入登录入口；登录后看到共享站点。
  await page.goto(`${root}runs`, { waitUntil: 'domcontentloaded' })
  await page.waitForURL((url) => url.pathname === '/login')
  await loginPage(page, 'alice', 'alice-password-1')
  await page.goto(`${root}targets`, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-slot="card-title"]', { hasText: '站点甲' }).waitFor()
  await page.locator('[data-slot="card-title"]', { hasText: '站点乙' }).waitFor()
  console.log('[通过] 普通浏览器登录后显示共享站点')

  // 模型未配置时仍可从网页发布并运行已发布的无模型回归。
  await page.goto(`${root}runs?suiteId=${SUITE_ID}&suiteVersion=1`, {
    waitUntil: 'domcontentloaded',
  })
  await page.getByLabel('被测对象', { exact: true }).selectOption(SYSTEM_ID)
  await page.getByLabel('被测版本', { exact: true }).selectOption(v1.id)
  await page.getByLabel('运行环境', { exact: true }).selectOption('sandbox')
  await page.getByRole('button', { name: '开始测试', exact: true }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  const originRunId = page.url().split('/').pop()
  await waitUntil(
    async () => (await api.getRun(originRunId)).state === 'FINISHED',
    '初始无模型运行未在时限内完成',
  )
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  await page.getByRole('row').filter({ hasText: 'target' }).first().click()
  await page.getByRole('button', { name: '建立测试问题' }).first().click()
  await page.getByLabel('测试问题标题', { exact: true }).fill('提交号过短导致失败')
  await page.getByLabel('复核说明', { exact: true }).fill('构建 v2 已补充完整提交号')
  await page.getByRole('button', { name: '保存测试问题' }).click()
  await page.getByText('提交号过短导致失败', { exact: true }).waitFor()
  const originGateBefore = await api.getGateDecision(originRunId)
  const originReportBefore = await api.getReport(originRunId, 'analysis')

  // 从问题预填局部复测，再显式发起全量复验；每次产生新运行，原报告不变。
  await page.getByRole('link', { name: '预填局部复测（目标样例）' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await page.getByLabel('被测版本', { exact: true }).selectOption(v2.id)
  await page.getByRole('button', { name: '开始测试', exact: true }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  const selectedRunId = page.url().split('/').pop()
  await waitUntil(
    async () => (await api.getRun(selectedRunId)).state === 'FINISHED',
    '局部复测运行未完成',
  )
  await page.goto(`${root}runs/${originRunId}`, { waitUntil: 'domcontentloaded' })
  await page.getByText('提交号过短导致失败', { exact: true }).waitFor()
  await page.getByLabel('已创建的复测运行 ID').fill(selectedRunId)
  await page.getByRole('button', { name: '关联运行' }).click()
  await page.getByText('局部通过，待全量').first().waitFor()
  await page.getByText(/局部通过，待全量：仍需发起全量复测/).first().waitFor()

  await page.getByRole('link', { name: '预填全量复测' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await page.getByLabel('被测版本', { exact: true }).selectOption(v2.id)
  await page.getByRole('button', { name: '开始测试', exact: true }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  const fullRunId = page.url().split('/').pop()
  await waitUntil(
    async () => (await api.getRun(fullRunId)).state === 'FINISHED',
    '全量复验运行未完成',
  )
  await page.goto(`${root}runs/${originRunId}`, { waitUntil: 'domcontentloaded' })
  await page.getByText('提交号过短导致失败', { exact: true }).waitFor()
  await page.getByLabel('已创建的复测运行 ID').fill(fullRunId)
  await page.getByRole('button', { name: '关联运行' }).click()
  await page.getByText('目标样例在全量中通过', { exact: true }).first().waitFor()
  await page.getByText('全量发布检查', { exact: true }).first().waitFor()
  assert.notEqual(selectedRunId, originRunId)
  assert.notEqual(fullRunId, selectedRunId)
  assert.deepEqual(await api.getGateDecision(originRunId), originGateBefore)
  assert.equal(await api.getReport(originRunId, 'analysis'), originReportBefore)
  console.log('[通过] 网页建立测试问题并完成局部与全量复验，旧报告与发布检查保持不变')

  // 关闭工作台后重新登录，旧运行、问题与复验记录仍可查。
  await page.close()
  const secondContext = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  t.after(() => secondContext.close())
  page = await secondContext.newPage()
  page.setDefaultTimeout(20_000)
  await loginPage(page, 'alice', 'alice-password-1')
  await page.goto(`${root}runs/${originRunId}`, { waitUntil: 'domcontentloaded' })
  await page.getByText('提交号过短导致失败', { exact: true }).waitFor()
  await page.getByText('目标样例在全量中通过', { exact: true }).first().waitFor()
  assert.equal(await api.getReport(originRunId, 'analysis'), originReportBefore)
  console.log('[通过] 关闭工作台重新登录后仍可查看运行、问题与复验记录')

  // 用户乙共享站点与运行；退出后旧会话失效，无效会话被拒绝。
  const bobContext = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  t.after(() => bobContext.close())
  const bobPage = await bobContext.newPage()
  bobPage.setDefaultTimeout(20_000)
  await loginPage(bobPage, 'bob', 'bob-password-1')
  await bobPage.goto(`${root}targets`, { waitUntil: 'domcontentloaded' })
  await bobPage.locator('[data-slot="card-title"]', { hasText: '站点甲' }).waitFor()
  await bobPage.locator('[data-slot="card-title"]', { hasText: '站点乙' }).waitFor()
  await bobPage.goto(`${root}runs/${originRunId}`, { waitUntil: 'domcontentloaded' })
  await bobPage.getByText('提交号过短导致失败').first().waitFor()
  await bobPage.getByText('本次结果摘要', { exact: true }).waitFor()
  await bobPage.goto(`${root}runs`, { waitUntil: 'domcontentloaded' })
  await bobPage.getByText(originRunId.slice(0, 12)).first().waitFor()
  const bobCookie = (await bobContext.cookies(root)).find(
    (cookie) => cookie.name === 'test_lens_session',
  )
  assert.ok(bobCookie, '登录后应存在会话 Cookie')
  await bobPage.getByRole('button', { name: '退出登录', exact: true }).click()
  await bobPage.waitForURL((url) => url.pathname === '/login')
  const revoked = await fetch(`${platform.baseUrl}/api/v1/runs/${originRunId}`, {
    headers: { Cookie: `${bobCookie.name}=${bobCookie.value}` },
  })
  assert.equal(revoked.status, 401, '退出登录后旧会话应失效')
  const invalid = await fetch(`${platform.baseUrl}/api/v1/runs/${originRunId}`, {
    headers: { Cookie: 'test_lens_session=invalid' },
  })
  assert.equal(invalid.status, 401, '无效会话应被拒绝')
  console.log('[通过] 用户乙共享查看甲的运行与报告，退出后旧会话失效且无效会话被拒绝')
})
