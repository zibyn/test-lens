import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { loadHistorySamples } from '../../runner/lib/history-samples.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { runRegression } from '../../runner/lib/regression.js'
import { regressionRequest } from '../src/lib/regression.ts'
import { serveFrontend } from './serve.mjs'

const script = 'selftest/regression.mjs'

test('授权动作或设置测试数据路径时，必须同时提供同源的重置和清理路径', () => {
  const form = new FormData()
  form.set('target', 'http://localhost:5173/systems/test-lens')
  form.set('script', script)
  const task = {
    system_id: 'test-lens',
    build_id: 'current',
    suite: { id: 'system-name', version: 1 },
    repeats: 1,
    selection: { kind: 'all' },
  }

  form.set('reset', '/reset')
  assert.ok(regressionRequest(form, task).error)
  form.delete('reset')
  form.set('grants', 'rename')
  assert.ok(regressionRequest(form, task).error)
  form.set('reset', '/reset')
  form.set('cleanup', 'http://localhost:8010/cleanup')
  assert.ok(regressionRequest(form, task).error)
  form.set('cleanup', '/cleanup')
  const { request } = regressionRequest(form, task)
  const { request: second } = regressionRequest(form, task)
  assert.equal(request.target.reset_url, 'http://localhost:5173/reset')
  assert.equal(request.target.cleanup_url, 'http://localhost:5173/cleanup')
  assert.deepEqual(request.policy.authorized_grants, ['rename'])
  assert.match(request.idempotency_key, /^regression-[0-9a-f]{32}$/)
  assert.notEqual(request.idempotency_key, second.idempotency_key)
})

test('探索发布的版本可执行只读回归，系统更名后能导出失败行并复测', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'workbench',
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
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(root)
  const command = `node selftest/run.mjs --url ${new URL(root).origin} --build local`
  await page.getByText(command, { exact: true }).waitFor()
  const url = root + 'systems/test-lens'
  await api.createSystem({ id: 'test-lens', name: 'Test Lens' })
  const { data: build } = await api.createBuild('test-lens', { build: 'candidate' })
  await page.goto(url)
  const name = await page.getByRole('heading', { name: 'Test Lens', exact: true }).innerText()
  const step = { source: 'system', step: 1, object: 'test-lens', observed_at_ms: Date.now() }
  const observation = {
    source: 'ui',
    step: 2,
    object: '/systems/test-lens',
    observed_at_ms: Date.now(),
    facts: { ok: true, action: 'read', text: 'Test Lens' },
  }
  const exploration = await loadHistorySamples({
    databaseUrl: platform.databaseUrl,
    url,
    goal: '确认被测系统名称为 Test Lens',
    stop_reason: 'GOAL_REACHED',
    steps: [{ ...step, facts: { name } }, observation],
    missing_evidence: [],
  })

  await page.goto(root + 'explorations/' + exploration.exploration_id)
  await page.locator('#review-reason').fill('系统详情页显示登记的系统名称')
  await page.getByRole('button', { name: '确认并生成草稿' }).click()
  await page.locator('#draft-binding').click()
  assert.equal(await page.locator('#draft-suiteId').count(), 0)
  await page.getByLabel('检查项 1 事实字段').selectOption('facts.system.name')
  await page.getByLabel('检查项 1 预期值').fill('Test Lens')
  await page.getByRole('button', { name: '发布测试集版本' }).click()
  await page.getByText('测试集版本已发布', { exact: true }).waitFor()
  const suitesResponse = await api.request('GET', '/api/v1/suites')
  const suite = suitesResponse.data.items.find(
    (item) => item.name === '确认被测系统名称为 Test Lens',
  )
  assert.ok(suite, '发布后应生成测试集')
  assert.match(suite.id, /^suite_[0-9a-f]{16}$/)
  const suiteId = suite.id
  const { data: version } = await api.getSuiteVersion(suiteId, 1)
  await api.saveSuiteVersion(suiteId, version.spec, 1)
  await page.getByRole('link', { name: '开始测试' }).last().click()

  async function download(label) {
    await page.getByLabel('授权目标网址').fill(url)
    await page.getByLabel('项目脚本').fill(script)
    const pending = page.waitForEvent('download')
    await page.getByRole('button', { name: label, exact: true }).click()
    const file = await pending
    const request = JSON.parse(await readFile(await file.path(), 'utf8'))
    assert.equal(request.approved_task.build_id, build.id)
    assert.equal(request.approved_task.suite_id, suiteId)
    assert.equal(request.approved_task.suite_version, 1)
    assert.equal('reset_url' in request.target, false)
    assert.equal('cleanup_url' in request.target, false)
    assert.deepEqual(request.policy.authorized_grants, [])
    assert.match(request.idempotency_key, /^regression-[0-9a-f]{32}$/)
    return request
  }
  const newKey = () => `regression-${randomUUID().replaceAll('-', '')}`
  async function run(request, expectedName, verdict) {
    const result = await runRegression(request, { platform: api, browser })
    assert.equal(result.status, 'completed', result.platform_error || result.reps[0].error?.message)
    const [trial] = result.platform_readback.trials
    assert.equal(trial.result.facts.system.name, expectedName)
    assert.equal(trial.verdict, verdict)
    return result.run_id
  }

  const request = await download('导出回归测试请求')
  assert.deepEqual(request.selection, { kind: 'all' })
  const baseline = await run(request, 'Test Lens', 'PASS')
  const runsBeforeReplay = (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })).data.total
  const replayed = await runRegression(request, { platform: api, browser })
  assert.equal(replayed.run_id, baseline)
  assert.equal(replayed.status, 'completed')
  assert.equal((await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })).data.total, runsBeforeReplay)
  const differentVersion = await run(
    {
      ...request,
      idempotency_key: newKey(),
      approved_task: { ...request.approved_task, suite_version: 2 },
    },
    'Test Lens',
    'PASS',
  )
  await page.route('**/gate-decision', (route) => route.abort('connectionfailed'), { times: 1 })
  await page.goto(root + 'runs/' + baseline)
  await page.getByText('按用例统计', { exact: true }).waitFor()
  const gateError = page.getByRole('alert').filter({ hasText: '单次结论获取失败' })
  await gateError.getByRole('button', { name: '重试' }).click({ timeout: 4000 })
  await page.getByText('单次结论').locator('..').getByText('当前范围通过').waitFor()
  await page.getByText('暂无可对比的对照运行', { exact: true }).waitFor()
  await page.getByText(/查看不可对比的运行/).click()
  await page.getByText(/测试集版本不一致/).waitFor()

  await api.request('PATCH', '/api/v1/systems/test-lens', { body: { name: 'Test Lens Preview' } })
  const failed = await run({ ...request, idempotency_key: newKey() }, 'Test Lens Preview', 'FAIL')
  const baselineList = (url) => url.searchParams.get('baseline_for') === failed
  await page.route(baselineList, (route) => route.abort('connectionfailed'), { times: 1 })
  await page.goto(root + 'runs/' + failed)
  const baselineError = page.getByRole('alert').filter({ hasText: '对照运行加载失败' })
  await baselineError.waitFor()
  await page.route(baselineList, (route) => {
    const singleRunPage = new URL(route.request().url())
    singleRunPage.searchParams.set('limit', '1')
    return route.continue({ url: singleRunPage.href })
  })
  await baselineError.getByRole('button', { name: '重试' }).click()
  await page.getByRole('button', { name: '加载更早的运行' }).click()
  const choices = page.getByLabel('对照运行', { exact: true })
  await choices.selectOption(baseline)
  assert.equal(await choices.locator(`option[value="${differentVersion}"]`).count(), 0)
  await page.getByRole('button', { name: '计算对比' }).click()
  const [trial] = (await api.listTrials(failed)).items
  await page.getByRole('button', { name: '查看样例测试 ' + trial.id }).click()
  await page.getByText('观测证据', { exact: true }).waitFor()
  await page.getByRole('cell', { name: 'Test Lens Preview', exact: true }).first().waitFor()
  const retest = await download('导出复测请求')
  assert.notEqual(retest.idempotency_key, request.idempotency_key)
  const [task] = version.spec.cases
  const pair = { case_id: task.id, row_id: task.rows[0].id }
  assert.deepEqual(retest.selection, { kind: 'selected', pairs: [pair] })
  await api.request('PATCH', '/api/v1/systems/test-lens', { body: { name: 'Test Lens' } })
  const partial = await run(retest, 'Test Lens', 'PASS')
  await page.goto(root + 'runs/' + partial)
  await page.getByText('单次结论').locator('..').getByText('当前范围通过').waitFor()
  await page.getByText(/指定样例属于局部范围/).waitFor()
  await choices.selectOption(failed)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText('对比结论').locator('..').getByText('依据不完整').waitFor()
  await page.getByRole('button', { name: '查看样例测试 ' + trial.id }).click()
  await page.getByRole('cell', { name: 'Test Lens Preview', exact: true }).first().waitFor()
})
