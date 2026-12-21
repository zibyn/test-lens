import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createServer } from 'vite'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { validateRegressionRequest } from '../../runner/lib/regression.js'

test('探索发布的版本可以直接导出回归请求，单行复测保留选定范围', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'workbench' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await createServer({
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': platform.baseUrl } },
  })
  t.after(() => server.close())
  await server.listen()
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const url = 'http://127.0.0.1:4310/orders'
  await api.createSystem({ id: 'shop', name: '退款示例' })
  const { data: build } = await api.createBuild('shop', { build: 'candidate' })
  const step = { source: 'before', step: 1, object: 'ord1', observed_at_ms: Date.now() }
  const exploration = await api.submitExploration({
    url, goal: '审批前不应放款', stop_reason: 'GOAL_REACHED',
    steps: [{ ...step, facts: { issued_count: 0 } }],
  }, 'check-exploration')

  await page.goto(root + 'explorations/' + exploration.id)
  await page.locator('#review-reason').fill('确认审批前的放款次数约束')
  await page.getByRole('button', { name: '确认并生成草稿' }).click()
  await page.locator('#draft-binding').click()
  await page.locator('#draft-suiteId').fill('refund')
  await page.getByLabel('验收条件 1 事实字段').selectOption('facts.before.issued_count')
  await page.getByLabel('验收条件 1 预期类型').selectOption('int')
  await page.getByLabel('验收条件 1 预期值').fill('0')
  await page.getByRole('button', { name: '发布任务版本' }).click()
  await page.getByText('任务版本已发布', { exact: true }).waitFor()
  const { data: version } = await api.getSuiteVersion('refund', 1)
  await api.saveSuiteVersion('refund', version.spec, 1)
  await page.getByRole('link', { name: '运行回归' }).last().click()

  async function download(name) {
    await page.getByLabel('授权目标网址').fill(url)
    await page.getByLabel('项目脚本').fill('examples/refund-regression.js')
    const pending = page.waitForEvent('download')
    await page.getByRole('button', { name, exact: true }).click()
    const file = await pending
    const request = JSON.parse(await readFile(await file.path(), 'utf8'))
    validateRegressionRequest(request)
    assert.equal(request.approved_task.build_id, build.id)
    assert.equal(request.approved_task.suite_id, 'refund')
    assert.equal(request.approved_task.suite_version, 1)
    return request.selection
  }
  assert.deepEqual(await download('导出回归请求'), { kind: 'all' })
  const [task] = version.spec.cases
  const pair = { case_id: task.id, row_id: task.rows[0].id }
  async function submit(count) {
    return api.importRun({
      system_id: 'shop', build_id: build.id, suite: { id: 'refund', version: 1 },
      repeats: 1, selection: { kind: 'all' }, source_label: 'audit',
      observations: [{ ...pair, rep: 1, evidence: [{ ...step, facts: { issued_count: count } }] }],
    }, 'check-run-' + count)
  }
  const baseline = await submit(0)
  const failed = await submit(1)
  await page.goto(root + 'runs/' + failed.id)
  await page.locator('#baseline-run').selectOption(baseline.id)
  await page.getByRole('button', { name: '计算对比' }).click()
  assert.deepEqual(await download('导出复测请求'), { kind: 'selected', pairs: [pair] })
})
