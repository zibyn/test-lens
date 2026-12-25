import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { serveFrontend } from './serve.mjs'

const REQUEST_ID = 'req_control_ux_1'
const SESSION_ID = 'sess_control_ux_1'
const INTERACTION_ID = 'int_control_ux_1'
const VIEWPORT = { width: 1280, height: 720 }
const FRAME_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAwAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3CiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP//Z'

async function waitFor(check, message, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`${message}${lastError ? `: ${lastError.message}` : ''}`)
}

function json(route, status, payload) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  })
}

function controlState(harness, state, generation, controlExpiresMs, reason = null) {
  return {
    state,
    mode: harness.login ? 'login' : 'manual',
    generation,
    wait_expires_ms: harness.waitExpiresMs,
    total_deadline_ms: harness.totalDeadlineMs,
    control_expires_ms: controlExpiresMs,
    reconnect_until_ms: null,
    remaining_ms: Math.max(0, harness.waitExpiresMs - Date.now()),
    can_take_over: state === 'waiting' || state === 'frozen',
    reason,
  }
}

function createHarness({ login = false, revokeOnReply = true } = {}) {
  const now = Date.now()
  const harness = {
    login,
    revokeOnReply,
    waitExpiresMs: now + 90_000,
    totalDeadlineMs: now + 180_000,
    seq: 0,
    generation: 0,
    sockets: [],
    received: [],
    replies: [],
    requestReads: 0,
    sessionReads: 0,
    request: null,
    session: null,
  }
  harness.request = {
    id: REQUEST_ID,
    url: 'https://demo.example/app',
    goal: '核对控制交接',
    authorized_origins: ['https://demo.example'],
    budget: { max_steps: 20, max_model_calls: 20, max_duration_ms: 180_000 },
    target_id: null,
    retry_of_request_id: null,
    status: 'RUNNING',
    stage: login ? 'WAITING_LOGIN' : 'PAUSING',
    attention: login
      ? {
          kind: 'login',
          expires_ms: harness.waitExpiresMs,
          remaining_ms: 90_000,
          action: 'takeover_login',
          state: 'waiting',
        }
      : {
          kind: 'manual',
          expires_ms: harness.waitExpiresMs,
          remaining_ms: 90_000,
          action: 'takeover_page',
          interaction_id: INTERACTION_ID,
          question: '探索已暂停',
          reason: '已停止自动操作，可继续、补充说明或接管页面',
          options: [],
        },
    execution: {
      request_id: REQUEST_ID,
      state: login ? 'RUNNING' : 'PAUSING',
      epoch: 1,
      lease_until_ms: harness.totalDeadlineMs,
      dispatched_ms: now + 1,
      progress: { steps: 1, model_calls: 1, last_action: 'model' },
      model_version: 'compat-model',
      executor_version: 'seed-executor',
      stop_reason: null,
      stop_detail: null,
      created_ms: now,
      started_ms: now + 1,
      ended_ms: null,
    },
    result: null,
    created_ms: now,
  }
  harness.session = {
    session_id: SESSION_ID,
    task_id: `${REQUEST_ID}:explore`,
    epoch: 1,
    deadline_ms: harness.totalDeadlineMs,
    lease_until_ms: harness.totalDeadlineMs,
    created_ms: now,
    login_supported: login,
    login: login ? controlState(harness, 'waiting', 0, null) : null,
    manual: login ? null : controlState(harness, 'waiting', 0, null),
  }
  harness.setControl = (stateName, overrides = {}) => {
    const generation = overrides.generation ?? harness.generation
    const controlExpiresMs = overrides.controlExpiresMs ?? null
    const reason = overrides.reason ?? null
    const ref = controlState(harness, stateName, generation, controlExpiresMs, reason)
    if (overrides.reconnectUntilMs !== undefined) ref.reconnect_until_ms = overrides.reconnectUntilMs
    if (login) harness.session.login = ref
    else harness.session.manual = ref
  }
  harness.grant = (socket, options = {}) => {
    const mode = options.mode ?? (login ? 'login' : 'manual')
    const generation = options.generation ?? harness.generation + 1
    const expiresMs = options.expiresMs ?? Date.now() + 60_000
    harness.generation = generation
    harness.setControl('controlling', { generation, controlExpiresMs: expiresMs })
    socket.ws.send(
      JSON.stringify({
        type: 'control_granted',
        session_id: SESSION_ID,
        task_id: `${REQUEST_ID}:explore`,
        epoch: 1,
        generation,
        input_seq: 0,
        control_expires_ms: expiresMs,
        wait_expires_ms: harness.waitExpiresMs,
        total_deadline_ms: harness.totalDeadlineMs,
        viewport: VIEWPORT,
        role: 'controller',
        can_input: true,
        reconnected: options.reconnected === true,
        mode,
      }),
    )
  }
  harness.hello = (socket, stateName = 'live') => {
    socket.ws.send(
      JSON.stringify({
        type: 'hello',
        session_id: SESSION_ID,
        task_id: `${REQUEST_ID}:explore`,
        epoch: 1,
        seq: harness.seq,
        state: stateName,
        viewport: VIEWPORT,
        role: 'viewer',
        can_input: false,
      }),
    )
  }
  harness.heartbeat = (socket, stateName = 'live') => {
    socket.ws.send(
      JSON.stringify({
        type: 'state',
        seq: harness.seq,
        state: stateName,
        viewport: VIEWPORT,
      }),
    )
  }
  harness.frame = (socket) => {
    harness.seq += 1
    socket.ws.send(
      JSON.stringify({
        type: 'frame',
        seq: harness.seq,
        media_type: 'image/jpeg',
        data_base64: FRAME_BASE64,
        bytes: Buffer.from(FRAME_BASE64, 'base64').length,
        viewport: VIEWPORT,
      }),
    )
  }
  harness.attach = async (context) => {
    await context.route(/\/api\/v1\//, async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const path = url.pathname
      const method = request.method()
      if (method === 'GET' && path === '/api/v1/session') {
        return json(route, 200, {
          user: { id: 'usr_control', username: 'tester' },
          expires_ms: Date.now() + 3_600_000,
          csrf_token: 'csrf-control',
        })
      }
      if (method === 'GET' && path === `/api/v1/exploration-requests/${REQUEST_ID}`) {
        harness.requestReads += 1
        return json(route, 200, harness.request)
      }
      if (
        method === 'GET' &&
        path === `/api/v1/exploration-requests/${REQUEST_ID}/browser-session`
      ) {
        harness.sessionReads += 1
        const snapshot = structuredClone(harness.session)
        for (const control of [snapshot.login, snapshot.manual]) {
          if (control) {
            control.remaining_ms = Math.max(
              0,
              Math.min(control.wait_expires_ms, control.total_deadline_ms) - Date.now(),
            )
          }
        }
        return json(route, 200, snapshot)
      }
      if (
        method === 'POST' &&
        path === `/api/v1/exploration-requests/${REQUEST_ID}/interactions/${INTERACTION_ID}/reply`
      ) {
        const body = request.postDataJSON()
        harness.replies.push(body)
        harness.request = {
          ...harness.request,
          status: 'RUNNING',
          stage: 'RUNNING',
          attention: null,
          execution: { ...harness.request.execution, state: 'RUNNING' },
        }
        if (harness.revokeOnReply) {
          harness.setControl('cancelled', { reason: 'INTERACTION_ANSWERED' })
        }
        return json(route, 200, harness.request)
      }
      return json(route, 404, {
        code: 'NOT_FOUND',
        message: '测试接口不存在',
        field: null,
        retryable: false,
      })
    })
    await context.routeWebSocket(
      new RegExp(`/api/v1/browser-sessions/${SESSION_ID}/stream$`),
      (ws) => {
        const socket = { id: harness.sockets.length + 1, ws, messages: [] }
        harness.sockets.push(socket)
        ws.onMessage((raw) => {
          let message = null
          try {
            message = JSON.parse(String(raw))
          } catch {
            return
          }
          socket.messages.push(message)
          harness.received.push({ socket: socket.id, ...message })
        })
      },
    )
  }
  return harness
}

async function waitForSocket(harness, previousCount = 0) {
  await waitFor(
    () => harness.sockets.length > previousCount,
    '等待实时画面连接',
    8000,
  )
  await new Promise((resolve) => setTimeout(resolve, 150))
  return harness.sockets[harness.sockets.length - 1]
}

async function waitForClientMessage(harness, predicate, message, timeoutMs = 5000) {
  return waitFor(() => harness.received.some(predicate), message, timeoutMs)
}

async function openTaskPage(browser, root, harness, { clockOffsetMs = 0 } = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT })
  if (clockOffsetMs !== 0) {
    await context.addInitScript((offset) => {
      const realNow = Date.now.bind(Date)
      Date.now = () => realNow() + Number(offset)
    }, clockOffsetMs)
  }
  await harness.attach(context)
  const page = await context.newPage()
  page.setDefaultTimeout(6000)
  page.setDefaultNavigationTimeout(10000)
  const before = harness.sockets.length
  await page.goto(`${root}explorations/tasks/${REQUEST_ID}`)
  await page.getByRole('heading', { name: '探索任务', exact: true }).waitFor()
  return { context, page, before }
}

async function viewLive(harness, socket) {
  harness.hello(socket, 'live')
  harness.heartbeat(socket, 'live')
  harness.frame(socket)
}

async function takePageControl(harness, page, socket) {
  const takeover = page.getByRole('button', { name: '接管页面', exact: true })
  await takeover.waitFor()
  await takeover.click()
  await waitForClientMessage(
    harness,
    (message) => message.type === 'control_request',
    '未发送页面接管请求',
  )
  harness.grant(socket, { mode: 'manual' })
  await page.getByRole('application', { name: '页面控制画面' }).waitFor()
  await page.getByText('正在控制页面', { exact: true }).first().waitFor()
}

test('接管后的静止心跳、交还与释放', async (t) => {
  const server = await serveFrontend('http://127.0.0.1:9')
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())

  await t.test('静止心跳期间按钮、倒计时与帧信息保持可用', async () => {
    const harness = createHarness()
    const { context, page, before } = await openTaskPage(browser, root, harness)
    const socket = await waitForSocket(harness, before)
    await viewLive(harness, socket)

    await page.getByText('已暂停', { exact: true }).first().waitFor()
    assert.equal(await page.getByText('正在暂停', { exact: true }).count(), 0)
    await takePageControl(harness, page, socket)

    harness.heartbeat(socket, 'live')
    harness.heartbeat(socket, 'live')
    await page.locator('[data-live-state="live"]').waitFor()

    const handoff = page.getByRole('button', { name: '交还并继续', exact: true })
    const release = page.getByRole('button', { name: '释放输入', exact: true })
    await handoff.waitFor()
    await release.waitFor()
    assert.ok(await handoff.isEnabled())
    assert.ok(await release.isEnabled())
    await page.getByText('页面控制', { exact: true }).waitFor()
    await page.getByText('正在控制页面', { exact: true }).first().waitFor()
    assert.equal(await page.getByText('页面控制', { exact: true }).count(), 1)
    assert.equal(await page.getByText(/^帧 #\d+$/).count(), 1, '帧信息只显示一次')
    assert.equal(await page.getByText('控制代次 1', { exact: true }).count(), 1)

    const countdown = page.getByText(/本次控制剩余 (\d+) 秒/).first()
    const beforeText = await countdown.innerText()
    const beforeSeconds = Number(beforeText.match(/(\d+)/)[1])
    await page.waitForTimeout(1100)
    const afterText = await countdown.innerText()
    const afterSeconds = Number(afterText.match(/(\d+)/)[1])
    assert.ok(afterSeconds < beforeSeconds, `${beforeText} -> ${afterText}`)
    assert.ok(afterSeconds > 0, afterText)

    const readsBeforePoll = harness.requestReads
    await waitFor(() => harness.requestReads > readsBeforePoll, '等待任务轮询', 5000)
    harness.heartbeat(socket, 'live')
    await page.locator('[data-live-state="live"]').waitFor()
    assert.ok(await handoff.isEnabled())
    assert.ok(await release.isEnabled())
    assert.equal(await page.getByText('控制代次 1', { exact: true }).count(), 1)
    assert.equal(await page.getByText(/^帧 #\d+$/).count(), 1, '帧信息只显示一次')

    const surface = page.getByRole('application', { name: '页面控制画面' })
    await surface.click()
    await waitForClientMessage(
      harness,
      (message) => message.type === 'input' && message.kind === 'click',
      '心跳后页面控制未发送输入',
    )

    await handoff.click()
    await waitForClientMessage(
      harness,
      (message) => message.type === 'control_handoff',
      '未发送交还请求',
    )
    harness.setControl('verified', { generation: 1 })
    harness.request = {
      ...harness.request,
      status: 'RUNNING',
      stage: 'RUNNING',
      attention: null,
      execution: { ...harness.request.execution, state: 'RUNNING' },
    }
    socket.ws.send(JSON.stringify({ type: 'control_handed_off', mode: 'manual' }))
    await page.getByText('已交还并复核页面，正在继续执行', { exact: true }).waitFor()
    await page.getByText('只读观看', { exact: true }).waitFor()
    assert.equal(await page.getByRole('application').count(), 0)
    assert.equal(await handoff.count(), 0)
    assert.equal(await release.count(), 0)
    await context.close()
  })

  await t.test('释放输入只回到只读，不继续自动探索', async () => {
    const harness = createHarness()
    const { context, page, before } = await openTaskPage(browser, root, harness)
    const socket = await waitForSocket(harness, before)
    await viewLive(harness, socket)
    await takePageControl(harness, page, socket)

    await page.getByRole('button', { name: '释放输入', exact: true }).click()
    await waitForClientMessage(
      harness,
      (message) => message.type === 'control_release',
      '未发送释放输入请求',
    )
    harness.setControl('waiting', { generation: 1, reason: 'CONTROL_RELEASED' })
    socket.ws.send(JSON.stringify({ type: 'control_released', mode: 'manual' }))
    await page.getByText('已释放输入控制', { exact: true }).waitFor()
    await page.getByText('只读观看', { exact: true }).waitFor()
    assert.equal(await page.getByRole('application').count(), 0)
    assert.equal(await page.getByRole('button', { name: '交还并继续', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '释放输入', exact: true }).count(), 0)
    await page.getByRole('button', { name: '接管页面', exact: true }).waitFor()
    await page.getByText('已暂停', { exact: true }).first().waitFor()
    await page.getByText('探索已暂停', { exact: true }).first().waitFor()
    assert.equal(await page.getByRole('button', { name: '继续探索', exact: true }).count(), 1)
    assert.equal(
      (await page.locator('body').innerText()).includes('正在探索目标页面'),
      false,
      '释放输入不得偷偷恢复自动探索',
    )
    await context.close()
  })

  await t.test('上方继续探索完成后立即且不残留页面控制', async () => {
    const harness = createHarness({ revokeOnReply: false })
    const { context, page, before } = await openTaskPage(browser, root, harness)
    const socket = await waitForSocket(harness, before)
    await viewLive(harness, socket)
    await takePageControl(harness, page, socket)
    const inputCount = harness.received.filter((message) => message.type === 'input').length

    const clickedAt = Date.now()
    await page.getByRole('button', { name: '继续探索', exact: true }).click()
    await waitFor(() => harness.replies.length === 1, '未提交继续探索答复')
    assert.equal(harness.replies[0].intent, 'answer')
    await page.getByText('探索中', { exact: true }).first().waitFor()
    // 服务端尚未在下一轮轮询中撤销控制时，本地也必须立即退出页面控制。
    await page.getByText('页面控制已结束', { exact: true }).waitFor({ timeout: 900 })
    const elapsed = Date.now() - clickedAt
    assert.ok(elapsed < 1000, `页面控制清除耗时 ${elapsed}ms，超过本地立即释放要求`)
    await page.getByText('只读观看', { exact: true }).waitFor()
    assert.equal(await page.getByRole('application').count(), 0)
    assert.equal(await page.getByRole('button', { name: '交还并继续', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '释放输入', exact: true }).count(), 0)
    assert.equal(await page.getByText('页面控制', { exact: true }).count(), 0)
    assert.equal(await page.getByText('探索已暂停', { exact: true }).count(), 0)

    await page.getByAltText('远程浏览器实时画面').click({ position: { x: 10, y: 10 } })
    await page.keyboard.press('a')
    await page.waitForTimeout(150)
    assert.equal(
      harness.received.filter((message) => message.type === 'input').length,
      inputCount,
      '继续探索答复后不得再接收页面输入',
    )

    harness.setControl('cancelled', { reason: 'INTERACTION_ANSWERED' })
    const readsBefore = harness.sessionReads
    await waitFor(() => harness.sessionReads > readsBefore, '等待浏览器会话轮询', 4000)
    await page.getByText('只读观看', { exact: true }).waitFor()
    assert.equal(await page.getByRole('application').count(), 0)
    await context.close()
  })

  await t.test('浏览器时钟偏快时仍按服务端剩余时间授予控制', async () => {
    const harness = createHarness()
    const { context, page, before } = await openTaskPage(browser, root, harness, {
      clockOffsetMs: 120_000,
    })
    const socket = await waitForSocket(harness, before)
    await viewLive(harness, socket)
    await takePageControl(harness, page, socket)

    assert.equal(await page.getByText('控制已过期', { exact: true }).count(), 0)
    await page.getByText('正在控制页面', { exact: true }).first().waitFor()
    await page.getByText('页面控制', { exact: true }).waitFor()
    const countdown = page.getByText(/本次控制剩余 (\d+) 秒/).first()
    const text = await countdown.innerText()
    const seconds = Number(text.match(/(\d+)/)[1])
    assert.ok(seconds > 45 && seconds <= 60, `控制剩余时间异常：${text}`)
    const surface = page.getByRole('application', { name: '页面控制画面' })
    await surface.click()
    await waitForClientMessage(
      harness,
      (message) => message.type === 'input' && message.kind === 'click',
      '时钟偏快时页面控制未发送输入',
    )
    await context.close()
  })

  await t.test('第二观看连接只读，换代后旧连接失去控制', async () => {
    const harness = createHarness()
    const { context, page, before } = await openTaskPage(browser, root, harness)
    const socket = await waitForSocket(harness, before)
    await viewLive(harness, socket)
    await takePageControl(harness, page, socket)

    const viewer = await context.newPage()
    viewer.setDefaultTimeout(6000)
    const viewerBefore = harness.sockets.length
    await viewer.goto(`${root}explorations/tasks/${REQUEST_ID}`)
    await viewer.getByRole('heading', { name: '探索任务', exact: true }).waitFor()
    const viewerSocket = await waitForSocket(harness, viewerBefore)
    await viewLive(harness, viewerSocket)
    await viewer.getByText('只读观看', { exact: true }).waitFor()
    assert.equal(await viewer.getByRole('application').count(), 0)
    assert.equal(await viewer.getByRole('button', { name: '交还并继续', exact: true }).count(), 0)
    assert.equal(await viewer.getByRole('button', { name: '释放输入', exact: true }).count(), 0)
    assert.equal(await viewer.getByText('正在控制页面', { exact: true }).count(), 0)

    harness.generation = 2
    harness.setControl('controlling', { generation: 2, controlExpiresMs: Date.now() + 60_000 })
    await page.getByText('控制已由新连接接管', { exact: true }).waitFor({ timeout: 6000 })
    await page.getByText('只读观看', { exact: true }).waitFor()
    assert.equal(await page.getByRole('application').count(), 0)
    assert.equal(await page.getByRole('button', { name: '交还并继续', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '释放输入', exact: true }).count(), 0)
    await context.close()
  })

  await t.test('断线冻结后本人重连换代，心跳后按钮仍可用', async () => {
    const harness = createHarness()
    const { context, page, before } = await openTaskPage(browser, root, harness)
    const socket = await waitForSocket(harness, before)
    await viewLive(harness, socket)
    await takePageControl(harness, page, socket)

    harness.setControl('frozen', {
      generation: 1,
      reason: 'CONTROL_DISCONNECTED',
      reconnectUntilMs: Date.now() + 15_000,
    })
    await page.getByText('页面控制断线待重连', { exact: true }).waitFor({ timeout: 6000 })
    assert.equal(await page.getByRole('application').count(), 0)
    assert.equal(await page.getByRole('button', { name: '交还并继续', exact: true }).count(), 0)
    await page.getByRole('button', { name: '重连页面', exact: true }).click()
    await waitForClientMessage(
      harness,
      (message) => message.type === 'control_reconnect',
      '未发送重连请求',
    )
    harness.grant(socket, { generation: 2, reconnected: true })
    await page.getByText('控制代次 2', { exact: true }).waitFor()
    harness.heartbeat(socket, 'live')
    await page.getByText('正在控制页面', { exact: true }).first().waitFor()
    const handoff = page.getByRole('button', { name: '交还并继续', exact: true })
    await handoff.waitFor()
    assert.ok(await handoff.isEnabled())
    assert.ok(await page.getByRole('button', { name: '释放输入', exact: true }).isEnabled())
    await context.close()
  })

  await t.test('撤权与到期后不可继续输入，结束后清除控制', async () => {
    const revoked = createHarness()
    const revokedPage = await openTaskPage(browser, root, revoked)
    const revokedSocket = await waitForSocket(revoked, revokedPage.before)
    await viewLive(revoked, revokedSocket)
    await takePageControl(revoked, revokedPage.page, revokedSocket)
    revoked.setControl('waiting', { generation: 1, reason: 'REVOKED' })
    await revokedPage.page.getByText('输入控制已撤销', { exact: true }).waitFor({ timeout: 6000 })
    await revokedPage.page.getByText('只读观看', { exact: true }).waitFor()
    assert.equal(await revokedPage.page.getByRole('application').count(), 0)
    assert.equal(
      await revokedPage.page.getByRole('button', { name: '交还并继续', exact: true }).count(),
      0,
    )
    await revokedPage.page.getByRole('button', { name: '接管页面', exact: true }).waitFor()
    await revokedPage.context.close()

    const expired = createHarness()
    const expiredPage = await openTaskPage(browser, root, expired)
    const expiredSocket = await waitForSocket(expired, expiredPage.before)
    await viewLive(expired, expiredSocket)
    const takeover = expiredPage.page.getByRole('button', { name: '接管页面', exact: true })
    await takeover.waitFor()
    await takeover.click()
    await waitForClientMessage(
      expired,
      (message) => message.type === 'control_request',
      '未发送接管请求',
    )
    expired.grant(expiredSocket, { expiresMs: Date.now() + 1200 })
    await expiredPage.page.getByText('正在控制页面', { exact: true }).first().waitFor()
    await expiredPage.page.getByText('控制已过期', { exact: true }).first().waitFor({ timeout: 6000 })
    assert.equal(await expiredPage.page.getByRole('application').count(), 0)
    assert.equal(
      await expiredPage.page.getByRole('button', { name: '交还并继续', exact: true }).count(),
      0,
    )
    const inputCount = expired.received.filter((message) => message.type === 'input').length
    await expiredPage.page.getByAltText('远程浏览器实时画面').click({ position: { x: 10, y: 10 } })
    await expiredPage.page.keyboard.press('a')
    await expiredPage.page.waitForTimeout(150)
    assert.equal(
      expired.received.filter((message) => message.type === 'input').length,
      inputCount,
    )
    await expiredPage.page.getByRole('button', { name: '重新接管页面', exact: true }).click()
    await waitForClientMessage(
      expired,
      () => expired.received.filter((message) => message.type === 'control_request').length >= 2,
      '未发送重新接管请求',
    )
    expired.grant(expiredSocket, { expiresMs: Date.now() + 60_000 })
    await expiredPage.page.getByText('控制代次 2', { exact: true }).waitFor()
    await expiredPage.page
      .getByRole('button', { name: '交还并继续', exact: true })
      .waitFor()
    await expiredPage.context.close()

    const ended = createHarness()
    const endedPage = await openTaskPage(browser, root, ended)
    const endedSocket = await waitForSocket(ended, endedPage.before)
    await viewLive(ended, endedSocket)
    await takePageControl(ended, endedPage.page, endedSocket)
    ended.heartbeat(endedSocket, 'ended')
    await endedPage.page.getByText('会话结束', { exact: true }).first().waitFor()
    await endedPage.page.getByText('只读观看', { exact: true }).waitFor()
    assert.equal(await endedPage.page.getByRole('application').count(), 0)
    assert.equal(
      await endedPage.page.getByRole('button', { name: '交还并继续', exact: true }).count(),
      0,
    )
    assert.equal(await endedPage.page.getByText('页面控制', { exact: true }).count(), 0)
    await endedPage.context.close()
  })

  await t.test('登录控制提示与页面控制保持区分', async () => {
    const harness = createHarness({ login: true })
    const { context, page, before } = await openTaskPage(browser, root, harness)
    const socket = await waitForSocket(harness, before)
    harness.hello(socket, 'waiting_login')
    harness.heartbeat(socket, 'waiting_login')
    const takeover = page.getByRole('button', { name: '接管登录', exact: true })
    await takeover.waitFor()
    await takeover.click()
    await waitForClientMessage(
      harness,
      (message) => message.type === 'control_request',
      '未发送登录接管请求',
    )
    harness.grant(socket, { mode: 'login' })
    harness.frame(socket)
    harness.heartbeat(socket, 'live')
    await page.getByText('正在控制登录', { exact: true }).first().waitFor()
    await page.getByText('登录控制', { exact: true }).waitFor()
    assert.equal(await page.getByText('正在控制页面', { exact: true }).count(), 0)
    assert.equal(await page.getByText('页面控制', { exact: true }).count(), 0)
    assert.equal(await page.getByText(/^帧 #\d+$/).count(), 1)
    assert.ok(await page.getByRole('button', { name: '交还并继续', exact: true }).isEnabled())
    assert.ok(await page.getByRole('button', { name: '释放输入', exact: true }).isEnabled())
    await context.close()
  })
})
