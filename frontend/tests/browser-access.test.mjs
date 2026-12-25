import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchChromium } from '../../runner/lib/browser.js'
import { loadHistorySamples } from '../../runner/lib/history-samples.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { browserHealthTemplateSpec } from '../src/lib/browser-health-template.ts'
import { serveFrontend } from './serve.mjs'

const execFileAsync = promisify(execFile)
const BACKEND_DIR = path.resolve(import.meta.dirname, '../../backend')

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

test('两个账号共享站点配置，退出后不保留上个账号数据，旧链接需重新登录', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-access-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const alicePassword = await writePassword(tempDir, 'alice', 'alice-password-1')
  const bobPassword = await writePassword(tempDir, 'bob', 'bob-password-1')
  const targets = [
    {
      id: 'site-a',
      name: '站点甲',
      entry_url: 'https://site-a.example/app/',
      allowed_origins: ['https://site-a.example'],
      dependency_origins: ['https://static.site-a.example'],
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
    label: 'browser_access',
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
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)

  // 匿名访问受保护接口被拒绝，页面进入登录入口。
  const anonymous = await page.evaluate(
    async (url) => (await fetch(`${url}api/v1/systems`)).status,
    root,
  ).catch(() => null)
  assert.ok(anonymous === null || anonymous === 401)
  await page.goto(`${root}explorations/new`)
  await page.waitForURL((url) => url.pathname === '/login')
  await page.getByLabel('用户名').waitFor()

  async function login(username, password) {
    await page.getByLabel('用户名').fill(username)
    await page.getByLabel('密码').fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByTestId('current-user').waitFor()
    assert.equal(await page.getByTestId('current-user').innerText(), username)
  }

  await login('alice', 'alice-password-1')
  const publicTargets = await page.evaluate(async () => {
    const response = await fetch('/api/v1/browser-targets')
    return (await response.json()).items
  })
  const siteA = publicTargets.find((item) => item.id === 'site-a')
  const siteB = publicTargets.find((item) => item.id === 'site-b')
  assert.ok(siteA && siteB)
  await page.goto(`${root}systems/${siteA.system_id}`)
  await page.locator('[data-slot="card-title"]', { hasText: '站点甲' }).waitFor()
  assert.equal(await page.getByText('免登录', { exact: true }).count(), 1)
  await page.goto(`${root}systems/${siteB.system_id}`)
  await page.locator('[data-slot="card-title"]', { hasText: '站点乙' }).waitFor()
  assert.equal(await page.getByText('手动登录', { exact: true }).count(), 1)

  // 普通用户提交前只读取公开访问入口摘要，不调用管理员配置详情。
  const aliceApi = new PlatformClient(platform.baseUrl)
  await aliceApi.signIn({ username: 'alice', password: 'alice-password-1' })
  const runSystemId = siteA.system_id
  await aliceApi.createBuild(runSystemId, { build: 'v1' })
  await aliceApi.saveSuiteVersion('access-browser', browserHealthTemplateSpec())
  await aliceApi.request('POST', '/api/v1/environments', {
    body: { id: 'site-a-env', name: '站点甲环境', adapter: 'browser' },
    expect: [201],
  })
  const runRequests = []
  page.on('request', (request) => {
    try {
      runRequests.push(new URL(request.url()).pathname)
    } catch {
      // Ignore non-URL internal requests.
    }
  })
  await page.goto(`${root}runs?suiteId=access-browser&suiteVersion=1`)
  const runPreview = page.locator('section[aria-label="提交前核对"]')
  await runPreview.filter({ hasText: 'access-browser v1' }).waitFor()
  await page.getByLabel('被测对象', { exact: true }).selectOption(runSystemId)
  await page.getByLabel('访问入口', { exact: true }).selectOption('site-a')
  await runPreview.filter({ hasText: '站点甲（site-a）' }).waitFor()
  const runPreviewText = await runPreview.innerText()
  assert.match(runPreviewText, /平台执行/)
  assert.match(runPreviewText, /站点甲（site-a）/)
  assert.match(runPreviewText, /https:\/\/site-a\.example\/app\//)
  assert.match(runPreviewText, /样例数\s*3 个样例/)
  assert.ok(runRequests.includes('/api/v1/browser-targets'))
  assert.equal(
    runRequests.some(
      (pathname) =>
        pathname.includes('browser-login-credentials') ||
        pathname.startsWith('/api/v1/catalog-targets') ||
        /^\/api\/v1\/browser-targets\/[^/]+/.test(pathname),
    ),
    false,
  )

  await page.goto(`${root}systems/${siteA.system_id}`)
  await page.getByRole('link', { name: '探索此入口' }).first().click()
  await page.waitForURL((url) => url.pathname === '/explorations/new' && url.searchParams.get('target') === 'site-a')
  assert.equal(await page.getByLabel('网址').inputValue(), 'https://site-a.example/app/')
  await page.getByLabel('网址').fill('https://site-a.example/app/visible')
  await page.getByLabel('目标').fill('确认站点甲入口')
  let createCalls = 0
  const startCalls = []
  page.on('request', (req) => {
    if (req.method() !== 'POST') return
    const pathname = new URL(req.url()).pathname
    if (pathname === '/api/v1/exploration-requests') createCalls += 1
    if (pathname.endsWith('/start')) startCalls.push(pathname)
  })
  const savedResponse = page.waitForResponse(
    (res) =>
      res.request().method() === 'POST' &&
      res.url().endsWith('/api/v1/exploration-requests') &&
      res.status() === 201,
  )
  await page.getByRole('button', { name: '开始探索', exact: true }).click()
  const saved = await (await savedResponse).json()
  assert.equal(saved.target_id, 'site-a')
  // Worker 未启动时启动失败，但页面立即指向本轮任务，状态为已保存、未启动。
  await page.waitForURL((url) => url.pathname === `/explorations/tasks/${saved.id}`)
  await page.getByText('已保存、未启动', { exact: true }).waitFor()
  await page.getByText(/启动探索失败/).waitFor()
  await page.getByText('确认站点甲入口', { exact: false }).first().waitFor()
  await page.getByText('https://site-a.example/app/visible', { exact: true }).first().waitFor()
  await page.getByText(saved.id, { exact: true }).waitFor()
  assert.equal(new URL(page.url()).search, '')
  const stored = await page.evaluate(() =>
    JSON.stringify({
      session: Object.entries(window.sessionStorage),
      local: Object.entries(window.localStorage),
    }),
  )
  assert.equal(stored.includes('确认站点甲入口'), false)
  assert.equal(stored.includes('site-a.example'), false)
  assert.equal(createCalls, 1)
  assert.equal(startCalls.length, 1)
  assert.equal(startCalls[0], `/api/v1/exploration-requests/${saved.id}/start`)
  // 重试只重试本轮编号的启动，不重复创建。
  const retryResponse = page.waitForResponse(
    (res) =>
      res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith('/start'),
  )
  await page.getByRole('button', { name: '重试', exact: true }).click()
  assert.equal((await retryResponse).status(), 503)
  await page.waitForTimeout(300)
  assert.equal(createCalls, 1)
  assert.equal(startCalls.length, 2)
  assert.equal(startCalls[1], `/api/v1/exploration-requests/${saved.id}/start`)
  assert.equal(new URL(page.url()).pathname, `/explorations/tasks/${saved.id}`)
  // 刷新后仍只显示已保存、未启动，不自动启动也不重复创建。
  await page.reload()
  await page.getByText('已保存、未启动', { exact: true }).waitFor()
  assert.equal(await page.getByText(/启动探索失败/).count(), 0)
  await page.waitForTimeout(300)
  assert.equal(createCalls, 1)
  assert.equal(startCalls.length, 2)

  const reason = '仅授权用户可见的补证说明'
  const reviewRequestId = 'req_access_review_1'
  const seeded = await loadHistorySamples({
    databaseUrl: platform.databaseUrl,
    request_id: reviewRequestId,
    create_request: true,
    url: 'https://site-a.example/app/review',
    goal: '复核补证权限',
    target_id: 'site-a',
    stop_reason: 'GOAL_REACHED',
    missing_evidence: [],
    steps: [
      {
        source: 'ui',
        step: 1,
        object: '/app/review',
        observed_at_ms: Date.now(),
        facts: { action: 'read', target: '标题', text: '可见' },
        attachment_ref: null,
        missing_reason: null,
      },
    ],
  })
  await page.goto(`${root}explorations/${seeded.exploration_id}`)
  await page.locator('#review-reason').fill(reason)
  await page.getByRole('button', { name: '要求补证', exact: true }).click()
  await page.getByRole('listitem').filter({ hasText: reason }).waitFor()
  const redoLink = page.getByRole('link', { name: '查看理由并重做', exact: true })
  assert.equal(await redoLink.getAttribute('href'), `/explorations/new?retry=${reviewRequestId}`)
  assert.equal(new URL(page.url()).search.includes(encodeURIComponent(reason)), false)
  const reviewStored = await page.evaluate(() =>
    JSON.stringify({
      session: Object.entries(window.sessionStorage),
      local: Object.entries(window.localStorage),
    }),
  )
  assert.equal(reviewStored.includes(reason), false)
  await redoLink.click()
  await page.waitForURL(
    (url) =>
      url.pathname === '/explorations/new' &&
      url.searchParams.get('retry') === reviewRequestId,
  )
  assert.deepEqual([...new URL(page.url()).searchParams.keys()], ['retry'])
  assert.equal(new URL(page.url()).search.includes(encodeURIComponent(reason)), false)
  await page.locator('[data-supplement-reason]').waitFor()
  assert.ok((await page.locator('[data-supplement-reason]').innerText()).includes(reason))
  const retryStored = await page.evaluate(() =>
    JSON.stringify({
      session: Object.entries(window.sessionStorage),
      local: Object.entries(window.localStorage),
    }),
  )
  assert.equal(retryStored.includes(reason), false)
  assert.equal(createCalls, 1)
  assert.equal(startCalls.length, 2)
  await page.getByRole('link', { name: '取消重做', exact: true }).click()
  await page.waitForURL((url) => url.pathname === `/explorations/tasks/${reviewRequestId}`)
  assert.equal(createCalls, 1)
  assert.equal(startCalls.length, 2)

  const sessionCookie = (await page.context().cookies(root)).find(
    (cookie) => cookie.name === 'test_lens_session',
  )
  assert.ok(sessionCookie, '登录后应存在会话 Cookie')
  await page.getByRole('button', { name: '退出登录', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/login')
  await page.getByLabel('用户名').waitFor()
  assert.equal(await page.getByText('确认站点甲入口').count(), 0)
  assert.equal(
    await page.evaluate(() => window.sessionStorage.length + window.localStorage.length),
    0,
  )
  const revoked = await fetch(`${platform.baseUrl}/api/v1/session`, {
    headers: { Cookie: `${sessionCookie.name}=${sessionCookie.value}` },
  })
  assert.equal(revoked.status, 401, '退出登录后旧会话应失效')
  const anonymousExploration = await fetch(
    `${platform.baseUrl}/api/v1/explorations/${seeded.exploration_id}`,
  )
  assert.equal(anonymousExploration.status, 401)
  assert.equal((await anonymousExploration.text()).includes(reason), false)
  await page.goto(`${root}explorations/new?retry=${reviewRequestId}`)
  await page.waitForURL((url) => url.pathname === '/login')
  assert.equal((await page.locator('body').innerText()).includes(reason), false)

  // 重新打开旧链接时需要重新登录；共享站点和请求对另一账号仍可读。
  await page.goto(`${root}explorations/new?request=${saved.id}`)
  await page.waitForURL((url) => url.pathname === '/login')
  await login('bob', 'bob-password-1')
  await page.goto(`${root}explorations`)
  const savedRow = page.getByRole('row').filter({ hasText: '确认站点甲入口' }).first()
  await savedRow.getByRole('link', { name: '工作台', exact: true }).click()
  await page.waitForURL((url) => url.pathname === `/explorations/tasks/${saved.id}`)
  await page.getByText('已保存、未启动', { exact: true }).waitFor()
  await page.waitForTimeout(300)
  assert.equal(createCalls, 1)
  assert.equal(startCalls.length, 2)
  const bobDetail = await page.evaluate(
    async (id) => (await fetch(`/api/v1/exploration-requests/${id}`)).json(),
    saved.id,
  )
  assert.equal(bobDetail.execution, null)
  assert.equal(bobDetail.status, 'SAVED')
  await page.goto(`${root}explorations/new?request=${saved.id}`)
  await page.waitForURL((url) => url.pathname === `/explorations/tasks/${saved.id}`)
  await page.getByText('确认站点甲入口', { exact: false }).first().waitFor()
  assert.equal(await page.getByText(/加载探索任务失败/).count(), 0)
  await page.waitForTimeout(300)
  assert.equal(createCalls, 1)
  assert.equal(startCalls.length, 2)
  const bobList = await page.evaluate(
    async () => (await fetch('/api/v1/exploration-requests?limit=100')).json(),
  )
  assert.equal(
    bobList.items.filter((item) => item.goal === '确认站点甲入口').length,
    1,
  )
  assert.equal(bobList.items.find((item) => item.id === saved.id).execution, null)
  await page.goto(`${root}systems/${siteA.system_id}`)
  await page.locator('[data-slot="card-title"]', { hasText: '站点甲' }).waitFor()
  await page.goto(`${root}systems/${siteB.system_id}`)
  await page.locator('[data-slot="card-title"]', { hasText: '站点乙' }).waitFor()
})
