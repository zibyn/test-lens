import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchChromium } from '../../runner/lib/browser.js'
import { loadHistorySamples } from '../../runner/lib/history-samples.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { serveFrontend } from './serve.mjs'

const execFileAsync = promisify(execFile)
const BACKEND_DIR = path.resolve(import.meta.dirname, '../../backend')
const PYTHON = path.join(BACKEND_DIR, '.venv/bin/python')

const SAVED_REQUEST_ID = 'req_layout_saved_1'
const REPORT_REQUEST_ID = 'req_layout_report_1'
const DRAFT_REQUEST_ID = 'req_layout_draft_1'

const LONG_ORIGIN = 'https://zhutai-dev.example.internal'
const LONG_URL =
  'https://zhutai-dev.example.internal/workspace/projects/order-management/orders/new?from=dashboard&campaign=autumn-release-validation-2026&preset=long-target-layout-check&step=review'
const LONG_GOAL =
  '在授权站点中创建一条包含长目标文本的测试订单，核对提交后的订单状态、库存扣减记录、优惠券叠加规则、审批流节点与消息通知结果，并确认长文本在探索任务列表中不会撑宽表格也不会把整行拉成高墙，同时保留标题提示可查看全文。'
const LONG_LAST_ACTION = 'click(testid=order-submit-button-with-extra-long-identifier-and-context)'
const LONG_MODEL = 'compat-model-2026-12-23-release-candidate-very-long-version-name'
const LONG_EXECUTOR = 'seed-executor-2026-12-23-long-build-identifier'
const LONG_STOP_DETAIL =
  '连续多次动作没有带来页面进展且最近一次提交返回了等待确认状态，已停止自动探索并保留当前页面证据详情供人工复核，完整说明不可被截断。'

const SAVED_GOAL = `${LONG_GOAL}（未开始任务）`
const REPORT_GOAL = `${LONG_GOAL}（查看报告任务）`
const DRAFT_GOAL = `${LONG_GOAL}（查看草稿任务）`
const HISTORY_GOAL = `${LONG_GOAL}（历史记录任务）`

const SEED_SCRIPT = `import asyncio, json, os
from test_lens.exploration.models import ExplorationExecutionModel, ExplorationRequestModel
from test_lens.identity.models import UserModel  # noqa: F401
from test_lens.shared.db import async_session_factory, engine

payload = json.loads(os.environ["SEED_PAYLOAD"])
now = payload["now"]

async def main():
    async with async_session_factory() as session:
        async with session.begin():
            for request in payload["requests"]:
                session.add(
                    ExplorationRequestModel(
                        id=request["id"],
                        url=request["url"],
                        goal=request["goal"],
                        authorized_origins=[request["origin"]],
                        budget={"max_steps": 20, "max_model_calls": 24, "max_duration_ms": 270000},
                        target_id=None,
                        owner_user_id=None,
                        request_key=None,
                        request_sha=None,
                        created_ms=request["created_ms"],
                    )
                )
            await session.flush()
            for execution in payload["executions"]:
                progress = execution["progress"]
                session.add(
                    ExplorationExecutionModel(
                        request_id=execution["request_id"],
                        owner_user_id=None,
                        target_id=None,
                        state="FINISHED",
                        epoch=1,
                        worker_id="seed-worker",
                        lease_until_ms=None,
                        dispatched_ms=now + 1,
                        progress=progress,
                        model_version=execution["model_version"],
                        executor_version=execution["executor_version"],
                        model_calls=progress["model_calls"],
                        stop_reason=execution["stop_reason"],
                        stop_detail=execution["stop_detail"],
                        created_ms=now,
                        started_ms=now + 1,
                        ended_ms=now + 2,
                    )
                )
    await engine.dispose()

asyncio.run(main())
`

async function seedRows(databaseUrl, payload) {
  await execFileAsync(PYTHON, ['-c', SEED_SCRIPT], {
    cwd: BACKEND_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl, SEED_PAYLOAD: JSON.stringify(payload) },
  })
}

const SIMPLE_STEPS = [
  {
    source: 'ui',
    step: 1,
    object: '/orders/new',
    observed_at_ms: Date.now(),
    facts: { action: 'open', path: '/orders/new' },
    attachment_ref: null,
    missing_reason: null,
  },
]

async function inspectTable(page) {
  return page.evaluate(() => {
    const table = document.querySelector('table')
    if (!table) return { error: '未找到表格' }
    const container = table.closest('[data-slot="table-container"]') || table.parentElement
    const containers = [
      ...new Set([table.closest('[data-slot="table-container"]'), table.closest('.overflow-x-auto')].filter(Boolean)),
    ]
    const containerRect = container.getBoundingClientRect()
    const toRect = (element) => {
      const rect = element.getBoundingClientRect()
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      }
    }
    return {
      viewportWidth: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      containerMetrics: containers.map((element) => ({
        className: element.className,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      })),
      containerRect: { left: containerRect.left, right: containerRect.right },
      headers: [...table.querySelectorAll('thead th')].map((element) => ({
        text: element.textContent.trim(),
        ...toRect(element),
      })),
      rows: [...table.querySelectorAll('tbody tr')].map((row) => {
        const cells = [...row.querySelectorAll('td')].map((cell) => ({
          ...toRect(cell),
          text: cell.innerText,
        }))
        const actions = [...row.querySelectorAll('td:last-child a, td:last-child button')].map(
          (element) => ({
            text: element.textContent.trim(),
            href: element.getAttribute('href'),
            display: getComputedStyle(element).display,
            visibility: getComputedStyle(element).visibility,
            ...toRect(element),
          }),
        )
        const titled = [...row.querySelectorAll('[title]')].map((element) => {
          const style = getComputedStyle(element)
          return {
            title: element.getAttribute('title'),
            text: element.textContent.trim(),
            lineHeight: parseFloat(style.lineHeight),
            whiteSpace: style.whiteSpace,
            textOverflow: style.textOverflow,
            clientHeight: element.clientHeight,
            scrollHeight: element.scrollHeight,
            clientWidth: element.clientWidth,
            scrollWidth: element.scrollWidth,
            ...toRect(element),
          }
        })
        const stopDetails = [...row.querySelectorAll('td span')]
          .filter((element) => element.textContent.startsWith('停止说明：'))
          .map((element) => {
            const style = getComputedStyle(element)
            return {
              text: element.textContent,
              lineHeight: parseFloat(style.lineHeight),
              clientHeight: element.clientHeight,
              scrollHeight: element.scrollHeight,
              ...toRect(element),
            }
          })
        return {
          height: row.getBoundingClientRect().height,
          cells,
          actions,
          titled,
          stopDetails,
        }
      }),
    }
  })
}

function assertNoHorizontalOverflow(inspect, label) {
  assert.equal(inspect.error, undefined, label)
  assert.ok(inspect.containerMetrics.length > 0, `${label}: 未找到表格滚动容器`)
  assert.ok(
    inspect.documentScrollWidth <= inspect.viewportWidth,
    `${label}: 页面出现横向溢出 ${inspect.documentScrollWidth} > ${inspect.viewportWidth}`,
  )
  for (const container of inspect.containerMetrics) {
    assert.ok(
      container.scrollWidth <= container.clientWidth,
      `${label}: 表格容器横向溢出 ${container.scrollWidth} > ${container.clientWidth} (${container.className})`,
    )
  }
  for (const header of inspect.headers) {
    assert.ok(
      header.left >= inspect.containerRect.left - 1 &&
        header.right <= inspect.containerRect.right + 1,
      `${label}: 列「${header.text}」超出表格可视区 ${JSON.stringify(header)}`,
    )
  }
}

function findRow(inspect, requestId) {
  const href = `/explorations/tasks/${requestId}`
  const row = inspect.rows.find((item) => item.actions.some((action) => action.href === href))
  assert.ok(row, `未找到任务行 ${requestId}`)
  return row
}

function assertRowLayout(inspect, row, label, { goal, hasExecution }) {
  assert.ok(row.height <= 220, `${label}: 行高被长文本撑成高墙 ${row.height}`)

  for (const cell of row.cells) {
    assert.ok(
      cell.left >= inspect.containerRect.left - 1 &&
        cell.right <= inspect.containerRect.right + 1,
      `${label}: 单元格超出表格可视区 ${JSON.stringify(cell)}`,
    )
  }
  for (const action of row.actions) {
    assert.ok(
      action.display !== 'none' &&
        action.visibility !== 'hidden' &&
        action.width > 0 &&
        action.height > 0,
      `${label}: 操作「${action.text}」不可见`,
    )
    assert.ok(
      action.left >= inspect.containerRect.left - 1 &&
        action.right <= inspect.containerRect.right + 1 &&
        action.right <= inspect.viewportWidth,
      `${label}: 操作「${action.text}」超出可视区 ${JSON.stringify(action)}`,
    )
  }

  const url = row.titled.find((element) => element.title === LONG_URL)
  assert.ok(url, `${label}: 未找到完整网址标题`)
  assert.ok(
    url.clientHeight <= url.lineHeight + 2 && url.scrollWidth > url.clientWidth,
    `${label}: 长网址应单行截断而不是换行撑宽 ${JSON.stringify(url)}`,
  )

  const goalElement = row.titled.find((element) => element.title === goal)
  assert.ok(goalElement, `${label}: 未找到完整目标标题`)
  assert.ok(goalElement.lineHeight > 0, `${label}: 目标行高无法测量`)
  assert.ok(
    goalElement.clientHeight <= goalElement.lineHeight * 3 + 2,
    `${label}: 目标文本超过 3 行 ${goalElement.clientHeight} / ${goalElement.lineHeight}`,
  )

  if (!hasExecution) return
  const statusCell = row.cells[2]
  const summary = row.titled.find((element) => element.title?.includes('步骤 128'))
  assert.ok(summary, `${label}: 未找到执行摘要`)
  for (const part of ['步骤 128', '模型调用 96', LONG_LAST_ACTION, LONG_MODEL, LONG_EXECUTOR]) {
    assert.ok(summary.title.includes(part), `${label}: 执行摘要标题缺少「${part}」`)
  }
  assert.ok(
    summary.left >= statusCell.left - 1 && summary.right <= statusCell.right + 1,
    `${label}: 执行摘要溢出状态列 ${JSON.stringify({ summary, statusCell })}`,
  )
  assert.ok(
    summary.clientHeight <= summary.lineHeight * 3 + 2 && summary.clientHeight > summary.lineHeight,
    `${label}: 执行摘要应在列内换行或折叠 ${summary.clientHeight} / ${summary.lineHeight}`,
  )

  assert.equal(row.stopDetails.length, 1, `${label}: 未找到停止说明`)
  const stopDetail = row.stopDetails[0]
  assert.equal(stopDetail.text, `停止说明：${LONG_STOP_DETAIL}`, `${label}: 停止说明不完整`)
  assert.ok(
    stopDetail.scrollHeight <= stopDetail.clientHeight + 1,
    `${label}: 停止说明被截断 ${stopDetail.scrollHeight} > ${stopDetail.clientHeight}`,
  )
  assert.ok(
    stopDetail.left >= statusCell.left - 1 && stopDetail.right <= statusCell.right + 1,
    `${label}: 停止说明溢出状态列`,
  )
}

function assertEqualsSet(actual, expected, label) {
  assert.deepEqual([...new Set(actual)].sort(), [...expected].sort(), label)
}

test('探索任务列表布局适配 1440 与 1280 视口', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'exploration_layout' })
  t.after(() => platform.stop())
  const now = Date.now()

  const report = await loadHistorySamples({
    databaseUrl: platform.databaseUrl,
    request_id: REPORT_REQUEST_ID,
    create_request: true,
    url: LONG_URL,
    goal: REPORT_GOAL,
    stop_reason: 'NO_PROGRESS',
    missing_evidence: [],
    steps: SIMPLE_STEPS,
  })
  const draft = await loadHistorySamples({
    databaseUrl: platform.databaseUrl,
    request_id: DRAFT_REQUEST_ID,
    create_request: true,
    url: LONG_URL,
    goal: DRAFT_GOAL,
    stop_reason: 'NO_PROGRESS',
    missing_evidence: [],
    steps: SIMPLE_STEPS,
    reviews: [{ decision: 'CONFIRMED', reason: '确认布局草稿' }],
  })
  const history = await loadHistorySamples({
    databaseUrl: platform.databaseUrl,
    url: LONG_URL,
    goal: HISTORY_GOAL,
    stop_reason: 'GOAL_REACHED',
    missing_evidence: [],
    steps: SIMPLE_STEPS,
  })
  const execution = (requestId) => ({
    request_id: requestId,
    progress: { steps: 128, model_calls: 96, last_action: LONG_LAST_ACTION },
    model_version: LONG_MODEL,
    executor_version: LONG_EXECUTOR,
    stop_reason: 'NO_PROGRESS',
    stop_detail: LONG_STOP_DETAIL,
  })
  await seedRows(platform.databaseUrl, {
    now,
    requests: [
      {
        id: SAVED_REQUEST_ID,
        url: LONG_URL,
        goal: SAVED_GOAL,
        origin: LONG_ORIGIN,
        created_ms: now,
      },
    ],
    executions: [execution(REPORT_REQUEST_ID), execution(DRAFT_REQUEST_ID)],
  })

  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)

  const taskRows = [
    {
      requestId: SAVED_REQUEST_ID,
      goal: SAVED_GOAL,
      hasExecution: false,
      actions: ['开始探索', '工作台', '复制重做'],
      links: {
        工作台: `/explorations/tasks/${SAVED_REQUEST_ID}`,
        复制重做: `/explorations/new?retry=${SAVED_REQUEST_ID}`,
      },
    },
    {
      requestId: REPORT_REQUEST_ID,
      goal: REPORT_GOAL,
      hasExecution: true,
      actions: ['工作台', '查看探索记录', '重做'],
      links: {
        工作台: `/explorations/tasks/${REPORT_REQUEST_ID}`,
        查看探索记录: `/explorations/${report.exploration_id}`,
        重做: `/explorations/new?retry=${REPORT_REQUEST_ID}`,
      },
    },
    {
      requestId: DRAFT_REQUEST_ID,
      goal: DRAFT_GOAL,
      hasExecution: true,
      actions: ['工作台', '查看草稿', '重做'],
      links: {
        工作台: `/explorations/tasks/${DRAFT_REQUEST_ID}`,
        查看草稿: `/explorations/${draft.exploration_id}#task-draft`,
        重做: `/explorations/new?retry=${DRAFT_REQUEST_ID}`,
      },
    },
  ]

  for (const [width, height] of [
    [1440, 900],
    [1280, 800],
  ]) {
    await t.test(`${width}×${height} 任务列表与历史记录均无横向溢出`, async () => {
      await page.setViewportSize({ width, height })
      await page.goto(`${root}explorations`)
      const savedRow = page.getByRole('row').filter({
        has: page.locator(`a[href="/explorations/tasks/${SAVED_REQUEST_ID}"]`),
      })
      await savedRow.first().waitFor()

      const tasks = await inspectTable(page)
      assertNoHorizontalOverflow(tasks, `${width} 任务列表`)
      assert.equal(tasks.headers.length, 6, `${width} 任务列表列数`)
      for (const spec of taskRows) {
        const label = `${width} 任务 ${spec.requestId}`
        const row = findRow(tasks, spec.requestId)
        assertRowLayout(tasks, row, label, {
          goal: spec.goal,
          hasExecution: spec.hasExecution,
        })
        assertEqualsSet(
          row.actions.map((action) => action.text),
          spec.actions,
          `${label}: 操作入口`,
        )
        for (const [text, expected] of Object.entries(spec.links)) {
          const action = row.actions.find((item) => item.text === text)
          assert.ok(action, `${label}: 缺少操作「${text}」`)
          const url = new URL(action.href, root)
          assert.equal(
            `${url.pathname}${url.search}${url.hash}`,
            expected,
            `${label}: 操作「${text}」跳转目标`,
          )
        }
      }

      await page.getByText('探索记录', { exact: true }).click()
      await page.waitForURL((url) => url.searchParams.get('view') === 'history')
      const historyRow = page.getByRole('row').filter({
        has: page.locator(`a[href="/explorations/${history.exploration_id}"]`),
      })
      await historyRow.first().waitFor()

      const historyTable = await inspectTable(page)
      assertNoHorizontalOverflow(historyTable, `${width} 历史记录`)
      assert.equal(historyTable.headers.length, 7, `${width} 历史记录列数`)
      const historyInspect = historyTable.rows.find((row) =>
        row.actions.some((action) => action.href === `/explorations/${history.exploration_id}`),
      )
      assert.ok(historyInspect, `${width}: 未找到历史记录行`)
      assertRowLayout(historyTable, historyInspect, `${width} 历史记录`, {
        goal: HISTORY_GOAL,
        hasExecution: false,
      })
      const reviewAction = historyInspect.actions.find((action) => action.text === '复核')
      assert.ok(reviewAction, `${width}: 历史记录缺少复核操作`)
      assert.ok(
        reviewAction.left >= historyTable.containerRect.left - 1 &&
          reviewAction.right <= historyTable.containerRect.right + 1 &&
          reviewAction.right <= width,
        `${width}: 历史记录复核操作超出可视区`,
      )
    })
  }
})
