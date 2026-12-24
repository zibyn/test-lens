import assert from 'node:assert/strict'
import test from 'node:test'
import demo from '../../backend/tests/fixtures/assistant-outcomes.json' with { type: 'json' }
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { reasonLabel } from '../src/lib/run-status.ts'
import { serveFrontend } from './serve.mjs'

function batch(name) {
  return demo.imports.find((item) => item.name === name)
}

function importPayload(buildId, item) {
  return {
    system_id: demo.system.id,
    build_id: buildId,
    suite: { id: demo.suite.id, version: 1 },
    repeats: 1,
    selection: { kind: 'all' },
    source_label: item.source_label,
    observations: item.observations,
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

test('未知原因码回退原始码且不读取对象原型键', () => {
  assert.equal(reasonLabel('constructor'), 'constructor')
  assert.equal(reasonLabel('toString'), 'toString')
  assert.equal(reasonLabel('__proto__'), '__proto__')
  assert.equal(reasonLabel('ASSERTION_FAILED'), '检查未通过（ASSERTION_FAILED）')
})

test('内置环境显示为内置，运行详情使用代次与中文原因并保留原始码', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'run_display_labels',
    worker: true,
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/14',
    },
  })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)

  // 内置 sandbox 环境（created_ms = 0）不显示 1970 年；新建环境显示真实时间。
  await api.request('POST', '/api/v1/environments', {
    body: { id: 'label-env', name: '正常环境', adapter: 'sandbox', config: {} },
    expect: [201],
  })
  await page.goto(`${root}environments`)
  const sandboxRow = page.getByRole('row').filter({ hasText: /Sandbox/ }).first()
  await sandboxRow.waitFor()
  const sandboxTime = await sandboxRow.getByRole('cell').last().innerText()
  assert.equal(sandboxTime.trim(), '内置')
  assert.doesNotMatch(await sandboxRow.innerText(), /1970/)
  const normalRow = page.getByRole('row').filter({ hasText: 'label-env' }).first()
  await normalRow.waitFor()
  const normalTime = await normalRow.getByRole('cell').last().innerText()
  assert.match(normalTime, new RegExp(`${new Date().getFullYear()}年`))
  assert.doesNotMatch(normalTime, /1970/)

  // 导入受控运行，覆盖失败与缺证原因及对比定位。
  await api.createSystem(demo.system)
  const build = (await api.createBuild(demo.system.id, demo.build)).data
  await api.saveSuiteVersion(demo.suite.id, demo.suite.spec)
  const baselineObservations = batch('baseline').observations.map((obs) => ({
    ...obs,
    evidence: obs.evidence.map((ev, index) =>
      obs.row_id === 'ex-04-missing-window' && index === 0
        ? {
            ...ev,
            missing_reason: 'LOGIN_REQUIRED',
            missing_target: 'attachment',
          }
        : ev,
    ),
  }))
  const baseline = await api.importRun(
    importPayload(build.id, {
      source_label: batch('baseline').source_label,
      observations: baselineObservations,
    }),
    batch('baseline').idempotency_key,
  )
  const candidate = await api.importRun(
    importPayload(build.id, batch('candidate')),
    batch('candidate').idempotency_key,
  )

  await page.goto(`${root}runs/${baseline.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), /Epoch/)
  await page.getByRole('columnheader', { name: '执行尝试', exact: true }).first().waitFor()

  const failedRow = page.getByRole('row').filter({ hasText: 'ex-02-created-zero' }).first()
  await failedRow.waitFor()
  const failedRowText = await failedRow.innerText()
  assert.match(failedRowText, /失败/)
  assert.match(failedRowText, /检查未通过/)
  assert.match(failedRowText, /ASSERTION_FAILED/)
  assert.equal(
    await failedRow.getByRole('cell').last().getAttribute('title'),
    '检查未通过（ASSERTION_FAILED）',
  )

  const unknownRow = page.getByRole('row').filter({ hasText: 'ex-04-missing-window' }).first()
  const unknownRowText = await unknownRow.innerText()
  assert.match(unknownRowText, /无法判定/)
  assert.match(unknownRowText, /缺少事实/)
  assert.match(unknownRowText, /MISSING_FACT/)

  await unknownRow.click()
  await page.getByRole('heading', { name: '检查项', exact: true }).waitFor()
  const checksTable = page.getByRole('table').filter({
    has: page.getByRole('columnheader', { name: '检查项 ID' }),
  })
  await checksTable.getByText('缺少事实（MISSING_FACT）').first().waitFor()
  const expandedReason = page.locator('span').filter({ hasText: /^原因：/ }).first()
  await expandedReason.waitFor()
  const expandedText = await expandedReason.innerText()
  assert.match(expandedText, /缺少事实/)
  assert.match(expandedText, /MISSING_FACT/)
  await page.getByText('执行尝试 0').first().waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), /Epoch/)

  // 缺证原因是自由文本说明，即使文本恰好等于原因码也按原样显示。
  const evidenceTable = page
    .getByRole('table')
    .filter({ has: page.getByRole('columnheader', { name: '缺证原因' }) })
    .last()
  const missingRow = evidenceTable.getByRole('row').filter({ hasText: 'LOGIN_REQUIRED' }).first()
  await missingRow.waitFor()
  assert.equal(
    (await missingRow.getByRole('cell').last().innerText()).trim(),
    '附件缺失：LOGIN_REQUIRED',
  )

  // 未知原因码在界面上保留原始码，不改写为内置文案。
  const unknownObservations = batch('baseline').observations.map((obs) => ({
    ...obs,
    source_id: `unknown-${obs.source_id}`,
    execution_failed: obs.row_id === 'ex-01-created-once',
  }))
  const unknownRun = await api.importRun(
    importPayload(build.id, {
      source_label: '未知原因',
      observations: unknownObservations,
    }),
    'run-display-labels-unknown-01',
  )
  await page.goto(`${root}runs/${unknownRun.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  const unknownReasonRow = page.getByRole('row').filter({ hasText: 'ex-01-created-once' }).first()
  await unknownReasonRow.waitFor()
  assert.match(await unknownReasonRow.innerText(), /EXTERNAL_EXECUTION_FAILED/)
  assert.doesNotMatch(await unknownReasonRow.innerText(), /未知原因（EXTERNAL_EXECUTION_FAILED）/)

  // 对比定位表中的原因同样使用中文释义并保留原始码。
  await page.goto(`${root}runs/${candidate.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  await page.getByLabel('对照运行', { exact: true }).selectOption(baseline.id)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText('新增失败（1 个样例）', { exact: true }).waitFor()
  await page.getByRole('row', { name: /差异 assistant-outcomes\/ex-01-created-once/ }).click()
  await page.getByRole('columnheader', { name: '检查项', exact: true }).waitFor()
  const detailTable = page.getByRole('table').filter({
    has: page.getByRole('columnheader', { name: '检查项', exact: true }),
  })
  await detailTable.getByText('检查未通过（ASSERTION_FAILED）').first().waitFor()

  // 实时 sandbox 运行验证尝试/附件区域的代次中文显示。
  await api.createSystem({ id: 'label-live', name: '代次应用' })
  const brokenBuild = (await api.createBuild('label-live', { build: 'broken-build' })).data
  await api.saveSuiteVersion('label-live', {
    name: '代次样例',
    cases: [
      {
        id: 'epoch',
        name: '代次样例',
        rows: [{ id: 'row', values: { field: 'commit', min_length: 7 } }],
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
          { id: 'present', actual: 'facts.inspect.present', op: 'eq', expected: true, block: true },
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
  const liveRun = (
    await api.request('POST', '/api/v1/runs', {
      body: {
        system_id: 'label-live',
        build_id: brokenBuild.id,
        environment_id: 'sandbox',
        suite: { id: 'label-live', version: 1 },
        repeats: 1,
        selection: { kind: 'all' },
      },
      headers: { 'Idempotency-Key': 'run-display-labels-live-01' },
      expect: [202],
    })
  ).data
  await waitUntil(
    async () => (await api.getRun(liveRun.id)).state === 'FINISHED',
    '隔离 Worker 未在时限内完成运行',
  )

  await page.goto(`${root}runs/${liveRun.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), /Epoch/)
  const trialsTable = page.getByRole('table').filter({
    has: page.getByRole('columnheader', { name: '原因' }),
  })
  const liveRow = trialsTable.getByRole('row').filter({ hasText: 'epoch' }).first()
  await liveRow.waitFor()
  assert.match(await liveRow.innerText(), /检查未通过/)
  assert.match(await liveRow.innerText(), /ASSERTION_FAILED/)
  await liveRow.click()
  await page.getByRole('heading', { name: '检查项', exact: true }).waitFor()
  await page.getByText('执行尝试记录', { exact: true }).waitFor()
  await page.getByText('平台附件', { exact: true }).waitFor()
  assert.ok((await page.getByRole('columnheader', { name: '执行尝试', exact: true }).count()) >= 3)
  assert.ok((await page.getByText('执行尝试 1').count()) >= 3)
  assert.doesNotMatch(await page.locator('body').innerText(), /Epoch/)
})
