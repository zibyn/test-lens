import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import catalogFixture from '../../backend/tests/fixtures/catalog-lookup.json' with { type: 'json' }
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

async function startCatalogServer() {
  const good = {
    id: 'bld_catalog_good',
    system_id: 'sample-system',
    build: 'v-target',
    commit: 'commit-good',
    created_ms: 2,
  }
  const wrong = {
    id: 'bld_catalog_wrong',
    system_id: 'sample-system',
    build: 'v-beta',
    commit: null,
    created_ms: 1,
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const send = (status, payload) => {
      const body = JSON.stringify(payload)
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
      res.end(body)
    }
    const match = url.pathname.match(/^\/api\/v1\/systems\/([^/]+)\/builds$/)
    if (req.method === 'GET' && match) {
      const systemId = decodeURIComponent(match[1])
      if (systemId === 'forbidden-system') {
        return send(403, { code: 'FORBIDDEN', message: 'forbidden' })
      }
      if (systemId !== 'sample-system') {
        return send(404, { code: 'NOT_FOUND', message: 'not found' })
      }
      const offset = Number(url.searchParams.get('offset') ?? '0')
      const limit = Number(url.searchParams.get('limit') ?? '50')
      return send(200, {
        items: structuredClone([wrong, good].slice(offset, offset + limit)),
        total: 2,
      })
    }
    return send(404, { code: 'NOT_FOUND', message: 'not found' })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    good,
    wrong,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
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
  const publicTargets = await page.evaluate(async () => {
    const response = await fetch('/api/v1/browser-targets')
    return (await response.json()).items
  })
  const siteA = publicTargets.find((item) => item.id === 'site-a')
  const siteB = publicTargets.find((item) => item.id === 'site-b')
  assert.ok(siteA && siteB)
  await page.goto(`${root}systems/${siteA.system_id}`, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-slot="card-title"]', { hasText: '站点甲' }).waitFor()
  await page.goto(`${root}systems/${siteB.system_id}`, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-slot="card-title"]', { hasText: '站点乙' }).waitFor()
  console.log('[通过] 普通浏览器登录后显示共享访问入口')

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
  await bobPage.goto(`${root}systems/${siteA.system_id}`, { waitUntil: 'domcontentloaded' })
  await bobPage.locator('[data-slot="card-title"]', { hasText: '站点甲' }).waitFor()
  await bobPage.goto(`${root}systems/${siteB.system_id}`, { waitUntil: 'domcontentloaded' })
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

test('工作台按用户任务组织入口，普通用户不见管理入口，未配置站点时说明探索限制', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-workbench-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const walkerPassword = await writePassword(tempDir, 'walker', 'walker-password-1')
  const adminPassword = await writePassword(tempDir, 'admin', 'admin-password-1')
  const platform = await startIsolatedPlatform({
    label: 'workbench_entries',
    isolatedTestMode: false,
    env: {
      ...process.env,
      BROWSER_TARGETS: '',
      HOSTED_BROWSER_ENABLED: 'false',
      EXPLORATION_MODEL_BASE_URL: '',
      EXPLORATION_MODEL_NAME: '',
      EXPLORATION_MODEL_API_KEY: '',
      TEST_LENS_MODEL_COMMAND: '',
      TEST_LENS_WORKER_LOOP: '',
      SESSION_COOKIE_SECURE: 'false',
    },
    prepare: async ({ databaseUrl, redisUrl }) => {
      await createUser(databaseUrl, redisUrl, 'walker', 'usr_walker', walkerPassword)
      await createUser(databaseUrl, redisUrl, 'admin', 'usr_admin', adminPassword, true)
    },
  })
  t.after(() => platform.stop())
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  page.setDefaultNavigationTimeout(20_000)

  async function login(username, password) {
    await page.goto(root, { waitUntil: 'domcontentloaded' })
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

  const writes = []
  page.on('request', (request) => {
    if (request.method() !== 'POST') return
    let pathname = ''
    try {
      pathname = new URL(request.url()).pathname
    } catch {
      return
    }
    if (pathname === '/api/v1/runs' || pathname === '/api/v1/exploration-requests') {
      writes.push(pathname)
    }
  })

  await login('walker', 'walker-password-1')
  await page.getByRole('heading', { level: 1, name: '工作台', exact: true }).waitFor()
  for (const title of ['开始测试', '导入评测', '探索网页', '查看结果']) {
    await page.locator('[data-slot="card-title"]', { hasText: title }).first().waitFor()
  }
  assert.equal(await page.getByRole('link', { name: '开始测试', exact: true }).getAttribute('href'), '/runs')
  assert.equal(await page.getByRole('link', { name: '导入评测', exact: true }).getAttribute('href'), '/runs/import')
  const viewResult = page.getByRole('link', { name: '查看结果', exact: true })
  assert.match(await viewResult.getAttribute('href'), /^\/runs\?view=history$/)
  assert.equal(await page.getByRole('link', { name: '准备被测对象', exact: true }).getAttribute('href'), '/systems')
  assert.equal(await page.getByRole('link', { name: '准备测试集', exact: true }).getAttribute('href'), '/suites')
  assert.equal(await page.getByRole('link', { name: '设计评测标准', exact: true }).getAttribute('href'), '/suites')
  const bodyText = await page.locator('body').innerText()
  assert.match(bodyText, /前提：/)
  assert.match(bodyText, /产物：/)
  assert.match(bodyText, /选择被测对象的访问入口、填写目标/)
  assert.match(bodyText, /尚未配置访问入口/)
  assert.match(bodyText, /联系管理员配置访问入口/)
  assert.match(bodyText, /模型未配置时/)
  assert.match(bodyText, /已发布的步骤测试和导入评测仍可正常使用/)
  assert.ok(await page.getByRole('button', { name: '开始探索', exact: true }).isDisabled())
  for (const name of ['被测对象与接入', '配置访问入口', '管理访问入口与凭据', '新增访问入口', '自动登录凭据', '构建历史核验目标']) {
    assert.equal(await page.getByRole('link', { name, exact: true }).count(), 0, `普通用户不应看到 ${name}`)
  }

  await page.goto(`${root}runs?state=FINISHED`, { waitUntil: 'domcontentloaded' })
  await page.getByRole('heading', { level: 1, name: '运行', exact: true }).waitFor()
  await page.goto(root, { waitUntil: 'domcontentloaded' })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByRole('heading', { level: 1, name: '工作台', exact: true }).waitFor()
  assert.deepEqual(writes, [], '打开、刷新或从历史返回工作台不应创建运行或探索')

  await page.goto(`${root}systems`, { waitUntil: 'domcontentloaded' })
  await page.getByText('还没有被测对象', { exact: true }).waitFor()
  assert.equal(await page.getByRole('link', { name: '自动登录凭据', exact: true }).count(), 0)
  const deniedStatus = await page.evaluate(async () => {
    const session = await (await fetch('/api/v1/session')).json()
    const response = await fetch('/api/v1/browser-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf_token },
      body: JSON.stringify({
        id: 'denied-site',
        name: '越权入口',
        entry_url: 'https://denied.example/',
        allowed_origins: ['https://denied.example'],
        login_mode: 'none',
        system_id: 'missing-system',
      }),
    })
    return response.status
  })
  assert.equal(deniedStatus, 403, '普通用户写入访问入口仍由后端拒绝')

  await logout()
  await login('admin', 'admin-password-1')
  await page.getByRole('heading', { level: 1, name: '工作台', exact: true }).waitFor()
  assert.equal(await page.getByRole('link', { name: '被测对象与接入', exact: true }).getAttribute('href'), '/systems')
  assert.equal(await page.getByRole('link', { name: '配置访问入口', exact: true }).getAttribute('href'), '/systems')
  assert.equal(await page.getByRole('link', { name: '管理访问入口与凭据', exact: true }).getAttribute('href'), '/systems')
  await page.goto(`${root}systems`, { waitUntil: 'domcontentloaded' })
  await page.getByText('还没有被测对象', { exact: true }).waitFor()
  await page.getByRole('link', { name: '自动登录凭据', exact: true }).waitFor()
  assert.deepEqual(writes, [])
})

test('系统路径从登记版本到全量核对，显示版本不符与无权读取，失败复测不含仅未知样例', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-system-path-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const alicePassword = await writePassword(tempDir, 'alice', 'alice-password-1')
  const adminPassword = await writePassword(tempDir, 'admin', 'admin-password-1')
  const catalog = await startCatalogServer()
  t.after(() => catalog.close())
  const platform = await startIsolatedPlatform({
    label: 'system_path',
    worker: true,
    isolatedTestMode: false,
    env: {
      ...process.env,
      BROWSER_TARGETS: '',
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
      await createUser(databaseUrl, redisUrl, 'admin', 'usr_admin', adminPassword, true)
    },
  })
  t.after(() => platform.stop())
  const adminApi = new PlatformClient(platform.baseUrl)
  await adminApi.signIn({ username: 'admin', password: 'admin-password-1' })
  const api = new PlatformClient(platform.baseUrl)
  await api.signIn({ username: 'alice', password: 'alice-password-1' })
  const deploySystem = 'deploy-app'
  await api.createSystem({ id: deploySystem, name: '被测部署' })
  const deployBuild = (await api.createBuild(deploySystem, { build: 'deploy-v1' })).data
  await api.request('POST', '/api/v1/environments', {
    body: { id: 'catalog', name: 'Catalog 只读环境', adapter: 'catalog', config: {} },
    expect: [201, 409],
  })
  await adminApi.request('POST', '/api/v1/catalog-targets', {
    body: {
      build_id: deployBuild.id,
      base_url: catalog.baseUrl,
      systems: ['sample-system', 'forbidden-system'],
    },
    expect: [201],
  })
  const suiteId = 'catalog-lookup'
  const spec = structuredClone(catalogFixture)
  spec.cases[0].rows = [
    {
      id: 'hit',
      values: { system_id: 'sample-system', build_id: catalog.good.id, expected_build: 'v-target' },
    },
    {
      id: 'wrong',
      values: { system_id: 'sample-system', build_id: catalog.wrong.id, expected_build: 'v-expected' },
    },
    {
      id: 'denied',
      values: { system_id: 'forbidden-system', build_id: 'bld_denied', expected_build: 'v1' },
    },
  ]
  await api.saveSuiteVersion(suiteId, spec)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(20_000)
  page.setDefaultNavigationTimeout(20_000)

  await page.goto(root, { waitUntil: 'domcontentloaded' })
  await page.getByLabel('用户名').fill('alice')
  await page.getByLabel('密码').fill('alice-password-1')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByTestId('current-user').waitFor()
  await page.getByRole('link', { name: '开始测试', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/runs')
  await page.goto(`${root}runs?suiteId=${suiteId}&suiteVersion=1`, {
    waitUntil: 'domcontentloaded',
  })
  await page.getByLabel('被测对象', { exact: true }).selectOption(deploySystem)
  await page.getByLabel('被测版本', { exact: true }).selectOption(deployBuild.id)
  await page.getByLabel('运行环境', { exact: true }).selectOption('catalog')
  const preview = page.locator('section[aria-label="提交前核对"]')
  await preview.filter({ hasText: 'catalog-lookup v1' }).waitFor()
  await preview.filter({ hasText: /样例数\s*3 个样例/ }).waitFor()
  await page.getByRole('button', { name: '开始测试', exact: true }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  const runId = page.url().split('/').pop()
  await waitUntil(
    async () => (await api.getRun(runId)).state === 'FINISHED',
    '系统路径全量运行未在时限内完成',
    30_000,
  )
  const trials = await api.listTrials(runId)
  const byRow = Object.fromEntries(trials.items.map((trial) => [trial.row_id, trial]))
  assert.equal(byRow.hit.verdict, 'PASS')
  assert.equal(byRow.wrong.verdict, 'FAIL')
  assert.equal(byRow.wrong.reason, 'ASSERTION_FAILED')
  assert.equal(byRow.denied.verdict, 'UNKNOWN')
  assert.equal(byRow.denied.reason, 'ACCESS_DENIED')
  const summary = await api.getSummary(runId)
  assert.equal(summary.totals.planned, 3)
  assert.equal(summary.totals.passed, 1)
  assert.equal(summary.totals.failed, 1)
  assert.equal(summary.totals.unknown, 1)
  const originGate = await api.getGateDecision(runId)
  const originReport = await api.getReport(runId, 'analysis')

  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  const summaryText = await page
    .locator('div')
    .filter({ hasText: /^本次结果摘要/ })
    .first()
    .innerText()
  assert.match(summaryText, /失败：1 次/)
  assert.match(summaryText, /无法判定：1 次/)
  const wrongRow = page.getByRole('row').filter({ hasText: 'wrong' }).first()
  await wrongRow.waitFor()
  await wrongRow.click()
  await page.getByRole('cell', { name: 'build_matches', exact: true }).waitFor()
  const checkRow = page.getByRole('row', { name: /^build_matches/ })
  await checkRow.waitFor()
  assert.match(await checkRow.innerText(), /失败/)
  assert.match(await checkRow.innerText(), /v-beta/)
  assert.match(await checkRow.innerText(), /v-expected/)

  const deniedRow = page.getByRole('row').filter({ hasText: 'denied' }).first()
  await deniedRow.waitFor()
  await deniedRow.click()
  await page.getByText('ACCESS_DENIED').first().waitFor()
  assert.match(await deniedRow.innerText(), /无法判定/)

  await page.goto(`${root}runs?suiteId=${suiteId}&suiteVersion=1`, {
    waitUntil: 'domcontentloaded',
  })
  await page.getByLabel('被测对象', { exact: true }).selectOption(deploySystem)
  await page.getByLabel('被测版本', { exact: true }).selectOption(deployBuild.id)
  await page.getByLabel('运行环境', { exact: true }).selectOption('catalog')
  await page.getByRole('radio', { name: '复测失败样例' }).click()
  await page.getByLabel('原运行（必选）', { exact: true }).selectOption(runId)
  await preview.filter({ hasText: '复测失败样例（1 条）' }).waitFor()
  const retestPreview = await preview.innerText()
  assert.match(retestPreview, /样例数\s*1 个样例/)
  assert.match(retestPreview, /计划次数\s*1 次/)
  assert.doesNotMatch(retestPreview, /样例数\s*2 个样例/)
  await page.getByRole('button', { name: '开始测试', exact: true }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  const retestRunId = page.url().split('/').pop()
  assert.notEqual(retestRunId, runId)
  await waitUntil(
    async () => (await api.getRun(retestRunId)).state === 'FINISHED',
    '失败样例复测运行未在时限内完成',
    30_000,
  )
  const retestTrials = await api.listTrials(retestRunId)
  assert.deepEqual(
    retestTrials.items.map((trial) => [trial.row_id, trial.verdict]),
    [['wrong', 'FAIL']],
  )
  assert.deepEqual(await api.getGateDecision(runId), originGate)
  assert.equal(await api.getReport(runId, 'analysis'), originReport)
})
