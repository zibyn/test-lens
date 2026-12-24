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
