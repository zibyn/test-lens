import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import suite from '../../selftest/suite.json' with { type: 'json' }
import { serveFrontend } from './serve.mjs'

test('列表区分阻断与局部通过，返回保留筛选，可从历史版本运行', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'run_lists' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  page.setDefaultTimeout(5000)

  const id = 'test-lens'
  await api.createSystem({ id, name: 'Test Lens' })
  const { data: build } = await api.createBuild(id, { build: 'worktree' })
  const catalog = suite.cases.find(item => item.id === 'catalog')
  const pair = { case_id: catalog.id, row_id: catalog.rows[0].id }
  const spec = { name: catalog.name, cases: [catalog] }
  await api.saveSuiteVersion('catalog', spec)
  await api.saveSuiteVersion('catalog', spec, 1)

  async function record(selection, names) {
    const observations = []
    for (const name of names) {
      await api.request('PATCH', '/api/v1/systems/' + id, { body: { name } })
      await page.goto(root + 'systems/' + id)
      const title = await page.getByRole('heading', { level: 1, name, exact: true }).innerText()
      const history = page.getByRole('row').filter({ hasText: build.id })
      const version = await history.getByRole('cell').first().innerText()
      observations.push({
        ...pair, rep: observations.length + 1,
        evidence: [
          { source: 'system', step: 1, object: id, observed_at_ms: Date.now(), facts: { name: title } },
          { source: 'build', step: 2, object: id, observed_at_ms: Date.now(),
            facts: { id: build.id, version, matches: version === build.build } },
        ],
      })
    }
    return api.importRun({
      system_id: id, build_id: build.id, suite: { id: 'catalog', version: 1 },
      repeats: observations.length, source_label: 'browser-regression-run-list-test-lens',
      selection, observations,
    }, 'test-list-' + selection.kind)
  }
  const blocked = await record({ kind: 'all' }, ['Test Lens', ...Array(4).fill('Test Lens Preview')])
  const partial = await record({ kind: 'selected', pairs: [pair] }, Array(5).fill('Test Lens'))
  const row = run => page.getByRole('row').filter({ hasText: run.id.slice(0, 12) })
  await page.goto(root)
  for (const history of [false, true]) {
    if (history) {
      await page.getByRole('link', { name: '查看全部运行' }).click()
      await page.waitForURL((url) => url.pathname === '/runs')
      await page.getByText('运行列表', { exact: true }).waitFor()
      assert.ok(await row(blocked).evaluate(el => el.getBoundingClientRect().bottom < innerHeight))
    }
    assert.match(await row(blocked).innerText(), /阻断/)
    assert.match(await row(blocked).innerText(), /4\s*\/\s*5 失败/)
    assert.match(await row(partial).innerText(), /5\s*\/\s*5 通过/)
    assert.match(await row(partial).innerText(), /仍需全量测试/)
    assert.ok(await row(blocked).evaluate(el => {
      const box = el.closest('table').parentElement
      return box.scrollWidth <= box.clientWidth
    }))
  }
  await page.getByLabel('按状态筛选').selectOption('FINISHED')
  await row(blocked).getByRole('link').first().click()
  await page.getByRole('link', { name: '返回列表' }).click()
  assert.equal(await page.getByLabel('按状态筛选').inputValue(), 'FINISHED')
  await page.getByRole('link', { name: '测试集', exact: true }).click()
  await page.getByRole('link', { name: '版本历史' }).click()
  await page.getByRole('row').filter({ hasText: 'v1' }).getByRole('link', { name: '运行此版本' }).click()
  await page.getByRole('button', { name: '导出回归测试请求' }).waitFor()
  assert.equal(await page.getByLabel('测试集版本', { exact: true }).inputValue(), '1')
})

test('混合失败与缺证分开计数并提示修复与补证，旧响应不显示假零', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'run_mixed_gaps' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)

  await api.createSystem({ id: 'mixed-ui', name: '混合结果' })
  const build = (await api.createBuild('mixed-ui', { build: 'v1' })).data
  const mixedSpec = (block) => ({
    name: '混合失败与缺证',
    cases: [
      {
        id: 'history-ui',
        name: '混合失败与缺证',
        rows: [{ id: 'ok', values: { before: 0, after: 1 } }],
        sources: { before: { count: 'int' }, after: { count: 'int' } },
        checks: [
          {
            id: 'before_empty',
            actual: 'facts.before.count',
            op: 'eq',
            expected: { $: 'row.before' },
            block,
          },
          {
            id: 'after_published',
            actual: 'facts.after.count',
            op: 'eq',
            expected: { $: 'row.after' },
            block: true,
          },
        ],
      },
    ],
  })
  await api.saveSuiteVersion('history-ui', mixedSpec(false))
  await api.saveSuiteVersion('blocked-ui', mixedSpec(true))
  const mixedPayload = (suiteId, label) => ({
    system_id: 'mixed-ui',
    build_id: build.id,
    suite: { id: suiteId, version: 1 },
    repeats: 1,
    selection: { kind: 'all' },
    source_label: label,
    observations: [
      {
        case_id: 'history-ui',
        row_id: 'ok',
        rep: 1,
        evidence: [
          {
            source: 'before',
            step: 1,
            object: 'suite-1',
            observed_at_ms: Date.now(),
            facts: { count: 1 },
          },
        ],
      },
    ],
  })
  const mixed = await api.importRun(
    mixedPayload('history-ui', 'mixed-ui'),
    'mixed-ui-import-01',
  )
  const blockedMixed = await api.importRun(
    mixedPayload('blocked-ui', 'blocked-ui'),
    'blocked-ui-import-01',
  )

  await page.goto(root)
  const row = page.getByRole('row').filter({ hasText: mixed.id.slice(0, 12) })
  await row.waitFor()
  const listText = await row.innerText()
  assert.match(listText, /失败 1 次/)
  assert.match(listText, /无法判定 0 次/)
  assert.match(listText, /缺证检查 1 项/)
  assert.match(listText, /下一步：修复失败项并补充缺证/)
  const blockedRow = page.getByRole('row').filter({ hasText: blockedMixed.id.slice(0, 12) })
  await blockedRow.waitFor()
  const blockedListText = await blockedRow.innerText()
  assert.match(blockedListText, /关键项阻断/)
  assert.match(blockedListText, /失败 1 次/)
  assert.match(blockedListText, /缺证检查 1 项/)
  assert.match(blockedListText, /修复失败项并补充缺证/)

  await row.getByRole('link').first().click()
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  const summaryText = await page
    .locator('div')
    .filter({ hasText: /^本次结果摘要/ })
    .first()
    .innerText()
  assert.match(summaryText, /失败：1 次（关键项阻断 0 次）/)
  assert.match(summaryText, /无法判定：0 次/)
  assert.match(summaryText, /缺证检查：1 项/)
  assert.match(summaryText, /下一步：修复失败项并补充缺证/)
  await page.getByText('存在缺证检查项', { exact: true }).waitFor()
  const trialRow = page
    .getByRole('row')
    .filter({ hasText: 'history-ui' })
    .filter({ hasText: 'ok' })
    .first()
  await trialRow.waitFor()
  await trialRow.click()
  await page.getByRole('heading', { name: '检查项', exact: true }).waitFor()
  assert.match(await trialRow.innerText(), /失败/)
  assert.match(await page.getByText('缺证检查项：1 项', { exact: true }).first().innerText(), /1/)
  const checksTable = page
    .getByRole('table')
    .filter({ has: page.getByRole('columnheader', { name: '检查项 ID' }) })
    .last()
  const missingCheckRow = checksTable.getByRole('row').filter({ hasText: 'after_published' })
  await missingCheckRow.waitFor()
  assert.match(await missingCheckRow.innerText(), /无法判定/)
  assert.match(await missingCheckRow.innerText(), /缺证检查项，请先补证/)

  for (const run of [mixed, blockedMixed]) {
    for (const kind of ['test', 'analysis']) {
      const report = await api.getReport(run.id, kind)
      assert.match(report, /失败 1 次，无法判定 0 次，缺证检查 1 项/)
      assert.match(report, /修复/)
      assert.match(report, /补充|恢复缺失/)
      assert.match(report, /`history-ui` \/ `ok`#`1`/)
      assert.match(report, /`after_published`/)
    }
  }

  await page.goto(`${root}runs/${blockedMixed.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  const blockedSummaryText = await page
    .locator('div')
    .filter({ hasText: /^本次结果摘要/ })
    .first()
    .innerText()
  assert.match(blockedSummaryText, /失败：1 次（关键项阻断 1 次）/)
  assert.match(blockedSummaryText, /无法判定：0 次/)
  assert.match(blockedSummaryText, /缺证检查：1 项/)
  assert.match(blockedSummaryText, /下一步：修复失败项并补充缺证/)

  const oldPage = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  oldPage.setDefaultTimeout(15_000)
  oldPage.setDefaultNavigationTimeout(15_000)
  await oldPage.route('**/api/v1/runs**', async (route) => {
    const url = new URL(route.request().url())
    const response = await route.fetch()
    if (url.pathname === '/api/v1/runs' || url.pathname.endsWith('/summary')) {
      const body = await response.json()
      if (Array.isArray(body.items)) {
        for (const item of body.items) {
          if (item.outcome) delete item.outcome.unknown_checks
        }
      }
      delete body.unknown_checks
      await route.fulfill({ response, json: body })
    } else {
      await route.fulfill({ response })
    }
  })
  await oldPage.goto(root)
  const oldRow = oldPage.getByRole('row').filter({ hasText: mixed.id.slice(0, 12) })
  await oldRow.waitFor()
  assert.doesNotMatch(await oldRow.innerText(), /缺证检查/)
  await oldPage.goto(`${root}runs/${mixed.id}`)
  await oldPage.getByText('本次结果摘要', { exact: true }).waitFor()
  const oldSummaryText = await oldPage
    .locator('div')
    .filter({ hasText: /^本次结果摘要/ })
    .first()
    .innerText()
  assert.doesNotMatch(oldSummaryText, /缺证检查/)
})
