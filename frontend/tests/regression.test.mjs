import assert from 'node:assert/strict'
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
  assert.equal(request.target.reset_url, 'http://localhost:5173/reset')
  assert.equal(request.target.cleanup_url, 'http://localhost:5173/cleanup')
  assert.deepEqual(request.policy.authorized_grants, ['rename'])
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
  await page.locator('#draft-suiteId').fill('system-name')
  await page.getByLabel('验收条件 1 事实字段').selectOption('facts.system.name')
  await page.getByLabel('验收条件 1 预期值').fill('Test Lens')
  await page.getByRole('button', { name: '发布任务版本' }).click()
  await page.getByText('任务版本已发布', { exact: true }).waitFor()
  const { data: version } = await api.getSuiteVersion('system-name', 1)
  await api.saveSuiteVersion('system-name', version.spec, 1)
  await page.getByRole('link', { name: '运行回归' }).last().click()

  async function download(label) {
    await page.getByLabel('授权目标网址').fill(url)
    await page.getByLabel('项目脚本').fill(script)
    const pending = page.waitForEvent('download')
    await page.getByRole('button', { name: label, exact: true }).click()
    const file = await pending
    const request = JSON.parse(await readFile(await file.path(), 'utf8'))
    assert.equal(request.approved_task.build_id, build.id)
    assert.equal(request.approved_task.suite_id, 'system-name')
    assert.equal(request.approved_task.suite_version, 1)
    assert.equal('reset_url' in request.target, false)
    assert.equal('cleanup_url' in request.target, false)
    assert.deepEqual(request.policy.authorized_grants, [])
    return request
  }
  async function run(request, expectedName, verdict) {
    const result = await runRegression(request, { platform: api, browser })
    assert.equal(result.status, 'completed', result.platform_error || result.reps[0].error?.message)
    const [trial] = result.platform_readback.trials
    assert.equal(trial.result.facts.system.name, expectedName)
    assert.equal(trial.verdict, verdict)
    return result.run_id
  }

  const request = await download('导出回归请求')
  assert.deepEqual(request.selection, { kind: 'all' })
  const baseline = await run(request, 'Test Lens', 'PASS')
  const differentVersion = await run(
    { ...request, approved_task: { ...request.approved_task, suite_version: 2 } },
    'Test Lens',
    'PASS',
  )
  await page.route('**/gate-decision', (route) => route.abort('connectionfailed'), { times: 1 })
  await page.goto(root + 'runs/' + baseline)
  await page.getByText('按用例统计', { exact: true }).waitFor()
  const gateError = page.getByRole('alert').filter({ hasText: '门禁结论获取失败' })
  await gateError.getByRole('button', { name: '重试' }).click({ timeout: 4000 })
  await page.getByText('本次封存结论（单次报告）').locator('..').getByText('通过').waitFor()
  await page.getByText('暂无可比较的基线', { exact: true }).waitFor()
  await page.getByText(/查看不可比较的运行/).click()
  await page.getByText(/任务版本不一致/).waitFor()

  await api.request('PATCH', '/api/v1/systems/test-lens', { body: { name: 'Test Lens Preview' } })
  const failed = await run(request, 'Test Lens Preview', 'FAIL')
  const baselineList = (url) => url.searchParams.get('baseline_for') === failed
  await page.route(baselineList, (route) => route.abort('connectionfailed'), { times: 1 })
  await page.goto(root + 'runs/' + failed)
  const baselineError = page.getByRole('alert').filter({ hasText: '基线运行加载失败' })
  await baselineError.waitFor()
  await page.route(baselineList, (route) => {
    const singleRunPage = new URL(route.request().url())
    singleRunPage.searchParams.set('limit', '1')
    return route.continue({ url: singleRunPage.href })
  })
  await baselineError.getByRole('button', { name: '重试' }).click()
  await page.getByRole('button', { name: '加载更早的运行' }).click()
  const choices = page.getByLabel('基线运行', { exact: true })
  await choices.selectOption(baseline)
  assert.equal(await choices.locator(`option[value="${differentVersion}"]`).count(), 0)
  await page.getByRole('button', { name: '计算对比' }).click()
  const [trial] = (await api.listTrials(failed)).items
  await page.getByRole('button', { name: '查看试验 ' + trial.id }).click()
  await page.getByText('观测证据', { exact: true }).waitFor()
  await page.getByRole('cell', { name: 'Test Lens Preview', exact: true }).first().waitFor()
  const retest = await download('导出复测请求')
  const [task] = version.spec.cases
  const pair = { case_id: task.id, row_id: task.rows[0].id }
  assert.deepEqual(retest.selection, { kind: 'selected', pairs: [pair] })
  await api.request('PATCH', '/api/v1/systems/test-lens', { body: { name: 'Test Lens' } })
  const partial = await run(retest, 'Test Lens', 'PASS')
  await page.goto(root + 'runs/' + partial)
  await page.getByText('本次封存结论（单次报告）').locator('..').getByText('通过').waitFor()
  await page.getByText(/局部复测通过后仍需全量回归/).waitFor()
  await choices.selectOption(failed)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText('基线对比结论（对照基线）').locator('..').getByText('不完整').waitFor()
  await page.getByRole('button', { name: '查看试验 ' + trial.id }).click()
  await page.getByRole('cell', { name: 'Test Lens Preview', exact: true }).first().waitFor()
})
