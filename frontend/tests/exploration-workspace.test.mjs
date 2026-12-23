import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchChromium } from '../../runner/lib/browser.js'
import { loadHistorySamples } from '../../runner/lib/history-samples.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'

const execFileAsync = promisify(execFile)
const BACKEND_DIR = path.resolve(import.meta.dirname, '../../backend')
const PYTHON = path.join(BACKEND_DIR, '.venv/bin/python')
const USERNAME = 'tester'
const PASSWORD = 'tester-password-1'
const targets = [
  {
    id: 'site',
    name: '测试站点',
    entry_url: 'https://site.example/app/',
    allowed_origins: ['https://site.example'],
    dependency_origins: [],
    login_mode: 'none',
  },
  {
    id: 'other',
    name: '另一站点',
    entry_url: 'https://other.example/',
    allowed_origins: ['https://other.example'],
    dependency_origins: [],
    login_mode: 'none',
  },
]

const SEED_SCRIPT = `import asyncio, os, time
from redis.asyncio import Redis
from test_lens.identity.service import create_user
from test_lens.shared.db import engine

async def main():
    await create_user("${USERNAME}", "${PASSWORD}", "usr_tester")
    client = Redis.from_url(os.environ["REDIS_URL"])
    try:
        await client.set("test-lens:worker:heartbeat", str(int(time.time() * 1000) + 3_600_000))
    finally:
        await client.aclose()
    await engine.dispose()

asyncio.run(main())
`

function requestBody(goal, url = 'https://site.example/app/', targetId = 'site') {
  return {
    url,
    goal,
    authorized_origins: [new URL(url).origin],
    budget: { max_steps: 8, max_model_calls: 8, max_duration_ms: 120_000 },
    ...(targetId ? { target_id: targetId } : {}),
  }
}

test('无站点时明确说明并禁止启动探索', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'exploration_no_sites',
    env: {
      ...process.env,
      BROWSER_TARGETS: '[]',
      HOSTED_BROWSER_ENABLED: 'false',
      EXPLORATION_MODEL_BASE_URL: '',
      EXPLORATION_MODEL_NAME: '',
      EXPLORATION_MODEL_API_KEY: '',
      TEST_LENS_MODEL_COMMAND: '',
      TEST_LENS_WORKER_LOOP: '',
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

  await page.goto(root + 'explorations/new')
  await page.getByText('暂无可用站点', { exact: true }).waitFor()
  await page.getByText('禁止启动探索', { exact: true }).waitFor()
  assert.ok(await page.getByRole('button', { name: '开始探索', exact: true }).isDisabled())
  const body = await page.locator('body').innerText()
  assert.match(body, /写入测试数据/)
  assert.equal(body.includes('保存探索请求'), false)
  assert.equal(body.includes('执行代次'), false)
  assert.equal(body.includes('租约'), false)
})

test('一个入口、一条任务与一个工作台', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'exploration_workspace',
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
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/13',
    },
    prepare: async ({ databaseUrl, redisUrl }) => {
      await execFileAsync(PYTHON, ['-c', SEED_SCRIPT], {
        cwd: BACKEND_DIR,
        env: { ...process.env, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl },
      })
    },
  })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  await api.signIn({ username: USERNAME, password: PASSWORD })
  let keyCounter = 0
  async function createRequest(goal, options = {}) {
    keyCounter += 1
    return api
      .request('POST', '/api/v1/exploration-requests', {
        body: requestBody(goal, options.url, options.targetId),
        headers: { 'Idempotency-Key': `workspace-test-${keyCounter}` },
      })
      .then((res) => res.data)
  }
  const startRequest = (id) =>
    api.request('POST', `/api/v1/exploration-requests/${id}/start`).then((res) => res.data)
  const getRequest = (id) =>
    api.request('GET', `/api/v1/exploration-requests/${id}`).then((res) => res.data)
  const seed = (spec) =>
    loadHistorySamples({ databaseUrl: platform.databaseUrl, ...spec })

  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  await page.goto(root)
  await page.waitForURL((url) => url.pathname === '/login')
  await page.getByLabel('用户名').fill(USERNAME)
  await page.getByLabel('密码').fill(PASSWORD)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/')

  const workbenchGoal = () => page.getByRole('heading', { level: 1, name: '探索任务' })

  await t.test('从站点进入自动填入网址，可在入口范围内修改并进入稳定工作台', async () => {
    await page.goto(root + 'targets')
    const card = page.locator('[data-slot="card"]').filter({ hasText: '测试站点' })
    await card.getByRole('link', { name: '探索该站点', exact: true }).click()
    await page.waitForURL(
      (url) => url.pathname === '/explorations/new' && url.searchParams.get('target') === 'site',
    )
    assert.equal(await page.getByLabel('网址').inputValue(), 'https://site.example/app/')
    const body = await page.locator('body').innerText()
    assert.match(body, /写入测试数据/)
    assert.equal(body.includes('保存探索请求'), false)
    assert.equal(body.includes('执行代次'), false)
    assert.equal(body.includes('租约'), false)
    assert.equal(body.includes('导出'), false)

    await page.getByLabel('目标').fill('从站点进入的目标')
    await page.getByLabel('网址').fill('https://site.example/outside')
    await page.getByRole('button', { name: '开始探索', exact: true }).click()
    await page.getByText(/授权入口范围内/).waitFor()

    await page.getByLabel('网址').fill('https://site.example/app/orders')
    const startRequested = page.waitForRequest(
      (req) =>
        req.method() === 'POST' && req.url().endsWith('/api/v1/exploration-requests'),
    )
    await page.getByRole('button', { name: '开始探索', exact: true }).click()
    const created = await (await startRequested).response()
    const saved = await created.json()
    await page.waitForURL((url) => url.pathname === `/explorations/tasks/${saved.id}`)
    await workbenchGoal().waitFor()
    const detail = await getRequest(saved.id)
    assert.equal(detail.url, 'https://site.example/app/orders')
    assert.equal(detail.goal, '从站点进入的目标')
    assert.equal(detail.target_id, 'site')
    assert.equal(detail.status, 'QUEUED')
    assert.equal(detail.execution.state, 'QUEUED')
    await page.getByText('排队', { exact: true }).first().waitFor()
    await page.getByText('从站点进入的目标').first().waitFor()
    await page.getByText('https://site.example/app/orders', { exact: true }).first().waitFor()
    await page.getByText('实时画面', { exact: false }).first().waitFor()
    await page.getByRole('button', { name: '取消探索', exact: true }).waitFor()
    const workbenchBody = await page.locator('body').innerText()
    for (const field of ['执行代次', '租约', '派发', '查看请求内容', '保存探索请求']) {
      assert.equal(workbenchBody.includes(field), false, field)
    }

    // 刷新工作台只读取状态，不重复派发。
    await page.reload()
    await workbenchGoal().waitFor()
    await page.waitForTimeout(300)
    const reloaded = await getRequest(saved.id)
    assert.deepEqual(reloaded.execution, detail.execution)
  })

  await t.test('创建响应丢失时复用幂等键并只保留一条任务', async () => {
    await page.goto(root + 'explorations/new?target=site')
    await page.getByLabel('网址').fill('https://site.example/app/lost-response')
    await page.getByLabel('目标').fill('响应丢失重试')
    const keys = []
    const onRequest = (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/v1/exploration-requests')) {
        keys.push(req.headers()['idempotency-key'])
      }
    }
    page.on('request', onRequest)
    let dropped = false
    const handler = async (route) => {
      const req = route.request()
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/exploration-requests')) {
        if (!dropped) {
          dropped = true
          await route.fetch()
          await route.abort('failed')
          return
        }
      }
      await route.continue()
    }
    await page.route('**/api/v1/exploration-requests**', handler)
    try {
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      await page.getByText(/创建探索任务失败/).waitFor()
      assert.equal(await page.getByLabel('目标').inputValue(), '响应丢失重试')
      assert.equal(await page.getByLabel('网址').inputValue(), 'https://site.example/app/lost-response')
      await page.getByRole('button', { name: '重试', exact: true }).click()
      await page.waitForURL((url) => url.pathname.startsWith('/explorations/tasks/req_'))
      await workbenchGoal().waitFor()
    } finally {
      await page.unroute('**/api/v1/exploration-requests**', handler)
      page.off('request', onRequest)
    }
    assert.equal(keys.length, 2)
    assert.equal(keys[0], keys[1])
    const requestId = new URL(page.url()).pathname.split('/').pop()
    const tasks = await api
      .request('GET', '/api/v1/exploration-requests?limit=100')
      .then((res) => res.data)
    assert.equal(tasks.items.filter((item) => item.goal === '响应丢失重试').length, 1)
    await page.getByText('响应丢失重试', { exact: false }).first().waitFor()
    assert.equal((await getRequest(requestId)).execution.state, 'QUEUED')
  })

  await t.test('启动失败后只重试原编号的启动，双击不重复调度', async () => {
    await page.goto(root + 'explorations/new?target=site')
    await page.getByLabel('网址').fill('https://site.example/app/start-retry')
    await page.getByLabel('目标').fill('启动失败重试')
    const createCalls = []
    const startCalls = []
    const onRequest = (req) => {
      const pathname = new URL(req.url()).pathname
      if (req.method() !== 'POST') return
      if (pathname.endsWith('/api/v1/exploration-requests')) createCalls.push(req.url())
      if (pathname.endsWith('/start')) startCalls.push(req.url())
    }
    page.on('request', onRequest)
    let failed = false
    const handler = async (route) => {
      const req = route.request()
      const pathname = new URL(req.url()).pathname
      if (req.method() === 'POST' && pathname.endsWith('/start') && !failed) {
        failed = true
        await route.abort('failed')
        return
      }
      await route.continue()
    }
    await page.route('**/api/v1/exploration-requests/*/start', handler)
    try {
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      await page.getByText(/启动探索失败/).waitFor()
      assert.equal(await page.getByLabel('目标').inputValue(), '启动失败重试')
      await page.getByRole('button', { name: '重试', exact: true }).click()
      await page.waitForURL((url) => url.pathname.startsWith('/explorations/tasks/req_'))
      await workbenchGoal().waitFor()
    } finally {
      await page.unroute('**/api/v1/exploration-requests/*/start', handler)
      page.off('request', onRequest)
    }
    assert.equal(createCalls.length, 1)
    assert.equal(startCalls.length, 2)
    assert.equal(startCalls[0], startCalls[1])
    const tasks = await api
      .request('GET', '/api/v1/exploration-requests?limit=100')
      .then((res) => res.data)
    assert.equal(tasks.items.filter((item) => item.goal === '启动失败重试').length, 1)

    // 创建响应延迟时双击只产生一次创建与一次启动。
    await page.goto(root + 'explorations/new?target=site')
    await page.getByLabel('网址').fill('https://site.example/app/double-click')
    await page.getByLabel('目标').fill('双击只创建一次')
    const doubleCreates = []
    const doubleStarts = []
    const onDoubleRequest = (req) => {
      const pathname = new URL(req.url()).pathname
      if (req.method() !== 'POST') return
      if (pathname.endsWith('/api/v1/exploration-requests')) doubleCreates.push(req.url())
      if (pathname.endsWith('/start')) doubleStarts.push(req.url())
    }
    page.on('request', onDoubleRequest)
    const slowHandler = async (route) => {
      const req = route.request()
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/exploration-requests')) {
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
      await route.continue()
    }
    await page.route('**/api/v1/exploration-requests**', slowHandler)
    try {
      await page.locator('form').evaluate((form) => {
        form.requestSubmit()
        form.requestSubmit()
      })
      await page.waitForURL((url) => url.pathname.startsWith('/explorations/tasks/req_'))
      await workbenchGoal().waitFor()
    } finally {
      await page.unroute('**/api/v1/exploration-requests**', slowHandler)
      page.off('request', onDoubleRequest)
    }
    assert.equal(doubleCreates.length, 1)
    assert.equal(doubleStarts.length, 1)
    // 已保存在原编号上的任务重试启动只会启动原编号，不会再次创建。
    const currentId = new URL(page.url()).pathname.split('/').pop()
    await page.goto(root + 'explorations/tasks/' + currentId)
    await workbenchGoal().waitFor()
    assert.equal((await getRequest(currentId)).execution.state, 'QUEUED')
  })

  await t.test('延迟响应不串到另一目标', async () => {
    await page.goto(root + 'explorations/new?target=site')
    await page.getByLabel('网址').fill('https://site.example/app/slow')
    await page.getByLabel('目标').fill('慢响应旧目标')
    const release = Promise.withResolvers()
    let held = false
    const handler = async (route) => {
      const req = route.request()
      if (
        !held &&
        req.method() === 'POST' &&
        new URL(req.url()).pathname.endsWith('/exploration-requests')
      ) {
        held = true
        await release.promise
      }
      await route.continue()
    }
    const startIds = []
    const onRequest = (req) => {
      const pathname = new URL(req.url()).pathname
      if (req.method() === 'POST' && pathname.endsWith('/start')) {
        startIds.push(pathname.split('/').slice(-2, -1)[0])
      }
    }
    page.on('request', onRequest)
    await page.route('**/api/v1/exploration-requests**', handler)
    try {
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      await page.getByLabel('目标').fill('慢响应新目标')
      release.resolve()
      await page.waitForTimeout(400)
      assert.equal(new URL(page.url()).pathname, '/explorations/new')
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      await page.waitForURL((url) => url.pathname.startsWith('/explorations/tasks/req_'))
      await workbenchGoal().waitFor()
    } finally {
      await page.unroute('**/api/v1/exploration-requests**', handler)
      page.off('request', onRequest)
    }
    const newId = new URL(page.url()).pathname.split('/').pop()
    await page.getByText('慢响应新目标', { exact: false }).first().waitFor()
    assert.ok(startIds.length >= 1)
    assert.ok(startIds.every((id) => id === newId))
  })

  await t.test('历史未启动项不自动执行，可手动启动、取消与重试', async () => {
    const saved = await createRequest('历史未启动任务', {
      url: 'https://site.example/app/saved',
    })
    const startCalls = []
    const onRequest = (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/start')) {
        startCalls.push(req.url())
      }
    }
    page.on('request', onRequest)
    try {
      await page.goto(root + 'explorations/tasks/' + saved.id)
      await workbenchGoal().waitFor()
      await page.getByText('未开始', { exact: true }).first().waitFor()
      await page.waitForTimeout(300)
      assert.equal(startCalls.length, 0)
      await page.reload()
      await page.getByText('未开始', { exact: true }).first().waitFor()
      await page.waitForTimeout(300)
      assert.equal(startCalls.length, 0)

      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      await page.getByText('排队', { exact: true }).first().waitFor()
      assert.equal((await getRequest(saved.id)).execution.state, 'QUEUED')
      await page.getByRole('button', { name: '取消探索', exact: true }).click()
      await page.getByText('已取消', { exact: true }).first().waitFor()
      const cancelled = await getRequest(saved.id)
      assert.equal(cancelled.execution.state, 'CANCELLED')
      assert.equal(cancelled.execution.stop_reason, 'CANCELLED')
      const redo = page.getByRole('link', { name: '重做', exact: true })
      assert.equal(
        await redo.getAttribute('href'),
        `/explorations/new?retry=${saved.id}`,
      )
    } finally {
      page.off('request', onRequest)
    }

    // 原任务启动失败可重试，目标保留。
    const failing = await createRequest('启动失败原任务', {
      url: 'https://site.example/app/failing',
    })
    let failOnce = true
    const failingHandler = async (route) => {
      const req = route.request()
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/start') && failOnce) {
        failOnce = false
        await route.abort('failed')
        return
      }
      await route.continue()
    }
    await page.route('**/api/v1/exploration-requests/*/start', failingHandler)
    try {
      await page.goto(root + 'explorations/tasks/' + failing.id)
      await workbenchGoal().waitFor()
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      await page.getByText(/启动探索失败/).waitFor()
      await page.getByText('启动失败原任务', { exact: false }).first().waitFor()
      assert.equal((await getRequest(failing.id)).execution, null)
      await page.getByRole('button', { name: '重试', exact: true }).click()
      await page.getByText('排队', { exact: true }).first().waitFor()
      assert.equal((await getRequest(failing.id)).execution.state, 'QUEUED')
    } finally {
      await page.unroute('**/api/v1/exploration-requests/*/start', failingHandler)
    }

    // 重做从原任务复制目标并创建关联的新编号。
    await page.goto(root + 'explorations/new?retry=' + saved.id)
    await page.getByLabel('目标').waitFor()
    await page.waitForFunction(() => {
      const input = document.getElementById('exploration-goal')
      return input && input.value === '历史未启动任务'
    })
    assert.equal(await page.getByLabel('网址').inputValue(), 'https://site.example/app/saved')
    assert.equal(await page.getByLabel('授权站点').inputValue(), 'site')
    await page.getByRole('button', { name: '开始探索', exact: true }).click()
    await page.waitForURL((url) => url.pathname.startsWith('/explorations/tasks/req_'))
    await workbenchGoal().waitFor()
    const redoId = new URL(page.url()).pathname.split('/').pop()
    assert.notEqual(redoId, saved.id)
    const redone = await getRequest(redoId)
    assert.equal(redone.retry_of_request_id, saved.id)
    assert.equal(redone.goal, '历史未启动任务')
  })

  await t.test('终态显示停止原因与报告入口，旧链接直达工作台', async () => {
    const request = await createRequest('未到达目标的报告', {
      url: 'https://site.example/app/report',
    })
    const seeded = await seed({
      request_id: request.id,
      url: request.url,
      goal: request.goal,
      stop_reason: 'GOAL_NOT_REACHED',
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/app/report',
          observed_at_ms: Date.now(),
          facts: { action: 'open', path: '/app/report' },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
      missing_evidence: [],
    })
    await page.goto(root + 'explorations/new?request=' + request.id)
    await page.waitForURL((url) => url.pathname === `/explorations/tasks/${request.id}`)
    await workbenchGoal().waitFor()
    await page.getByText('已结束', { exact: true }).first().waitFor()
    await page.getByText('未到达目标', { exact: true }).first().waitFor()
    await page.getByText(/收到结果不代表目标达成/).waitFor()
    const reportLink = page.getByRole('link', { name: '打开探索记录并复核', exact: true })
    assert.equal(await reportLink.getAttribute('href'), `/explorations/${seeded.exploration_id}`)
    await reportLink.click()
    await page.waitForURL((url) => url.pathname === `/explorations/${seeded.exploration_id}`)
    await page.getByText('人工复核', { exact: true }).waitFor()
    const backToWorkbench = page.getByRole('link', {
      name: new RegExp(`请求 ${request.id.slice(0, 12)}`),
    })
    assert.ok((await backToWorkbench.getAttribute('href'))?.startsWith('/explorations/tasks/'))
    await page.goto(root + 'explorations/tasks/' + request.id)
    await workbenchGoal().waitFor()
    const redo = page.getByRole('link', { name: '重做', exact: true })
    assert.equal(await redo.getAttribute('href'), `/explorations/new?retry=${request.id}`)
  })

  await t.test('首页与任务列表同一摘要，历史记录由服务端筛选', async () => {
    const queuedTask = await createRequest('首页与列表摘要', {
      url: 'https://site.example/app/summary',
    })
    await startRequest(queuedTask.id)
    const unlinked = await seed({
      url: 'https://legacy.example/old',
      goal: '旧记录未关联',
      stop_reason: 'GOAL_REACHED',
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/old',
          observed_at_ms: Date.now(),
          facts: { action: 'open', path: '/old' },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
      missing_evidence: [],
    })
    const linkedSteps = [
      {
        source: 'ui',
        step: 1,
        object: '/linked',
        observed_at_ms: Date.now(),
        facts: { action: 'open', path: '/linked' },
        attachment_ref: null,
        missing_reason: null,
      },
    ]
    const linkedRequest = await createRequest('已关联不应重复出现', {
      url: 'https://site.example/app/linked',
    })
    const linked = await seed({
      request_id: linkedRequest.id,
      url: linkedRequest.url,
      goal: linkedRequest.goal,
      stop_reason: 'GOAL_REACHED',
      steps: linkedSteps,
      missing_evidence: [],
    })

    await page.goto(root)
    await page.getByText('最近探索任务', { exact: true }).waitFor()
    await page.getByText('首页与列表摘要').first().waitFor()
    await page.getByText('已关联不应重复出现').first().waitFor()
    const homeBody = await page.locator('body').innerText()
    assert.match(homeBody, /首页与列表摘要/)
    assert.match(homeBody, /已关联不应重复出现/)
    assert.equal(homeBody.includes(linked.exploration_id), false)
    await page.getByRole('link', { name: '查看全部任务', exact: true }).click()
    await page.waitForURL((url) => url.pathname === '/explorations')
    const taskRow = page.getByRole('row').filter({ hasText: '首页与列表摘要' }).first()
    await taskRow.getByText('排队', { exact: true }).waitFor()
    const listBody = await page.locator('body').innerText()
    assert.equal(listBody.includes(linked.exploration_id), false)

    // 已关联结果只出现在任务行内一次。
    const linkedRow = page.getByRole('row').filter({ hasText: '已关联不应重复出现' }).first()
    await linkedRow.getByText('目标到达', { exact: true }).waitFor()

    // 历史记录筛选请求服务端先过滤，仅显示未关联旧结果。
    const historyRequests = []
    const onRequest = (req) => {
      if (req.url().includes('/api/v1/explorations')) historyRequests.push(req.url())
    }
    page.on('request', onRequest)
    try {
      await page.getByText('历史记录', { exact: true }).click()
      await page.waitForURL((url) => url.searchParams.get('view') === 'history')
      await page.getByText('旧记录未关联', { exact: true }).waitFor()
    } finally {
      page.off('request', onRequest)
    }
    assert.ok(historyRequests.some((url) => url.includes('unlinked=true')))
    assert.equal(
      await page.getByRole('row').filter({ hasText: '已关联不应重复出现' }).count(),
      0,
    )
    assert.equal(
      await page.getByRole('row').filter({ hasText: '未关联请求' }).count(),
      1,
    )
    const historyRow = page.getByRole('row').filter({ hasText: '旧记录未关联' }).first()
    const historyLink = await historyRow.getByRole('link').first().getAttribute('href')
    assert.equal(historyLink, `/explorations/${unlinked.exploration_id}`)
  })
})
