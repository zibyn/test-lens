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

const SEED_EXPLORATION_ARTIFACT_SCRIPT = `import asyncio, base64, hashlib, json, os
from test_lens.exploration.models import ExplorationArtifactModel
from test_lens.identity.models import UserModel  # noqa: F401
from test_lens.shared import storage
from test_lens.shared.db import async_session_factory, engine

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)
payload = json.loads(os.environ["SEED_PAYLOAD"])

async def main():
    async with async_session_factory() as session:
        async with session.begin():
            for item in payload["artifacts"]:
                object_key = f"exploration-artifacts/{payload['request_id']}/1/{item['id']}"
                await storage.put_bytes(object_key, PNG, "image/png")
                session.add(
                    ExplorationArtifactModel(
                        id=item["id"],
                        request_id=payload["request_id"],
                        owner_user_id=None,
                        epoch=1,
                        step_id=item["step_id"],
                        media_type="image/png",
                        object_key=object_key,
                        sha256=hashlib.sha256(PNG).hexdigest(),
                        bytes=len(PNG),
                        created_ms=item["created_ms"],
                    )
                )
    await engine.dispose()

asyncio.run(main())
`

async function seedExplorationArtifacts(databaseUrl, payload) {
  await execFileAsync(PYTHON, ['-c', SEED_EXPLORATION_ARTIFACT_SCRIPT], {
    cwd: BACKEND_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl, SEED_PAYLOAD: JSON.stringify(payload) },
  })
}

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
  await page.getByText('暂无可用访问入口', { exact: true }).waitFor()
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

  await t.test('从访问入口进入自动填入网址，入口先选择访问入口再填写目标并进入稳定工作台', async () => {
    const homeBody = await page.locator('body').innerText()
    assert.match(homeBody, /选择被测对象的访问入口、填写目标/)
    assert.equal(homeBody.includes('填写网址和目标'), false)
    const publicTargets = await page.evaluate(async () => {
      const response = await fetch('/api/v1/browser-targets')
      return (await response.json()).items
    })
    const siteTarget = publicTargets.find((item) => item.id === 'site')
    await page.goto(`${root}systems/${siteTarget.system_id}`)
    const card = page.locator('[data-slot="card"]').filter({ hasText: '测试站点' }).last()
    await card.getByRole('link', { name: '探索此入口', exact: true }).click()
    await page.waitForURL(
      (url) => url.pathname === '/explorations/new' && url.searchParams.get('target') === 'site',
    )
    assert.equal(await page.getByLabel('网址').inputValue(), 'https://site.example/app/')
    const body = await page.locator('body').innerText()
    assert.match(body, /先选择被测对象的访问入口、填写目标/)
    assert.match(body, /写入测试数据/)
    assert.equal(body.includes('保存探索请求'), false)
    assert.equal(body.includes('执行代次'), false)
    assert.equal(body.includes('租约'), false)
    assert.equal(body.includes('导出'), false)

    await page.getByLabel('目标').fill('从站点进入的目标')
    await page.getByLabel('网址').fill('https://site.example/outside')
    await page.getByRole('button', { name: '开始探索', exact: true }).click()
    await page.getByText(/授权范围内/).waitFor()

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
    await page.getByText('排队', { exact: true }).first().waitFor()
    const detail = await getRequest(saved.id)
    assert.equal(detail.url, 'https://site.example/app/orders')
    assert.equal(detail.goal, '从站点进入的目标')
    assert.equal(detail.target_id, 'site')
    assert.equal(detail.status, 'QUEUED')
    assert.equal(detail.execution.state, 'QUEUED')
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
    const payloads = []
    const onRequest = (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/v1/exploration-requests')) {
        keys.push(req.headers()['idempotency-key'])
        payloads.push(req.postData())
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
      await page.getByText('排队', { exact: true }).first().waitFor()
    } finally {
      await page.unroute('**/api/v1/exploration-requests**', handler)
      page.off('request', onRequest)
    }
    assert.equal(keys.length, 2)
    assert.equal(keys[0], keys[1])
    assert.equal(payloads.length, 2)
    assert.equal(payloads[0], payloads[1])
    const requestId = new URL(page.url()).pathname.split('/').pop()
    const tasks = await api
      .request('GET', '/api/v1/exploration-requests?limit=100')
      .then((res) => res.data)
    assert.equal(tasks.items.filter((item) => item.goal === '响应丢失重试').length, 1)
    await page.getByText('响应丢失重试', { exact: false }).first().waitFor()
    assert.equal((await getRequest(requestId)).execution.state, 'QUEUED')
    assert.equal(new URL(page.url()).pathname, `/explorations/tasks/${requestId}`)
    assert.equal(new URL(page.url()).search, '')
  })

  await t.test('从已取消父任务重做启动失败后只在本轮编号恢复，双击不重复调度', async () => {
    const goal = '重做启动恢复'
    const url = 'https://site.example/app/recover'
    const parent = await createRequest(goal, { url })
    await startRequest(parent.id)
    const cancelled = await api
      .request('POST', `/api/v1/exploration-requests/${parent.id}/cancel`)
      .then((res) => res.data)
    assert.equal(cancelled.execution.state, 'CANCELLED')
    const decoy = await createRequest(goal, { url })
    assert.notEqual(decoy.id, parent.id)

    const createCalls = []
    const startCalls = []
    const onRequest = (req) => {
      const pathname = new URL(req.url()).pathname
      if (req.method() !== 'POST') return
      if (pathname.endsWith('/api/v1/exploration-requests')) createCalls.push(req.url())
      if (pathname.endsWith('/start')) startCalls.push(pathname)
    }
    page.on('request', onRequest)
    let offline = true
    const offlineBody = JSON.stringify({
      code: 'WORKER_OFFLINE',
      message: 'Worker 不在线',
      field: null,
      retryable: true,
    })
    const handler = async (route) => {
      const req = route.request()
      if (
        offline &&
        req.method() === 'POST' &&
        new URL(req.url()).pathname.endsWith('/start')
      ) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: offlineBody,
        })
        return
      }
      await route.continue()
    }
    await page.route('**/api/v1/exploration-requests/*/start', handler)
    try {
      const childCreated = page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' &&
          new URL(res.url()).pathname === '/api/v1/exploration-requests' &&
          res.status() === 201,
      )
      await page.goto(root + 'explorations/new?retry=' + parent.id)
      await page.waitForFunction(() => {
        const input = document.getElementById('exploration-goal')
        return input && input.value === '重做启动恢复'
      })
      assert.equal(await page.getByLabel('网址').inputValue(), url)
      assert.equal(await page.getByLabel('访问入口').inputValue(), 'site')
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      const child = await (await childCreated).json()
      assert.equal(child.retry_of_request_id, parent.id)
      assert.notEqual(child.id, decoy.id)
      await page.waitForURL((url) => url.pathname === `/explorations/tasks/${child.id}`)
      await workbenchGoal().waitFor()
      await page.getByText('已保存、未启动', { exact: true }).waitFor()
      await page.getByText(/启动探索失败：Worker 不在线/).waitFor()
      await page.getByText(goal, { exact: false }).first().waitFor()
      await page.getByText(url, { exact: true }).first().waitFor()
      await page.getByText(child.id, { exact: true }).waitFor()
      const parentLink = page.getByRole('link', { name: new RegExp(parent.id.slice(0, 12)) })
      assert.equal(
        await parentLink.getAttribute('href'),
        `/explorations/tasks/${parent.id}`,
      )
      assert.equal(createCalls.length, 1)
      assert.equal(startCalls.length, 1)
      assert.equal(startCalls[0], `/api/v1/exploration-requests/${child.id}/start`)
      const assertRound = async (expectedExecution) => {
        const list = await api
          .request('GET', '/api/v1/exploration-requests?limit=100')
          .then((res) => res.data)
        const children = list.items.filter((item) => item.retry_of_request_id === parent.id)
        assert.equal(children.length, 1)
        assert.equal(children[0].id, child.id)
        const detail = await getRequest(child.id)
        assert.equal(detail.goal, goal)
        assert.equal(detail.url, url)
        assert.equal(detail.retry_of_request_id, parent.id)
        assert.equal((await getRequest(decoy.id)).execution, null)
        if (expectedExecution === 0) {
          assert.equal(detail.execution, null)
        } else {
          assert.equal(detail.execution.state, 'QUEUED')
        }
      }
      await assertRound(0)

      // Worker 离线时在原页重试仍只重试本轮编号，刷新后不保留错误、不自动启动。
      const retryResponse = page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' &&
          new URL(res.url()).pathname.endsWith('/start'),
      )
      await page.getByRole('button', { name: '重试', exact: true }).click()
      assert.equal((await retryResponse).status(), 503)
      await page.waitForTimeout(300)
      assert.equal(startCalls.length, 2)
      assert.equal(startCalls[1], `/api/v1/exploration-requests/${child.id}/start`)
      await assertRound(0)

      await page.reload()
      await workbenchGoal().waitFor()
      await page.getByText('已保存、未启动', { exact: true }).waitFor()
      assert.equal(await page.getByText(/启动探索失败/).count(), 0)
      await page.waitForTimeout(300)
      assert.equal(startCalls.length, 2)
      assert.equal(createCalls.length, 1)
      await assertRound(0)

      // 重新登录并从列表进入本轮，仍只有 1 个子请求、0 条执行。
      await page.getByRole('button', { name: '退出登录', exact: true }).click()
      await page.waitForURL((url) => url.pathname === '/login')
      await page.getByLabel('用户名').fill(USERNAME)
      await page.getByLabel('密码').fill(PASSWORD)
      await page.getByRole('button', { name: '登录', exact: true }).click()
      await page.waitForURL((url) => url.pathname === '/')
      await page.goto(root + 'explorations')
      const childRow = page
        .getByRole('row')
        .filter({ hasText: child.id.slice(0, 12) })
        .first()
      await childRow.getByRole('link', { name: '工作台', exact: true }).click()
      await page.waitForURL((url) => url.pathname === `/explorations/tasks/${child.id}`)
      await workbenchGoal().waitFor()
      await page.getByText('已保存、未启动', { exact: true }).waitFor()
      await page.waitForTimeout(300)
      assert.equal(startCalls.length, 2)
      assert.equal(createCalls.length, 1)
      await assertRound(0)

      // 恢复 Worker 后双击重试，仍只有 1 个请求、1 条执行。
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      await page.getByText(/启动探索失败：Worker 不在线/).waitFor()
      await page.waitForFunction(() => {
        const button = [...document.querySelectorAll('button')].find((item) =>
          item.textContent?.includes('重试'),
        )
        return button && !button.disabled
      })
      await assertRound(0)
      offline = false
      const beforeRecovery = startCalls.length
      await page.getByRole('button', { name: '重试', exact: true }).evaluate((button) => {
        button.click()
        button.click()
      })
      await page.getByText('排队', { exact: true }).first().waitFor()
      await page.waitForTimeout(300)
      assert.equal(startCalls.length, beforeRecovery + 1)
      assert.equal(startCalls.at(-1), `/api/v1/exploration-requests/${child.id}/start`)
      assert.equal(createCalls.length, 1)
      await assertRound(1)
    } finally {
      await page.unroute('**/api/v1/exploration-requests/*/start', handler)
      page.off('request', onRequest)
    }
  })

  await t.test('创建延迟时双击只创建并启动一次', async () => {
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
      await page.getByText('排队', { exact: true }).first().waitFor()
    } finally {
      await page.unroute('**/api/v1/exploration-requests**', slowHandler)
      page.off('request', onDoubleRequest)
    }
    assert.equal(doubleCreates.length, 1)
    assert.equal(doubleStarts.length, 1)
    const currentId = new URL(page.url()).pathname.split('/').pop()
    assert.equal(
      new URL(doubleStarts[0]).pathname,
      `/api/v1/exploration-requests/${currentId}/start`,
    )
    await page.goto(root + 'explorations/tasks/' + currentId)
    await workbenchGoal().waitFor()
    assert.equal((await getRequest(currentId)).execution.state, 'QUEUED')
  })

  await t.test('启动已受理后响应丢失先查询编号，查询失败提供重新查询且不重建', async () => {
    // 服务端已受理但响应丢失时，按本轮编号查询后展示现状，不显示启动失败。
    const accepted = await createRequest('已受理丢失响应', {
      url: 'https://site.example/app/accepted-lost',
    })
    let acceptedStarts = 0
    const acceptedHandler = async (route) => {
      const req = route.request()
      if (
        req.method() === 'POST' &&
        new URL(req.url()).pathname.endsWith('/start') &&
        acceptedStarts === 0
      ) {
        acceptedStarts += 1
        await route.fetch()
        await route.abort('failed')
        return
      }
      await route.continue()
    }
    await page.route('**/api/v1/exploration-requests/*/start', acceptedHandler)
    try {
      await page.goto(root + 'explorations/tasks/' + accepted.id)
      await workbenchGoal().waitFor()
      await page.getByText('已保存、未启动', { exact: true }).waitFor()
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      await page.getByText('排队', { exact: true }).first().waitFor()
      await page.waitForTimeout(300)
    } finally {
      await page.unroute('**/api/v1/exploration-requests/*/start', acceptedHandler)
    }
    assert.equal(acceptedStarts, 1)
    assert.equal((await getRequest(accepted.id)).execution.state, 'QUEUED')
    assert.equal(await page.getByText(/启动探索失败/).count(), 0)
    assert.equal(await page.getByText(/启动结果未确认/).count(), 0)

    // 启动失败且查询也失败时只提供重新查询，不重新创建；查询确认未启动后才可重试。
    const pending = await createRequest('查询失败重新查询', {
      url: 'https://site.example/app/requery',
    })
    let startAttempts = 0
    let startFailed = false
    let allowQueries = false
    const createCalls = []
    const onRequest = (req) => {
      if (
        req.method() === 'POST' &&
        new URL(req.url()).pathname === '/api/v1/exploration-requests'
      ) {
        createCalls.push(req.url())
      }
    }
    page.on('request', onRequest)
    const requeryHandler = async (route) => {
      const req = route.request()
      const pathname = new URL(req.url()).pathname
      if (req.method() === 'POST' && pathname.endsWith('/start') && !startFailed) {
        startFailed = true
        startAttempts += 1
        await route.abort('failed')
        return
      }
      if (
        req.method() === 'GET' &&
        pathname === `/api/v1/exploration-requests/${pending.id}` &&
        startFailed &&
        !allowQueries
      ) {
        await route.abort('failed')
        return
      }
      if (req.method() === 'POST' && pathname.endsWith('/start')) startAttempts += 1
      await route.continue()
    }
    await page.route('**/api/v1/exploration-requests**', requeryHandler)
    try {
      await page.goto(root + 'explorations/tasks/' + pending.id)
      await workbenchGoal().waitFor()
      await page.getByText('已保存、未启动', { exact: true }).waitFor()
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      await page.getByRole('button', { name: '重新查询', exact: true }).waitFor()
      assert.ok(
        await page.getByRole('button', { name: '开始探索', exact: true }).isDisabled(),
      )
      assert.equal(createCalls.length, 0)
      assert.equal(startAttempts, 1)
      assert.equal((await getRequest(pending.id)).execution, null)
      allowQueries = true
      await page.getByRole('button', { name: '重新查询', exact: true }).click()
      await page.getByRole('button', { name: '重试', exact: true }).waitFor()
      assert.equal(createCalls.length, 0)
      assert.equal(startAttempts, 1)
      assert.equal((await getRequest(pending.id)).execution, null)
      await page.getByRole('button', { name: '重试', exact: true }).click()
      await page.getByText('排队', { exact: true }).first().waitFor()
      await page.waitForTimeout(300)
      assert.equal(createCalls.length, 0)
      assert.equal(startAttempts, 2)
      assert.equal((await getRequest(pending.id)).execution.state, 'QUEUED')
    } finally {
      await page.unroute('**/api/v1/exploration-requests**', requeryHandler)
      page.off('request', onRequest)
    }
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
      assert.equal(await page.getByLabel('目标').inputValue(), '慢响应新目标')
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      await page.waitForURL((url) => url.pathname.startsWith('/explorations/tasks/req_'))
      await workbenchGoal().waitFor()
      await page.getByText('排队', { exact: true }).first().waitFor()
    } finally {
      await page.unroute('**/api/v1/exploration-requests**', handler)
      page.off('request', onRequest)
    }
    const newId = new URL(page.url()).pathname.split('/').pop()
    await page.getByText('慢响应新目标', { exact: false }).first().waitFor()
    assert.ok(startIds.length >= 1)
    assert.ok(startIds.every((id) => id === newId))
    const tasks = await api
      .request('GET', '/api/v1/exploration-requests?limit=100')
      .then((res) => res.data)
    const oldTasks = tasks.items.filter((item) => item.goal === '慢响应旧目标')
    assert.equal(oldTasks.length, 1)
    assert.equal((await getRequest(oldTasks[0].id)).execution, null)
    assert.equal(startIds.includes(oldTasks[0].id), false)
    assert.equal((await getRequest(newId)).goal, '慢响应新目标')
    assert.equal(new URL(page.url()).search, '')
    assert.equal(new URL(page.url()).pathname, `/explorations/tasks/${newId}`)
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
      await page.getByText('已保存、未启动', { exact: true }).waitFor()
      await page.waitForTimeout(300)
      assert.equal(startCalls.length, 0)
      await page.reload()
      await page.getByText('未开始', { exact: true }).first().waitFor()
      await page.getByText('已保存、未启动', { exact: true }).waitFor()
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
    assert.equal(await page.getByLabel('访问入口').inputValue(), 'site')
    await page.getByRole('button', { name: '开始探索', exact: true }).click()
    await page.waitForURL((url) => url.pathname.startsWith('/explorations/tasks/req_'))
    await workbenchGoal().waitFor()
    await page.getByText('排队', { exact: true }).first().waitFor()
    const redoId = new URL(page.url()).pathname.split('/').pop()
    assert.notEqual(redoId, saved.id)
    const redone = await getRequest(redoId)
    assert.equal(redone.retry_of_request_id, saved.id)
    assert.equal(redone.goal, '历史未启动任务')
    const parentLink = page.getByRole('link', { name: new RegExp(saved.id.slice(0, 12)) })
    assert.equal(await parentLink.getAttribute('href'), `/explorations/tasks/${saved.id}`)
    await page.getByText(redoId, { exact: true }).waitFor()
    await page.getByText('历史未启动任务', { exact: false }).first().waitFor()
    await page.getByText(redone.url, { exact: true }).first().waitFor()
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
    await page.getByRole('link', { name: '查看全部探索任务', exact: true }).click()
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
      await page.getByText('探索记录', { exact: true }).click()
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

  await t.test('复核决定在复核页、工作台、首页和列表一致，确认不改写报告', async () => {
    const now = Date.now()
    const goal = '核对健康检查状态'
    const url = 'https://site.example/app/health-review'
    const request = await createRequest(goal, { url })
    const seeded = await seed({
      request_id: request.id,
      url: request.url,
      goal: request.goal,
      stop_reason: 'GOAL_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/app/health',
          observed_at_ms: now,
          facts: { action: 'open', path: '/app/health' },
          attachment_ref: 'art_review_state_001',
          missing_reason: null,
        },
        {
          source: 'ui',
          step: 2,
          object: '/app/health',
          observed_at_ms: now + 1,
          facts: { action: 'read', target: 'Redis', text: '正常' },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'agent',
          step: 3,
          object: '/app/health',
          observed_at_ms: now + 2,
          facts: { action: 'finding', text: 'Redis 状态正常', step_refs: [1, 2] },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'agent',
          step: 4,
          object: '/app/health',
          observed_at_ms: now + 3,
          facts: {
            action: 'finish',
            goal_reached: true,
            conclusion: '健康检查正常',
            goal_basis: '截图与读取值一致',
          },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
    })
    await seedExplorationArtifacts(platform.databaseUrl, {
      request_id: request.id,
      artifacts: [{ id: 'art_review_state_001', step_id: 'step-1', created_ms: now }],
    })
    const expId = seeded.exploration_id
    const reportReviewStatus = async (expected) => {
      const locator = page.locator(`dd[data-review-status="${expected}"]`)
      await locator.waitFor()
      return {
        code: expected,
        text: (await locator.innerText()).replace(/\s+/g, ' ').trim(),
      }
    }
    const rowReviewBadge = async (row, expected) => {
      const badge = row.locator(`span[data-review-status="${expected}"]`)
      await badge.waitFor()
      return {
        code: expected,
        text: (await badge.innerText()).trim(),
      }
    }
    const currentReviewBadge = async (expected) => {
      const badge = page.locator(`span[data-review-status="${expected}"]`).filter({
        hasText: '当前：',
      })
      await badge.waitFor()
      return {
        code: expected,
        text: (await badge.innerText()).trim(),
      }
    }
    const creates = []
    const starts = []
    const onWrite = (req) => {
      if (req.method() !== 'POST') return
      const pathname = new URL(req.url()).pathname
      if (pathname === '/api/v1/exploration-requests') creates.push(req.url())
      if (pathname.endsWith('/start')) starts.push(pathname)
    }
    page.on('request', onWrite)
    try {
      await page.goto(root + 'explorations/tasks/' + request.id)
      await workbenchGoal().waitFor()
      let status = await reportReviewStatus('PENDING')
      assert.match(status.text, /待复核/)
      await page.getByText('证据可追溯', { exact: true }).waitFor()
      assert.equal(await page.getByText('待人工复核', { exact: false }).count(), 0)

      await page.getByRole('link', { name: '概览', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/')
      const homeRow = page.getByRole('row').filter({ hasText: goal }).first()
      await homeRow.waitFor()
      let badge = await rowReviewBadge(homeRow, 'PENDING')
      assert.equal(badge.text, '待复核')

      await page.getByRole('link', { name: '探索', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/explorations')
      const listRow = page.getByRole('row').filter({ hasText: goal }).first()
      await listRow.waitFor()
      badge = await rowReviewBadge(listRow, 'PENDING')
      assert.equal(badge.text, '待复核')

      await listRow
        .getByRole('link', { name: new RegExp(expId.slice(0, 12)) })
        .click()
      await page.waitForURL((u) => u.pathname === `/explorations/${expId}`)
      status = await reportReviewStatus('PENDING')
      assert.equal((await currentReviewBadge('PENDING')).text, '当前：待复核')

      const beforeConfirm = await api.getExploration(expId)
      await page.locator('#review-reason').fill('已核对截图与读取值')
      await page.getByRole('button', { name: '确认并生成草稿', exact: true }).click()
      await page.getByLabel('测试集名称').waitFor()
      await page.locator('dd[data-review-status="CONFIRMED"]').waitFor()
      assert.equal((await currentReviewBadge('CONFIRMED')).text, '当前：已确认发现')
      await page.getByText('证据可追溯', { exact: true }).waitFor()
      assert.equal(await page.getByText('待人工复核', { exact: false }).count(), 0)
      const afterConfirm = await api.getExploration(expId)
      assert.deepEqual(afterConfirm.report.conclusion, beforeConfirm.report.conclusion)
      assert.deepEqual(afterConfirm.report.evidence_gaps, beforeConfirm.report.evidence_gaps)
      assert.deepEqual(afterConfirm.report.unverified, beforeConfirm.report.unverified)
      assert.deepEqual(afterConfirm.report.execution, beforeConfirm.report.execution)
      assert.deepEqual(afterConfirm.report.cleanup, beforeConfirm.report.cleanup)
      assert.equal(afterConfirm.report.review_status, 'CONFIRMED')
      assert.deepEqual(
        afterConfirm.reviews.map((item) => item.decision),
        ['CONFIRMED'],
      )
      assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)
      assert.equal(
        await page.getByRole('link', { name: '查看理由并重做', exact: true }).count(),
        0,
      )

      await page
        .getByRole('link', { name: new RegExp(`请求 ${request.id.slice(0, 12)}`) })
        .click()
      await page.waitForURL((u) => u.pathname === `/explorations/tasks/${request.id}`)
      status = await reportReviewStatus('CONFIRMED')
      assert.match(status.text, /已确认/)

      await page.getByRole('link', { name: '概览', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/')
      const confirmedHomeRow = page.getByRole('row').filter({ hasText: goal }).first()
      await confirmedHomeRow.waitFor()
      badge = await rowReviewBadge(confirmedHomeRow, 'CONFIRMED')
      assert.equal(badge.text, '已确认发现')

      await page.getByRole('link', { name: '探索', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/explorations')
      const confirmedListRow = page.getByRole('row').filter({ hasText: goal }).first()
      await confirmedListRow.waitFor()
      badge = await rowReviewBadge(confirmedListRow, 'CONFIRMED')
      assert.equal(badge.text, '已确认发现')
      await confirmedListRow.getByRole('link', { name: '查看草稿', exact: true }).click()
      await page.waitForURL((u) => u.pathname === `/explorations/${expId}`)
      await page.getByLabel('测试集名称').waitFor()

      await page.locator('#review-reason').fill('请补充 Redis 截图')
      await page.getByRole('button', { name: '要求补证', exact: true }).click()
      await page.getByRole('listitem').filter({ hasText: '请补充 Redis 截图' }).waitFor()
      await page.locator('dd[data-review-status="NEEDS_EVIDENCE"]').waitFor()
      assert.equal((await currentReviewBadge('NEEDS_EVIDENCE')).text, '当前：需补证')
      assert.equal(await page.getByLabel('测试集名称').count(), 0)
      assert.equal(await page.getByText('测试集草稿已折叠', { exact: true }).count(), 0)
      const redoLink = page.getByRole('link', { name: '查看理由并重做', exact: true })
      assert.equal(await redoLink.getAttribute('href'), `/explorations/new?retry=${request.id}`)
      assert.equal(creates.length, 0)
      assert.equal(starts.length, 0)

      await page
        .getByRole('link', { name: new RegExp(`请求 ${request.id.slice(0, 12)}`) })
        .click()
      await page.waitForURL((u) => u.pathname === `/explorations/tasks/${request.id}`)
      status = await reportReviewStatus('NEEDS_EVIDENCE')
      assert.match(status.text, /需补证/)

      await page.getByRole('link', { name: '概览', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/')
      const needsHomeRow = page.getByRole('row').filter({ hasText: goal }).first()
      await needsHomeRow.waitFor()
      badge = await rowReviewBadge(needsHomeRow, 'NEEDS_EVIDENCE')
      assert.equal(badge.text, '需补证')

      await page.getByRole('link', { name: '探索', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/explorations')
      const needsListRow = page.getByRole('row').filter({ hasText: goal }).first()
      await needsListRow.waitFor()
      badge = await rowReviewBadge(needsListRow, 'NEEDS_EVIDENCE')
      assert.equal(badge.text, '需补证')
      assert.equal(await needsListRow.getByRole('link', { name: '查看草稿', exact: true }).count(), 0)
      await needsListRow.getByRole('link', { name: '查看探索记录', exact: true }).click()
      await page.waitForURL((u) => u.pathname === `/explorations/${expId}`)

      await page.locator('#review-reason').fill('证据仍不足')
      await page.getByRole('button', { name: '驳回', exact: true }).click()
      await page.getByRole('listitem').filter({ hasText: '证据仍不足' }).waitFor()
      await page.locator('dd[data-review-status="REJECTED"]').waitFor()
      assert.equal((await currentReviewBadge('REJECTED')).text, '当前：已驳回')
      assert.equal(
        await page.getByRole('link', { name: '查看理由并重做', exact: true }).count(),
        0,
      )
      assert.equal(await page.getByLabel('测试集名称').count(), 0)

      await page
        .getByRole('link', { name: new RegExp(`请求 ${request.id.slice(0, 12)}`) })
        .click()
      await page.waitForURL((u) => u.pathname === `/explorations/tasks/${request.id}`)
      status = await reportReviewStatus('REJECTED')
      assert.match(status.text, /已驳回/)

      await page.getByRole('link', { name: '概览', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/')
      const rejectedHomeRow = page.getByRole('row').filter({ hasText: goal }).first()
      await rejectedHomeRow.waitFor()
      badge = await rowReviewBadge(rejectedHomeRow, 'REJECTED')
      assert.equal(badge.text, '已驳回')

      await page.getByRole('link', { name: '探索', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/explorations')
      const rejectedListRow = page.getByRole('row').filter({ hasText: goal }).first()
      await rejectedListRow.waitFor()
      badge = await rowReviewBadge(rejectedListRow, 'REJECTED')
      assert.equal(badge.text, '已驳回')

      await page.reload()
      await page.getByRole('row').filter({ hasText: goal }).first().waitFor()
      badge = await rowReviewBadge(page.getByRole('row').filter({ hasText: goal }).first(), 'REJECTED')
      assert.equal(badge.text, '已驳回')

      await page.getByRole('button', { name: '退出登录', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/login')
      await page.getByLabel('用户名').fill(USERNAME)
      await page.getByLabel('密码').fill(PASSWORD)
      await page.getByRole('button', { name: '登录', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/')
      const reloginHomeRow = page.getByRole('row').filter({ hasText: goal }).first()
      await reloginHomeRow.waitFor()
      badge = await rowReviewBadge(reloginHomeRow, 'REJECTED')
      assert.equal(badge.text, '已驳回')
      await page.getByRole('link', { name: '探索', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/explorations')
      const reloginListRow = page.getByRole('row').filter({ hasText: goal }).first()
      await reloginListRow.waitFor()
      badge = await rowReviewBadge(reloginListRow, 'REJECTED')
      assert.equal(badge.text, '已驳回')
      assert.equal(creates.length, 0)
      assert.equal(starts.length, 0)
    } finally {
      page.off('request', onWrite)
    }
  })

  await t.test('需补证后查看理由并重做，修改目标只创建一条关联新记录且不转发理由', async () => {
    const goal = '核对订单详情并截图'
    const url = 'https://site.example/app/orders-review'
    const parent = await createRequest(goal, { url })
    const decoy = await createRequest(goal, { url })
    const parentSeeded = await seed({
      request_id: parent.id,
      url: parent.url,
      goal: parent.goal,
      stop_reason: 'GOAL_NOT_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/app/orders',
          observed_at_ms: Date.now(),
          facts: { action: 'read', target: '订单', text: '待确认' },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'agent',
          step: 2,
          object: '/app/orders',
          observed_at_ms: Date.now() + 1,
          facts: { action: 'finish', goal_reached: false, goal_basis: '未看到状态截图' },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
    })
    const parentExpId = parentSeeded.exploration_id
    const reason = '请补充订单号与状态截图'
    const createCalls = []
    const startCalls = []
    const onRequest = (req) => {
      if (req.method() !== 'POST') return
      const pathname = new URL(req.url()).pathname
      if (pathname === '/api/v1/exploration-requests') {
        createCalls.push({ url: req.url(), body: req.postDataJSON() })
      }
      if (pathname.endsWith('/start')) startCalls.push(pathname)
    }
    page.on('request', onRequest)
    try {
      await page.goto(root + 'explorations/' + parentExpId)
      await page.locator('#review-reason').fill(reason)
      await page.getByRole('button', { name: '要求补证', exact: true }).click()
      await page.getByRole('listitem').filter({ hasText: reason }).waitFor()
      await page.locator('dd[data-review-status="NEEDS_EVIDENCE"]').waitFor()
      assert.equal(createCalls.length, 0)
      assert.equal(startCalls.length, 0)
      const redoLink = page.getByRole('link', { name: '查看理由并重做', exact: true })
      assert.equal(await redoLink.getAttribute('href'), `/explorations/new?retry=${parent.id}`)
      await redoLink.click()
      await page.waitForURL(
        (u) => u.pathname === '/explorations/new' && u.searchParams.get('retry') === parent.id,
      )
      assert.deepEqual([...new URL(page.url()).searchParams.keys()], ['retry'])
      assert.equal(new URL(page.url()).search.includes(encodeURIComponent(reason)), false)
      await page.waitForFunction(() => {
        const input = document.getElementById('exploration-goal')
        return input && input.value === '核对订单详情并截图'
      })
      assert.equal(await page.getByLabel('网址').inputValue(), url)
      assert.equal(await page.getByLabel('访问入口').inputValue(), 'site')
      assert.equal(await page.getByLabel('目标').inputValue(), goal)
      const sourceBlock = page.locator(`[data-retry-source="${parent.id}"]`)
      await sourceBlock.waitFor()
      const sourceText = await sourceBlock.innerText()
      assert.match(sourceText, /本轮来源/)
      assert.match(sourceText, /原访问入口/)
      assert.match(sourceText, /测试站点/)
      assert.match(sourceText, /网址/)
      assert.ok(sourceText.includes(url))
      const sourceLink = sourceBlock.getByRole('link', {
        name: new RegExp(parent.id.slice(0, 12)),
      })
      assert.equal(
        await sourceLink.getAttribute('href'),
        `/explorations/tasks/${parent.id}`,
      )
      const reasonBlock = page.locator('[data-supplement-reason]')
      await reasonBlock.waitFor()
      assert.ok((await reasonBlock.innerText()).includes(reason))
      const stored = await page.evaluate(() =>
        JSON.stringify({
          session: Object.entries(window.sessionStorage),
          local: Object.entries(window.localStorage),
        }),
      )
      assert.equal(stored.includes(reason), false)
      assert.equal(createCalls.length, 0)
      assert.equal(startCalls.length, 0)

      await page.goto(root + 'explorations/new?retry=' + decoy.id)
      await page.waitForFunction(() => {
        const input = document.getElementById('exploration-goal')
        return input && input.value === '核对订单详情并截图'
      })
      await page.locator(`[data-retry-source="${decoy.id}"]`).waitFor()
      assert.equal(await page.locator('[data-supplement-reason]').count(), 0)
      assert.equal(createCalls.length, 0)

      await page.goto(root + 'explorations/new?retry=' + parent.id)
      await page.locator('[data-supplement-reason]').waitFor()
      await page.getByRole('link', { name: '取消重做', exact: true }).click()
      await page.waitForURL((u) => u.pathname === `/explorations/tasks/${parent.id}`)
      await workbenchGoal().waitFor()
      assert.equal(createCalls.length, 0)
      assert.equal(startCalls.length, 0)

      await page.goto(root + 'explorations/new?retry=' + parent.id)
      await page.waitForFunction(() => {
        const input = document.getElementById('exploration-goal')
        return input && input.value === '核对订单详情并截图'
      })
      await page.locator('[data-supplement-reason]').waitFor()
      const editedGoal = '核对订单详情并补充状态截图'
      await page.getByLabel('目标').fill(editedGoal)
      assert.equal(await page.getByLabel('目标').inputValue(), editedGoal)
      const createdResponse = page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' &&
          new URL(res.url()).pathname === '/api/v1/exploration-requests' &&
          res.status() === 201,
      )
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      const child = await (await createdResponse).json()
      await page.waitForURL((u) => u.pathname === `/explorations/tasks/${child.id}`)
      await workbenchGoal().waitFor()
      await page.getByText(editedGoal, { exact: false }).first().waitFor()
      assert.equal(child.id === decoy.id, false)
      assert.equal(child.retry_of_request_id, parent.id)
      assert.equal(child.goal, editedGoal)
      assert.equal(child.url, url)
      assert.equal(child.target_id, 'site')
      assert.equal(createCalls.length, 1)
      assert.equal(startCalls.length, 1)
      assert.equal(startCalls[0], `/api/v1/exploration-requests/${child.id}/start`)
      const payload = createCalls[0].body
      assert.equal(payload.goal, editedGoal)
      assert.equal(payload.url, url)
      assert.equal(payload.retry_of_request_id, parent.id)
      assert.equal(JSON.stringify(payload).includes(reason), false)

      const list = await api
        .request('GET', '/api/v1/exploration-requests?limit=100')
        .then((res) => res.data)
      const children = list.items.filter((item) => item.retry_of_request_id === parent.id)
      assert.equal(children.length, 1)
      assert.equal(children[0].id, child.id)
      assert.equal(children[0].goal, editedGoal)
      const parentDetail = await getRequest(parent.id)
      assert.equal(parentDetail.result.latest_review.decision, 'NEEDS_EVIDENCE')
      assert.equal(parentDetail.result.latest_review.reason, reason)
      const parentRecord = await api.getExploration(parentExpId)
      assert.deepEqual(
        parentRecord.reviews.map((item) => item.decision),
        ['NEEDS_EVIDENCE'],
      )
      assert.equal(parentRecord.reviews[0].reason, reason)

      await page.goto(root + 'explorations/' + parentExpId)
      await page.locator('#review-reason').fill('已补充截图核对')
      await page
        .getByRole('button', { name: '确认并生成草稿', exact: true })
        .click()
      await page.locator('dd[data-review-status="CONFIRMED"]').waitFor()
      assert.equal(
        await page.getByRole('link', { name: '查看理由并重做', exact: true }).count(),
        0,
      )
      await page.goto(root + 'explorations/new?retry=' + parent.id)
      await page.waitForFunction(() => {
        const input = document.getElementById('exploration-goal')
        return input && input.value === '核对订单详情并截图'
      })
      await page.locator(`[data-retry-source="${parent.id}"]`).waitFor()
      assert.equal(await page.locator('[data-supplement-reason]').count(), 0)
      assert.equal((await page.locator('body').innerText()).includes(reason), false)
      assert.equal(createCalls.length, 1)
      assert.equal(startCalls.length, 1)
    } finally {
      page.off('request', onRequest)
    }
  })

  await t.test('启动结果未确认后经 SPA 返回本轮，不再显示过期错误且可重新开始', async () => {
    const saved = await createRequest('SPA 返回清除未确认启动', {
      url: 'https://site.example/app/spa-start-outcome',
    })
    const detailPath = `/api/v1/exploration-requests/${saved.id}`
    let failStart = true
    let failDetail = false
    const handler = async (route) => {
      const req = route.request()
      const pathname = new URL(req.url()).pathname
      if (failStart && req.method() === 'POST' && pathname === `${detailPath}/start`) {
        failStart = false
        failDetail = true
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'WORKER_OFFLINE',
            message: 'Worker 不在线',
            field: null,
            retryable: true,
          }),
        })
        return
      }
      if (failDetail && req.method() === 'GET' && pathname === detailPath) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'SERVICE_UNAVAILABLE',
            message: '暂时不可用',
            field: null,
            retryable: true,
          }),
        })
        return
      }
      await route.continue()
    }
    await page.route(/\/api\/v1\/exploration-requests\/[^/?]+(?:\/start)?$/, handler)
    try {
      await page.goto(root + 'explorations/tasks/' + saved.id)
      await workbenchGoal().waitFor()
      await page.getByText('已保存、未启动', { exact: true }).waitFor()
      await page.getByRole('button', { name: '开始探索', exact: true }).click()
      await page.getByText(/启动结果未确认/).waitFor()
      assert.ok(await page.getByRole('button', { name: '开始探索', exact: true }).isDisabled())

      failDetail = false
      await page.getByRole('link', { name: '返回探索任务', exact: true }).click()
      await page.waitForURL((url) => url.pathname === '/explorations')
      const row = page
        .getByRole('row')
        .filter({ hasText: saved.id.slice(0, 12) })
        .first()
      await row.getByRole('link', { name: '工作台', exact: true }).click()
      await page.waitForURL((url) => url.pathname === `/explorations/tasks/${saved.id}`)
      await workbenchGoal().waitFor()
      await page.getByText('已保存、未启动', { exact: true }).waitFor()
      await page.waitForTimeout(300)
      assert.equal(await page.getByText(/启动结果未确认/).count(), 0)
      assert.equal(await page.getByText(/启动探索失败/).count(), 0)
      assert.equal(await page.getByRole('button', { name: '重新查询', exact: true }).count(), 0)
      const startButton = page.getByRole('button', { name: '开始探索', exact: true })
      assert.equal(await startButton.isDisabled(), false)
      assert.equal((await getRequest(saved.id)).execution, null)
    } finally {
      await page.unroute(/\/api\/v1\/exploration-requests\/[^/?]+(?:\/start)?$/, handler)
    }
  })

  await t.test('重做表单忽略同页缓存中的旧补证决定，刷新失败时不显示旧理由', async () => {
    const goal = '缓存补证重做目标'
    const url = 'https://site.example/app/cached-review'
    let reviewKey = 0
    const review = async (explorationId, decision, reason) => {
      reviewKey += 1
      return api
        .request('POST', `/api/v1/explorations/${explorationId}/reviews`, {
          body: { decision, reason },
          headers: { 'Idempotency-Key': `workspace-cached-review-${reviewKey}` },
        })
        .then((res) => res.data)
    }
    const makeReviewedParent = async (reason) => {
      const parent = await createRequest(goal, { url })
      const seeded = await seed({
        request_id: parent.id,
        url: parent.url,
        goal: parent.goal,
        stop_reason: 'GOAL_NOT_REACHED',
        missing_evidence: [],
        steps: [
          {
            source: 'ui',
            step: 1,
            object: '/app/cached',
            observed_at_ms: Date.now(),
            facts: { action: 'read', target: '状态', text: '待确认' },
            attachment_ref: null,
            missing_reason: null,
          },
          {
            source: 'agent',
            step: 2,
            object: '/app/cached',
            observed_at_ms: Date.now() + 1,
            facts: { action: 'finish', goal_reached: false, goal_basis: '缺少状态截图' },
            attachment_ref: null,
            missing_reason: null,
          },
        ],
      })
      await review(seeded.exploration_id, 'NEEDS_EVIDENCE', reason)
      return { parent, explorationId: seeded.exploration_id }
    }
    const detailRoute = /\/api\/v1\/exploration-requests\/[^/?]+$/

    // 同标签页任务缓存为“需补证”，另一会话已改为“已确认”；延迟刷新期间不得展示旧理由或旧预填。
    const staleReason = '旧补证理由-延迟刷新期间不应出现'
    const first = await makeReviewedParent(staleReason)
    await page.goto(root + 'explorations/tasks/' + first.parent.id)
    await workbenchGoal().waitFor()
    await page.getByText(first.parent.goal, { exact: false }).first().waitFor()
    await review(first.explorationId, 'CONFIRMED', '已补充截图核对')
    let releaseFetch
    const heldFetch = new Promise((resolve) => {
      releaseFetch = resolve
    })
    let holdFetch = true
    const holdHandler = async (route) => {
      const req = route.request()
      if (
        holdFetch &&
        req.method() === 'GET' &&
        new URL(req.url()).pathname === `/api/v1/exploration-requests/${first.parent.id}`
      ) {
        holdFetch = false
        await heldFetch
      }
      await route.continue()
    }
    await page.route(detailRoute, holdHandler)
    try {
      await page.getByRole('link', { name: '重做', exact: true }).click()
      await page.waitForURL(
        (u) =>
          u.pathname === '/explorations/new' &&
          u.searchParams.get('retry') === first.parent.id,
      )
      await page.locator(`[data-retry-source="${first.parent.id}"]`).waitFor()
      await page.waitForTimeout(300)
      assert.equal(await page.locator('[data-supplement-reason]').count(), 0)
      assert.equal(await page.getByLabel('目标').inputValue(), '')
      assert.ok(await page.getByRole('button', { name: '开始探索', exact: true }).isDisabled())
      assert.equal(await page.getByText('加载原请求内容…').count(), 1)
      releaseFetch()
      await page.waitForFunction((expected) => {
        const input = document.getElementById('exploration-goal')
        return input && input.value === expected
      }, goal)
      assert.equal(await page.locator('[data-supplement-reason]').count(), 0)
      assert.equal((await page.locator('body').innerText()).includes(staleReason), false)
      assert.equal(await page.getByRole('button', { name: '开始探索', exact: true }).isDisabled(), false)
    } finally {
      releaseFetch()
      await page.unroute(detailRoute, holdHandler)
    }

    // 同标签页任务缓存为“需补证”，另一会话已改为“已确认”且刷新失败；不得残留旧理由或旧预填。
    const failedReason = '旧补证理由-刷新失败后不应残留'
    const second = await makeReviewedParent(failedReason)
    await page.goto(root + 'explorations/tasks/' + second.parent.id)
    await workbenchGoal().waitFor()
    await page.getByText(second.parent.goal, { exact: false }).first().waitFor()
    await review(second.explorationId, 'CONFIRMED', '已补充截图并确认')
    let failRetryFetch = true
    const failHandler = async (route) => {
      const req = route.request()
      if (
        failRetryFetch &&
        req.method() === 'GET' &&
        new URL(req.url()).pathname === `/api/v1/exploration-requests/${second.parent.id}`
      ) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'SERVICE_UNAVAILABLE',
            message: '暂时不可用',
            field: null,
            retryable: true,
          }),
        })
        return
      }
      await route.continue()
    }
    await page.route(detailRoute, failHandler)
    try {
      await page.getByRole('link', { name: '重做', exact: true }).click()
      await page.waitForURL(
        (u) =>
          u.pathname === '/explorations/new' &&
          u.searchParams.get('retry') === second.parent.id,
      )
      await page.getByText(/加载原请求失败/).waitFor({ timeout: 20000 })
      failRetryFetch = false
      assert.equal(await page.locator('[data-supplement-reason]').count(), 0)
      assert.equal((await page.locator('body').innerText()).includes(failedReason), false)
      assert.equal(await page.getByLabel('目标').inputValue(), '')
      assert.ok(await page.getByRole('button', { name: '开始探索', exact: true }).isDisabled())
    } finally {
      failRetryFetch = false
      await page.unroute(detailRoute, failHandler)
    }
  })
})
