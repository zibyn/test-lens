import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { loadHistorySamples } from '../../runner/lib/history-samples.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'

test('探索发布的版本通过导入评测提交只读回归，系统更名后可复测失败行', async (t) => {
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
  await page.getByText('还没有测试运行', { exact: true }).waitFor()
  assert.equal(await page.getByText(/selftest\/run\.mjs/).count(), 0)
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
  await page.getByLabel('测试集名称').waitFor()
  await page
    .getByRole('radio', { name: '外部事实来源（项目脚本 / CI 导入）', exact: true })
    .click()
  assert.equal(await page.getByLabel('测试集 ID').count(), 0)
  await page.getByRole('button', { name: '编辑检查项 1', exact: true }).click()
  await page.getByLabel('用例 1 检查项 1 读取值').selectOption('facts.system.name')
  await page.getByLabel('用例 1 检查项 1 预期值').fill('Test Lens')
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
  const publishedCase = version.spec.cases[0]
  const publishedRow = publishedCase.rows[0]
  const browserTargetRequests = []
  page.on('request', (request) => {
    try {
      if (new URL(request.url()).pathname.startsWith('/api/v1/browser-targets')) {
        browserTargetRequests.push(request.url())
      }
    } catch {
      // Ignore non-URL internal requests.
    }
  })

  // 探索发布的外部来源版本只提供导入，单条入口锁定样例并明确局部范围。
  const picker = page.locator('section[aria-label="测这一条或导入这一条"]')
  await picker.getByText('外部来源', { exact: true }).waitFor()
  assert.equal(await picker.getByRole('link', { name: '运行这一条' }).count(), 0)
  const sampleImport = picker.getByRole('link', { name: '导入这一条' })
  const sampleImportHref = await sampleImport.getAttribute('href')
  assert.match(sampleImportHref, /^\/runs\/import\?/)
  assert.match(sampleImportHref, new RegExp(`suiteId=${suiteId}`))
  assert.match(sampleImportHref, /suiteVersion=1/)
  assert.match(sampleImportHref, /selectionKind=selected/)
  assert.match(sampleImportHref, new RegExp(`caseId=${publishedCase.id}`))
  assert.match(sampleImportHref, new RegExp(`rowId=${publishedRow.id}`))
  assert.match(sampleImportHref, /repeats=1/)
  const fullImportLink = page.getByRole('link', { name: '前往导入评测' })
  assert.match(await fullImportLink.getAttribute('href'), /\/runs\/import\?/)
  assert.match(await fullImportLink.getAttribute('href'), new RegExp(`suiteId=${suiteId}`))
  assert.match(await fullImportLink.getAttribute('href'), /suiteVersion=1/)
  assert.equal(await page.getByRole('link', { name: '运行这一条' }).count(), 0)
  await api.saveSuiteVersion(suiteId, version.spec, 1)

  function observationsFor(spec, expectedName) {
    const observations = []
    for (const testCase of spec.cases) {
      for (const row of testCase.rows) {
        const facts = {}
        for (const [source, fields] of Object.entries(testCase.sources ?? {})) {
          facts[source] = {}
          for (const [field, type] of Object.entries(fields)) {
            if (source === 'system' && field === 'name') facts[source][field] = expectedName
            else if (type === 'bool') facts[source][field] = true
            else if (type === 'int' || type === 'number') facts[source][field] = 1
            else if (type === 'json') facts[source][field] = {}
            else facts[source][field] = expectedName
          }
        }
        for (const check of testCase.checks) {
          const match = /^facts\.([^.]+)\.(.+)$/.exec(check.actual)
          if (!match) continue
          const [, source, field] = match
          if (source === 'system' && field === 'name') continue
          let expected = check.expected
          if (expected && typeof expected === 'object' && '$' in expected) {
            const key = String(expected.$).replace(/^row\./, '')
            expected = row.values?.[key]
          }
          facts[source] ??= {}
          facts[source][field] = expected
        }
        const evidence = Object.entries(facts).map(([source, sourceFacts], index) => ({
          source,
          step: index + 1,
          object: expectedName,
          observed_at_ms: Date.now(),
          facts: sourceFacts,
        }))
        observations.push({ case_id: testCase.id, row_id: row.id, rep: 1, evidence })
      }
    }
    return observations
  }

  let sequence = 0
  async function run(expectedName, verdict, { suiteVersion = 1, selection = { kind: 'all' } } = {}) {
    const { data: target } = await api.getSuiteVersion(suiteId, suiteVersion)
    const planned = new Set(
      selection.kind === 'selected'
        ? selection.pairs.map((pair) => `${pair.case_id}/${pair.row_id}`)
        : [],
    )
    const observations = observationsFor(target.spec, expectedName).filter(
      (item) =>
        selection.kind !== 'selected' ||
        planned.has(`${item.case_id}/${item.row_id}`),
    )
    sequence += 1
    const created = await api.importRun(
      {
        system_id: 'test-lens',
        build_id: build.id,
        suite: { id: suiteId, version: suiteVersion },
        repeats: 1,
        selection,
        source_label: `workbench-${sequence}`,
        observations,
      },
      `workbench-import-${sequence}`,
    )
    const [trial] = (await api.listTrials(created.id)).items
    const detail = await api.getTrial(trial.id)
    assert.equal(detail.result.facts.system.name, expectedName)
    assert.equal(detail.trial.verdict, verdict)
    return created.id
  }

  const baseline = await run('Test Lens', 'PASS')
  const differentVersion = await run('Test Lens', 'PASS', { suiteVersion: 2 })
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
  const failed = await run('Test Lens Preview', 'FAIL')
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
  const [task] = version.spec.cases
  const pair = { case_id: task.id, row_id: task.rows[0].id }
  const retestLink = page.getByRole('link', { name: '前往导入评测复测' })
  await retestLink.waitFor()
  const retestHref = await retestLink.getAttribute('href')
  assert.match(retestHref, new RegExp(`caseId=${pair.case_id}`))
  assert.match(retestHref, new RegExp(`rowId=${pair.row_id}`))
  assert.match(retestHref, /selectionKind=selected/)
  await api.request('PATCH', '/api/v1/systems/test-lens', { body: { name: 'Test Lens' } })
  const partial = await run('Test Lens', 'PASS', {
    selection: { kind: 'selected', pairs: [pair] },
  })
  await page.goto(root + 'runs/' + partial)
  await page.getByText('单次结论').locator('..').getByText('当前范围通过').waitFor()
  await page.getByText(/指定样例属于局部范围/).waitFor()
  await choices.selectOption(failed)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText('对比结论').locator('..').getByText('依据不完整').waitFor()
  await page.getByRole('button', { name: '查看样例测试 ' + trial.id }).click()
  await page.getByRole('cell', { name: 'Test Lens Preview', exact: true }).first().waitFor()

  // 探索发布的外部来源单条入口：显式提交后才产生一条局部导入，不调用被测对象、不自动关联问题。
  browserTargetRequests.length = 0
  const runsBefore = (await api.request('GET', '/api/v1/runs')).data.total
  await page.goto(root + sampleImportHref)
  await page.waitForURL(/\/runs\/import\?/)
  const importUrl = new URL(page.url())
  assert.equal(importUrl.searchParams.get('suiteId'), suiteId)
  assert.equal(importUrl.searchParams.get('suiteVersion'), '1')
  assert.equal(importUrl.searchParams.get('selectionKind'), 'selected')
  assert.equal(importUrl.searchParams.get('caseId'), publishedCase.id)
  assert.equal(importUrl.searchParams.get('rowId'), publishedRow.id)
  assert.equal(importUrl.searchParams.get('repeats'), '1')
  await page.getByText('单条导入预填（局部范围）', { exact: true }).waitFor()
  assert.equal((await api.request('GET', '/api/v1/runs')).data.total, runsBefore)
  await page.getByLabel('被测对象', { exact: true }).selectOption('test-lens')
  await page.getByLabel('被测版本', { exact: true }).selectOption(build.id)
  await page.getByLabel('来源标识', { exact: true }).fill('single-sample-import')
  const jsonMode = page.getByRole('radio', { name: 'JSON 数组', exact: true })
  if (await jsonMode.count()) await jsonMode.click()
  await page
    .getByLabel('观测记录 JSON 数组（必选）', { exact: true })
    .fill(JSON.stringify(observationsFor(version.spec, 'Test Lens')))
  const preview = page.locator('section[aria-label="提交前核对"]')
  await preview.filter({ hasText: '指定样例（局部范围' }).waitFor()
  const previewText = await preview.innerText()
  assert.match(previewText, new RegExp(`${publishedCase.id}/${publishedRow.id}`))
  assert.match(previewText, /样例数\s*1 个样例/)
  assert.match(previewText, /计划次数\s*1 次/)
  assert.match(previewText, /不调用被测对象/)
  assert.match(previewText, /不自动关联测试问题/)
  assert.equal((await api.request('GET', '/api/v1/runs')).data.total, runsBefore)
  await page.getByRole('button', { name: '开始导入', exact: true }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  const singleImportRunId = page.url().split('/').pop()
  const singleImportRun = await api.getRun(singleImportRunId)
  assert.deepEqual(singleImportRun.selection, {
    kind: 'selected',
    pairs: [{ case_id: publishedCase.id, row_id: publishedRow.id }],
  })
  assert.equal(singleImportRun.repeats, 1)
  assert.equal(singleImportRun.expected, 1)
  const singleImportTrials = await api.listTrials(singleImportRunId)
  assert.deepEqual(
    singleImportTrials.items.map((trial) => [trial.row_id, trial.verdict]),
    [[publishedRow.id, 'PASS']],
  )
  await page.getByText(/指定样例属于局部范围/).waitFor()
  assert.equal((await api.request('GET', '/api/v1/findings')).data.total, 0)
  assert.deepEqual(browserTargetRequests, [])
})
