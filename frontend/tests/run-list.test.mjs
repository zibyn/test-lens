import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import suite from '../../selftest/suite.json' with { type: 'json' }
import { browserHealthTemplateSpec } from '../src/lib/browser-health-template.ts'
import * as runStatus from '../src/lib/run-status.ts'
import { serveFrontend } from './serve.mjs'

async function waitUntil(check, message, timeoutMs = 15_000) {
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

test('提交前范围计算：三条样例按失败样例去重并区分全量与指定样例', () => {
  const rows = [
    { caseId: 'summary', rowId: 'pass' },
    { caseId: 'summary', rowId: 'fail' },
    { caseId: 'summary', rowId: 'unknown' },
  ]
  const failed = runStatus.summarizeRunScope({
    rows,
    selectionKind: 'failed',
    failedPairs: [
      { case_id: 'summary', row_id: 'fail' },
      { case_id: 'summary', row_id: 'fail' },
      { case_id: 'summary', row_id: 'stale-row' },
    ],
    repeats: 2,
  })
  assert.equal(failed.rowCount, 1)
  assert.equal(failed.plannedCount, 2)
  assert.deepEqual(failed.pairs, [{ case_id: 'summary', row_id: 'fail' }])

  const all = runStatus.summarizeRunScope({
    rows,
    selectionKind: 'all',
    repeats: 2,
  })
  const selected = runStatus.summarizeRunScope({
    rows,
    selectionKind: 'selected',
    selectionKeys: ['summary/pass', 'summary/fail', 'summary/unknown', 'summary/fail'],
    repeats: 2,
  })
  assert.equal(all.rowCount, 3)
  assert.equal(selected.rowCount, 3)
  assert.equal(all.plannedCount, 6)
  assert.equal(selected.plannedCount, 6)
  assert.equal(all.scopeLabel, '全量测试')
  assert.equal(selected.scopeLabel, '指定样例')
  assert.notEqual(all.scopeLabel, selected.scopeLabel)
  assert.match(selected.scopeNote, /局部/)

  const stale = runStatus.summarizeRunScope({
    rows,
    selectionKind: 'selected',
    selectionKeys: ['summary/pass', 'summary/missing', 'summary/missing'],
    repeats: 1,
  })
  assert.equal(stale.rowCount, 1)
  assert.deepEqual(stale.staleKeys, ['summary/missing'])
})

test('提交前选择解析：失效预选与未加载完整分页不悄悄切到首项', () => {
  const items = [
    { id: 'first', name: '第一项' },
    { id: 'second', name: '第二项' },
  ]
  const invalid = runStatus.resolveOptionSelection({
    selectedId: 'missing',
    items,
    total: 2,
  })
  assert.equal(invalid.status, 'invalid')
  assert.equal(invalid.value, '')
  assert.equal(invalid.item, null)

  const incomplete = runStatus.resolveOptionSelection({
    selectedId: 'later-page',
    items,
    total: 5,
  })
  assert.equal(incomplete.status, 'incomplete')
  assert.equal(incomplete.value, 'later-page')
  assert.equal(incomplete.optionsIncomplete, true)

  const pending = runStatus.resolveOptionSelection({
    selectedId: 'later-page',
    items: [],
    total: 5,
    pending: true,
  })
  assert.equal(pending.status, 'pending')
  assert.equal(pending.value, 'later-page')

  const valid = runStatus.resolveOptionSelection({
    selectedId: 'second',
    items,
    total: 2,
  })
  assert.equal(valid.status, 'valid')
  assert.equal(valid.value, 'second')

  const defaulted = runStatus.resolveOptionSelection({
    selectedId: '',
    items,
    total: 2,
  })
  assert.equal(defaulted.status, 'defaulted')
  assert.equal(defaulted.value, 'first')

  const noDefault = runStatus.resolveOptionSelection({
    selectedId: '',
    items,
    total: 2,
    allowDefault: false,
  })
  assert.equal(noDefault.status, 'empty')
  assert.equal(noDefault.value, '')

  const environments = [
    { id: 'env-a', name: '环境甲', adapter: 'browser', config: { target_id: 'site-a' } },
    { id: 'env-b', name: '环境乙', adapter: 'browser', config: { target_id: 'site-b' } },
    { id: 'env-catalog', name: '清单环境', adapter: 'catalog', config: {} },
  ]
  const incompatible = runStatus.resolveEnvironmentSelection({
    selectedId: 'env-catalog',
    environments,
    total: 3,
    requiredAdapter: 'browser',
  })
  assert.equal(incompatible.status, 'invalid')
  assert.equal(incompatible.value, '')

  const selectedEnv = runStatus.resolveEnvironmentSelection({
    selectedId: 'env-b',
    environments,
    total: 3,
    requiredAdapter: 'browser',
  })
  assert.equal(selectedEnv.status, 'valid')
  assert.equal(selectedEnv.value, 'env-b')
  assert.equal(selectedEnv.item?.name, '环境乙')

  const noDefaultEnv = runStatus.resolveEnvironmentSelection({
    selectedId: '',
    environments,
    total: 3,
    requiredAdapter: 'browser',
    allowDefault: false,
  })
  assert.equal(noDefaultEnv.status, 'empty')
  assert.equal(noDefaultEnv.value, '')

  const wrongExpectedEnv = runStatus.resolveEnvironmentSelection({
    selectedId: 'env-b',
    environments,
    total: 3,
    requiredAdapter: null,
    expectedAdapter: 'catalog',
  })
  assert.equal(wrongExpectedEnv.status, 'invalid')
  assert.equal(wrongExpectedEnv.value, '')
  assert.equal(wrongExpectedEnv.incompatible, true)

  const wrongPolicyEnv = runStatus.resolveEnvironmentSelection({
    selectedId: 'env-a',
    environments,
    total: 3,
    requiredAdapter: 'browser',
    expectedPolicy: { target_id: 'site-b' },
  })
  assert.equal(wrongPolicyEnv.status, 'invalid')
  assert.equal(wrongPolicyEnv.incompatible, true)

  const matchingPolicyEnv = runStatus.resolveEnvironmentSelection({
    selectedId: 'env-a',
    environments,
    total: 3,
    requiredAdapter: 'browser',
    expectedPolicy: { target_id: 'site-a' },
  })
  assert.equal(matchingPolicyEnv.status, 'valid')
  assert.equal(matchingPolicyEnv.value, 'env-a')

  const failedOption = runStatus.resolveOptionSelection({
    selectedId: 'later-page',
    items,
    total: 2,
    error: true,
  })
  assert.equal(failedOption.status, 'error')
  assert.equal(failedOption.value, 'later-page')

  const sandboxStepSpec = {
    name: 'sandbox',
    cases: [
      {
        id: 'case',
        name: 'case',
        rows: [],
        steps: [{ id: 'read', uses: 'build.field@1', role: 'reader', args: {}, timeout_ms: 1000 }],
      },
    ],
  }
  const catalogSpec = {
    name: 'catalog',
    cases: [
      {
        id: 'case',
        name: 'case',
        rows: [],
        steps: [
          { id: 'lookup', uses: 'catalog.lookup@1', role: 'reader', args: {}, timeout_ms: 1000 },
        ],
      },
    ],
  }
  assert.equal(runStatus.requiredAdapterForSuite(sandboxStepSpec), 'sandbox')
  assert.equal(runStatus.requiredAdapterForSuite(browserHealthTemplateSpec()), 'browser')
  assert.equal(runStatus.requiredAdapterForSuite(catalogSpec), 'catalog')
  assert.equal(
    runStatus.requiredAdapterForSuite({ name: 'external', cases: [{ id: 'case', name: 'case', rows: [] }] }),
    null,
  )

  const failedSystem = runStatus.runReadinessIssues({
    mode: 'live',
    system: { status: 'error', systemId: 'sys-a' },
    build: { status: 'empty', systemId: '' },
    suite: { status: 'valid' },
    suiteVersion: { status: 'valid', suiteId: 'suite-1' },
    environment: { status: 'valid', adapter: 'sandbox' },
    target: runStatus.summarizeRunTarget({ mode: 'imported', environment: null }),
    environmentRequired: false,
    requiredAdapter: 'sandbox',
  })
  assert.deepEqual(
    failedSystem.map((issue) => [issue.field, issue.kind]),
    [['system', 'error']],
  )
  assert.match(failedSystem[0].message, /读取被测对象失败/)
  assert.doesNotMatch(failedSystem[0].message, /缺少被测对象/)
})

test('提交前失败列表翻页读取按用例与样例去重', async () => {
  const pages = [
    {
      items: [
        { case_id: 'summary', row_id: 'fail' },
        { case_id: 'summary', row_id: 'fail' },
      ],
      total: 4,
    },
    {
      items: [
        { case_id: 'summary', row_id: 'other' },
        { case_id: 'summary', row_id: 'fail' },
      ],
      total: 4,
    },
  ]
  const calls = []
  const pairs = await runStatus.collectFailedPairs(
    async (offset, limit) => {
      calls.push({ offset, limit })
      return pages[calls.length - 1]
    },
    { limit: 2 },
  )
  assert.deepEqual(calls, [
    { offset: 0, limit: 2 },
    { offset: 2, limit: 2 },
  ])
  assert.deepEqual(pairs, [
    { case_id: 'summary', row_id: 'fail' },
    { case_id: 'summary', row_id: 'other' },
  ])
})

test('提交前目标摘要关联公开站点与构建历史，导入不要求环境', () => {
  const browserTargets = [
    {
      id: 'site-a',
      name: '站点甲',
      entry_url: 'https://site-a.example/app/',
      login_mode: 'none',
      system_id: 'sys-a',
    },
    {
      id: 'site-b',
      name: '站点乙',
      entry_url: 'https://site-b.example/',
      login_mode: 'manual',
      system_id: 'sys-b',
    },
  ]
  const envB = { id: 'env-b', name: '环境乙', adapter: 'browser', config: { target_id: 'site-b' } }
  const ready = runStatus.summarizeRunTarget({
    mode: 'live',
    environment: envB,
    browserTargets,
  })
  assert.equal(ready.modeLabel, '平台执行')
  assert.equal(ready.status, 'ready')
  assert.equal(ready.browserTarget?.id, 'site-b')
  assert.equal(ready.browserTarget?.name, '站点乙')
  assert.equal(ready.browserTarget?.entry_url, 'https://site-b.example/')

  const mismatched = runStatus.summarizeRunTarget({
    mode: 'live',
    environment: envB,
    browserTargets,
    systemId: 'sys-a',
  })
  assert.equal(mismatched.status, 'target-mismatch')
  assert.equal(mismatched.browserTarget?.id, 'site-b')

  const invalid = runStatus.summarizeRunTarget({
    mode: 'live',
    environment: { id: 'env-a', name: '环境甲', adapter: 'browser', config: { target_id: 'site-a' } },
    browserTargets: [browserTargets[1]],
  })
  assert.equal(invalid.status, 'target-invalid')
  assert.equal(invalid.targetId, 'site-a')
  assert.equal(invalid.browserTarget, null)

  const catalog = runStatus.summarizeRunTarget({
    mode: 'live',
    environment: { id: 'catalog-env', name: '清单环境', adapter: 'catalog', config: {} },
    catalogQuerySystems: ['sample-system', 'sample-system', 'other-system'],
  })
  assert.equal(catalog.status, 'ready')
  assert.equal(catalog.adapter, 'catalog')
  assert.deepEqual(catalog.catalogQuerySystems, ['sample-system', 'other-system'])
  assert.equal(catalog.catalogConfigState, 'server-check')

  const imported = runStatus.summarizeRunTarget({ mode: 'imported', environment: null })
  assert.equal(imported.modeLabel, '导入评测')
  assert.equal(imported.status, 'import')
  assert.equal(imported.environment, null)

  const fresh = runStatus.runReadinessIssues({
    mode: 'live',
    system: { status: 'empty', systemId: '' },
    build: { status: 'empty', systemId: '' },
    suite: { status: 'empty' },
    suiteVersion: { status: 'empty', suiteId: '' },
    environment: { status: 'empty', adapter: null },
    target: imported,
    environmentRequired: true,
    requiredAdapter: null,
  })
  assert.deepEqual(
    fresh.map((issue) => issue.field),
    ['system', 'suite', 'environment'],
  )
  assert.ok(fresh.every((issue) => issue.href && issue.linkLabel))

  const missingVersion = runStatus.runReadinessIssues({
    mode: 'live',
    system: { status: 'valid', systemId: 'system-1' },
    build: { status: 'empty', systemId: 'system-1' },
    suite: { status: 'valid' },
    suiteVersion: { status: 'empty', suiteId: 'suite-1' },
    environment: { status: 'empty', adapter: null },
    target: imported,
    environmentRequired: true,
    requiredAdapter: null,
  })
  assert.deepEqual(
    missingVersion.map((issue) => issue.field),
    ['build', 'suiteVersion', 'environment'],
  )
  assert.match(missingVersion[0].message, /缺少被测版本/)
  assert.match(missingVersion[1].message, /缺少测试集标准/)
  assert.match(missingVersion[2].message, /缺少运行环境/)
  assert.equal(missingVersion[0].href, '/systems/system-1')
  assert.equal(missingVersion[1].href, '/suites/suite-1')
  assert.equal(missingVersion[2].href, '/environments')

  const stale = runStatus.runReadinessIssues({
    mode: 'live',
    system: { status: 'invalid', systemId: '' },
    build: { status: 'empty', systemId: '' },
    suite: { status: 'valid' },
    suiteVersion: { status: 'valid', suiteId: 'suite-1' },
    environment: { status: 'valid', adapter: 'browser' },
    target: invalid,
    environmentRequired: true,
    requiredAdapter: 'browser',
  })
  assert.deepEqual(
    stale.map((issue) => [issue.field, issue.kind]),
    [
      ['system', 'invalid'],
      ['target', 'invalid'],
    ],
  )
  assert.match(stale[0].message, /失效/)
  assert.match(stale[1].message, /访问入口/)
})

test('提交前核对导入失败样例与范围，跨页去重、失效引用、重查且无运行副作用', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'run_check_import' })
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

  await api.createSystem({ id: 'import-sys', name: '导入系统' })
  const build = (await api.createBuild('import-sys', { build: 'imp-v1' })).data
  const samplesSpec = {
    name: '导入三样例',
    cases: [
      {
        id: 'samples',
        name: '三样例',
        rows: [
          { id: 'pass', values: { expected: 1 } },
          { id: 'fail', values: { expected: 2 } },
          { id: 'unknown', values: { expected: 3 } },
        ],
        sources: { before: { count: 'int' } },
        checks: [
          {
            id: 'before_matches',
            actual: 'facts.before.count',
            op: 'eq',
            expected: { $: 'row.expected' },
            block: true,
          },
        ],
      },
    ],
  }
  await api.saveSuiteVersion('import-samples', samplesSpec)
  const evidence = (count) => [
    {
      source: 'before',
      step: 1,
      object: 'suite-1',
      observed_at_ms: Date.now(),
      facts: count === undefined ? {} : { count },
    },
  ]
  const obs = (rowId, rep, count) => ({
    case_id: 'samples',
    row_id: rowId,
    rep,
    evidence: evidence(count),
  })
  const payload = (repeats, observations, label) => ({
    system_id: 'import-sys',
    build_id: build.id,
    suite: { id: 'import-samples', version: 1 },
    repeats,
    selection: { kind: 'all' },
    source_label: label,
    observations,
  })
  const parentThree = await api.importRun(
    payload(
      1,
      [obs('pass', 1, 1), obs('fail', 1, 1), obs('unknown', 1, undefined)],
      'three',
    ),
    'run-check-three-01',
  )
  const parentRepeat = await api.importRun(
    payload(
      2,
      [1, 2].flatMap((rep) => [
        obs('pass', rep, 1),
        obs('fail', rep, 1),
        obs('unknown', rep, undefined),
      ]),
      'repeat',
    ),
    'run-check-repeat-01',
  )
  const parentAlt = await api.importRun(
    payload(
      1,
      [obs('pass', 1, 9), obs('fail', 1, 1), obs('unknown', 1, undefined)],
      'alt',
    ),
    'run-check-alt-01',
  )
  const byRow = Object.fromEntries(
    (await api.listTrials(parentThree.id)).items.map((trial) => [
      trial.row_id,
      trial.verdict,
    ]),
  )
  assert.deepEqual(byRow, { pass: 'PASS', fail: 'FAIL', unknown: 'UNKNOWN' })

  const requests = []
  page.on('request', (request) => {
    try {
      requests.push({ method: request.method(), url: request.url() })
    } catch {
      // Ignore non-URL internal requests.
    }
  })
  const preview = page.locator('section[aria-label="提交前核对"]')

  await page.goto(
    `${root}runs/import?suiteId=import-samples&suiteVersion=1&systemId=import-sys&buildId=${build.id}`,
  )
  await preview.filter({ hasText: '导入评测' }).waitFor()
  await preview.filter({ hasText: '导入系统（import-sys）' }).waitFor()
  await preview.filter({ hasText: 'import-samples v1' }).waitFor()
  await preview.filter({ hasText: /样例数\s*3 个样例/ }).waitFor()
  assert.match(await preview.innerText(), /样例数\s*3 个样例/)
  assert.match(await preview.innerText(), /计划次数\s*3 次/)

  await page.getByRole('radio', { name: '复测失败样例' }).click()
  await page.getByLabel('原运行（必选）', { exact: true }).selectOption(parentThree.id)
  await preview.filter({ hasText: '复测失败样例（1 条）' }).waitFor()
  let previewText = await preview.innerText()
  assert.match(previewText, /样例数\s*1 个样例/)
  assert.match(previewText, /计划次数\s*1 次/)
  assert.equal(
    await page.getByLabel('重复次数（1-10）', { exact: true }).inputValue(),
    '1',
  )

  // 旧父运行的响应晚返回时不能覆盖当前选择。
  const altGate = Promise.withResolvers()
  let altSeen = false
  const altPattern = `**/api/v1/runs/${parentAlt.id}/trials*`
  await page.route(altPattern, async (route) => {
    altSeen = true
    await altGate.promise
    await route
      .fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [
            { case_id: 'samples', row_id: 'pass' },
            { case_id: 'samples', row_id: 'fail' },
          ],
          total: 2,
        }),
      })
      .catch(() => {})
  })
  await page.getByLabel('原运行（必选）', { exact: true }).selectOption(parentAlt.id)
  await waitUntil(() => altSeen, '旧父运行失败样例请求未发出')
  await page.getByLabel('原运行（必选）', { exact: true }).selectOption(parentThree.id)
  await preview.filter({ hasText: '复测失败样例（1 条）' }).waitFor()
  altGate.resolve()
  await page.waitForTimeout(300)
  previewText = await preview.innerText()
  assert.match(previewText, /样例数\s*1 个样例/)
  assert.match(previewText, /计划次数\s*1 次/)
  assert.doesNotMatch(previewText, /样例数\s*2 个样例/)
  await page.unroute(altPattern)

  // 查询失败保留输入并可重查；重查时真实翻页去重多重复失败。
  const repeatPattern = `**/api/v1/runs/${parentRepeat.id}/trials*`
  const trialOffsets = []
  let repeatCalls = 0
  await page.route(repeatPattern, async (route) => {
    repeatCalls += 1
    if (repeatCalls === 1) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'INTERNAL_ERROR',
          message: '失败样例暂时不可用',
          field: null,
          retryable: true,
        }),
      })
      return
    }
    const url = new URL(route.request().url())
    trialOffsets.push(Number(url.searchParams.get('offset') ?? 0))
    url.searchParams.set('limit', '1')
    await route.continue({ url: url.href })
  })
  await page.getByLabel('原运行（必选）', { exact: true }).selectOption(parentRepeat.id)
  await page.getByText(/读取原运行失败样例失败/).waitFor()
  assert.match(await preview.innerText(), /待重查后确定/)
  await page.getByLabel('来源标识', { exact: true }).fill('retry-source')
  await page.locator('#import-observations').fill('["preserved"]')
  await page.getByRole('button', { name: '重查', exact: true }).click()
  await preview.filter({ hasText: '复测失败样例（1 条）' }).waitFor()
  await waitUntil(() => trialOffsets.includes(0) && trialOffsets.includes(1), '失败样例未翻页读取')
  previewText = await preview.innerText()
  assert.match(previewText, /样例数\s*1 个样例/)
  assert.match(previewText, /计划次数\s*2 次/)
  assert.deepEqual(trialOffsets, [0, 1])
  assert.equal(await page.getByLabel('来源标识', { exact: true }).inputValue(), 'retry-source')
  assert.equal(await page.locator('#import-observations').inputValue(), '["preserved"]')
  assert.equal(
    await page.getByLabel('重复次数（1-10）', { exact: true }).inputValue(),
    '2',
  )
  await page.unroute(repeatPattern)

  // 全量与手动全选计划数相同时仍标明范围差异。
  await page.getByRole('radio', { name: '全量测试' }).click()
  await preview.filter({ hasText: '全量测试' }).waitFor()
  previewText = await preview.innerText()
  assert.match(previewText, /样例数\s*3 个样例/)
  assert.match(previewText, /计划次数\s*6 次/)
  await page.getByRole('radio', { name: '指定样例' }).click()
  await page.getByRole('checkbox', { name: /pass/ }).click()
  await page.getByRole('checkbox', { name: /fail/ }).click()
  await page.getByRole('checkbox', { name: /unknown/ }).click()
  await preview.filter({ hasText: '即使全选也属于局部' }).waitFor()
  previewText = await preview.innerText()
  assert.match(previewText, /指定样例（局部范围，即使全选也属于局部）/)
  assert.match(previewText, /样例数\s*3 个样例/)
  assert.match(previewText, /计划次数\s*6 次/)

  await page.goto(
    `${root}runs/import?suiteId=import-samples&suiteVersion=1&systemId=import-sys&buildId=${build.id}&selectionKind=selected&caseId=samples&rowId=missing-row`,
  )
  await page.getByText(/预填的样例引用已失效/).waitFor()
  await waitUntil(
    async () => /样例数\s*0 个样例/.test(await preview.innerText()),
    '失效样例引用的核对结果未稳定',
  )
  assert.match(await preview.innerText(), /样例数\s*0 个样例/)

  await page.reload()
  await page.getByText('提交前核对', { exact: true }).waitFor()
  await page.goto(`${root}runs`)
  await page.goBack()
  await page.getByText('提交前核对', { exact: true }).waitFor()
  await page.waitForTimeout(300)

  const parsedRequests = requests.flatMap((request) => {
    try {
      return [{ ...request, pathname: new URL(request.url).pathname }]
    } catch {
      return []
    }
  })
  assert.equal(
    parsedRequests.filter(
      (request) =>
        request.method === 'POST' && request.pathname.startsWith('/api/v1/runs'),
    ).length,
    0,
  )
  const sensitive = parsedRequests.filter(
    (request) =>
      request.pathname.includes('browser-login-credentials') ||
      request.pathname.startsWith('/api/v1/catalog-targets') ||
      /^\/api\/v1\/browser-targets\/[^/]+/.test(request.pathname),
  )
  assert.deepEqual(sensitive, [])
})

test('提交前核对跨系统跨访问入口选择、失效预选与删除授权不误选，提交与摘要一致', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'run_check_browser' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())

  await api.createSystem({ id: 'sys-a', name: '系统甲' })
  await api.createSystem({ id: 'sys-b', name: '系统乙' })
  await api.request('POST', '/api/v1/browser-targets', {
    body: {
      id: 'site-a',
      name: '站点甲',
      entry_url: 'https://site-a.example/app/',
      allowed_origins: ['https://site-a.example'],
      login_mode: 'none',
      system_id: 'sys-a',
    },
    expect: [201],
  })
  await api.request('POST', '/api/v1/browser-targets', {
    body: {
      id: 'site-b',
      name: '站点乙',
      entry_url: 'https://site-b.example/',
      allowed_origins: ['https://site-b.example'],
      login_mode: 'manual',
      system_id: 'sys-b',
    },
    expect: [201],
  })
  await api.request('POST', '/api/v1/environments', {
    body: { id: 'env-a', name: '环境甲', adapter: 'browser', config: { target_id: 'site-a' } },
    expect: [201],
  })
  await api.request('POST', '/api/v1/environments', {
    body: { id: 'env-b', name: '环境乙', adapter: 'browser', config: { target_id: 'site-b' } },
    expect: [201],
  })
  const buildA1 = (await api.createBuild('sys-a', { build: 'v-a1' })).data
  const buildA2 = (await api.createBuild('sys-a', { build: 'v-a2' })).data
  const buildB1 = (await api.createBuild('sys-b', { build: 'v-b1' })).data
  await api.saveSuiteVersion('browser-check', browserHealthTemplateSpec())

  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)
  const preview = page.locator('section[aria-label="提交前核对"]')
  const runPosts = []
  const publicTargetRequests = []
  const sensitive = []
  page.on('request', (request) => {
    let url
    try {
      url = new URL(request.url())
    } catch {
      return
    }
    if (request.method() === 'POST' && url.pathname === '/api/v1/runs') {
      runPosts.push(request.url())
    }
    if (request.method() === 'GET' && url.pathname === '/api/v1/browser-targets') {
      publicTargetRequests.push(url.pathname)
    }
    if (
      url.pathname.includes('browser-login-credentials') ||
      url.pathname.startsWith('/api/v1/catalog-targets') ||
      /^\/api\/v1\/browser-targets\/[^/]+/.test(url.pathname)
    ) {
      sensitive.push(url.pathname)
    }
  })

  async function choose(targetPage, systemId, buildId, environmentId, repeats) {
    await targetPage.getByLabel('被测对象', { exact: true }).selectOption(systemId)
    await targetPage.getByLabel('被测版本', { exact: true }).selectOption(buildId)
    await targetPage.getByLabel('运行环境', { exact: true }).selectOption(environmentId)
    await targetPage.getByLabel('重复次数（1-10）', { exact: true }).fill(String(repeats))
  }

  await page.goto(`${root}runs?suiteId=browser-check&suiteVersion=1`)
  await preview.filter({ hasText: 'browser-check v1' }).waitFor()
  await choose(page, 'sys-a', buildA2.id, 'env-a', 2)
  await preview.filter({ hasText: /站点甲/ }).waitFor()
  await preview.filter({ hasText: 'https://site-a.example/app/' }).waitFor()
  let previewText = await preview.innerText()
  assert.match(previewText, /系统甲（sys-a）/)
  assert.match(previewText, new RegExp(`v-a2（${buildA2.id}）`))
  assert.match(previewText, /browser-check v1/)
  assert.match(previewText, /平台执行/)
  assert.match(previewText, /环境甲/)
  assert.match(previewText, /站点甲（site-a）/)
  assert.match(previewText, /样例数\s*3 个样例/)
  assert.match(previewText, /计划次数\s*6 次/)

  await page.getByLabel('被测对象', { exact: true }).selectOption('sys-b')
  await waitUntil(
    async () => (await page.getByLabel('被测版本', { exact: true }).inputValue()) === buildB1.id,
    '切换被测对象后被测版本未更新',
  )
  assert.equal(await page.getByLabel('测试集', { exact: true }).inputValue(), 'browser-check')
  assert.equal(await page.getByLabel('测试集版本', { exact: true }).inputValue(), '1')
  await page.getByLabel('运行环境', { exact: true }).selectOption('env-b')
  await preview.filter({ hasText: /站点乙/ }).waitFor()
  await preview.filter({ hasText: 'https://site-b.example/' }).waitFor()
  previewText = await preview.innerText()
  assert.match(previewText, /系统乙（sys-b）/)
  assert.match(previewText, new RegExp(`v-b1（${buildB1.id}）`))
  assert.match(previewText, /browser-check v1/)
  assert.match(previewText, /环境乙/)
  assert.match(previewText, /站点乙（site-b）/)
  assert.doesNotMatch(previewText, /站点甲/)
  assert.match(previewText, /样例数\s*3 个样例/)
  assert.match(previewText, /计划次数\s*6 次/)

  await page.reload()
  await preview.filter({ hasText: 'browser-check v1' }).waitFor()
  await page.goto(`${root}runs`)
  await page.goBack()
  await preview.filter({ hasText: 'browser-check v1' }).waitFor()
  await page.waitForTimeout(300)
  assert.equal(runPosts.length, 0)
  assert.ok(publicTargetRequests.length > 0, '应只读取普通用户可见的站点摘要')
  assert.deepEqual(sensitive, [])

  await choose(page, 'sys-b', buildB1.id, 'env-b', 2)
  await preview.filter({ hasText: /站点乙/ }).waitFor()
  const runsBefore = (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })).data
    .total
  let submitted = null
  await page.route('**/api/v1/runs', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    submitted = route.request().postDataJSON()
    await route.fulfill({
      status: 422,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'TEST_STOP',
        message: '测试拦截提交',
        field: null,
        retryable: false,
      }),
    })
  })
  await page.getByRole('button', { name: '开始测试', exact: true }).click()
  await page.getByText('测试拦截提交', { exact: true }).waitFor()
  assert.deepEqual(submitted, {
    system_id: 'sys-b',
    build_id: buildB1.id,
    environment_id: 'env-b',
    suite: { id: 'browser-check', version: 1 },
    repeats: 2,
    selection: { kind: 'all' },
  })
  assert.equal(runPosts.length, 1)
  const runsAfter = (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })).data
    .total
  assert.equal(runsAfter, runsBefore)
  await page.unroute('**/api/v1/runs')

  // 失效预选不得悄悄切到首项；未加载完整的分页选项保留原编号。
  const page2 = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page2.setDefaultTimeout(15_000)
  page2.setDefaultNavigationTimeout(15_000)
  await page2.goto(
    `${root}runs?systemId=missing-sys&buildId=missing-build&suiteId=browser-check&suiteVersion=99`,
  )
  await page2.getByText(/所选被测对象已失效或不存在/).waitFor()
  await page2.getByText(/所选测试集版本已失效/).waitFor()
  assert.equal(await page2.locator('#run-system').inputValue(), '')
  assert.equal(await page2.locator('#run-suite-version').inputValue(), '')
  await page2.goto(`${root}runs?suiteId=missing-suite&suiteVersion=1`)
  await page2.getByText(/所选测试集已失效/).waitFor()
  assert.equal(await page2.locator('#run-suite').inputValue(), '')

  const systemsPattern = /\/api\/v1\/systems\?/
  await page2.route(systemsPattern, async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const url = new URL(route.request().url())
    if (url.pathname !== '/api/v1/systems') return route.continue()
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        items: [{ id: 'sys-a', name: '系统甲', description: '', created_ms: 1 }],
        total: 2,
      }),
    })
  })
  await page2.goto(`${root}runs?systemId=unloaded-system&suiteId=browser-check&suiteVersion=1`)
  await page2.getByText(/被测对象选项尚未加载完整/).waitFor()
  assert.equal(await page2.locator('#run-system').inputValue(), 'unloaded-system')
  assert.notEqual(await page2.locator('#run-system').inputValue(), 'sys-a')
  await page2.unroute(systemsPattern)
  await page2.close()

  // 删除授权后只拒绝执行，不自动改用其他站点。
  await page.goto(`${root}runs?suiteId=browser-check&suiteVersion=1`)
  await preview.filter({ hasText: 'browser-check v1' }).waitFor()
  await choose(page, 'sys-a', buildA1.id, 'env-a', 1)
  await preview.filter({ hasText: /站点甲/ }).waitFor()
  await api.request('DELETE', '/api/v1/browser-targets/site-a', { expect: [204] })
  await page.getByLabel('被测对象', { exact: true }).selectOption('sys-b')
  await preview.filter({ hasText: /已失效或未授权/ }).waitFor()
  assert.equal(await page.getByLabel('运行环境', { exact: true }).inputValue(), 'env-a')
  previewText = await preview.innerText()
  assert.match(previewText, /关联入口 site-a 已失效或未授权/)
  assert.doesNotMatch(previewText, /站点乙/)
  const postsBeforeRejectedClick = runPosts.length
  await page.getByRole('button', { name: '开始测试', exact: true }).click()
  await page.getByText(/访问入口已失效或未授权/).first().waitFor()
  await page.waitForTimeout(200)
  assert.equal(runPosts.length, postsBeforeRejectedClick)
  const runsBeforeReject = (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] }))
    .data.total
  const rejected = await api.request('POST', '/api/v1/runs', {
    body: {
      system_id: 'sys-a',
      build_id: buildA1.id,
      environment_id: 'env-a',
      suite: { id: 'browser-check', version: 1 },
      repeats: 1,
      selection: { kind: 'all' },
    },
    headers: { 'Idempotency-Key': 'deleted-target-01' },
    expect: [422],
  })
  assert.equal(rejected.data.code, 'TARGET_NOT_CONFIGURED')
  const runsAfterReject = (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] }))
    .data.total
  assert.equal(runsAfterReject, runsBeforeReject)
  assert.deepEqual(sensitive, [])
})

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

test('环境按测试集实际能力匹配，sandbox 不因首项浏览器环境受阻，站点读取可重查', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'run_check_adapter' })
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

  await api.createSystem({ id: 'adapter-sys', name: '能力匹配系统' })
  await api.createBuild('adapter-sys', { build: 'v1' })
  await api.saveSuiteVersion('sandbox-suite', {
    name: 'Sandbox 步骤样例',
    cases: [
      {
        id: 'checks',
        name: '固定样例',
        rows: [{ id: 'target', values: { field: 'build', min_length: 1 } }],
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
          {
            id: 'present',
            actual: 'facts.inspect.present',
            op: 'eq',
            expected: true,
            block: true,
          },
        ],
      },
    ],
  })
  await api.saveSuiteVersion('browser-suite', browserHealthTemplateSpec())
  await api.request('POST', '/api/v1/browser-targets', {
    body: {
      id: 'site-a',
      name: '站点甲',
      entry_url: 'https://site-a.example/',
      allowed_origins: ['https://site-a.example'],
      login_mode: 'none',
      system_id: 'adapter-sys',
    },
    expect: [201],
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  await api.request('POST', '/api/v1/environments', {
    body: { id: 'env-browser', name: '浏览器环境', adapter: 'browser', config: { target_id: 'site-a' } },
    expect: [201],
  })

  const preview = page.locator('section[aria-label="提交前核对"]')
  await page.goto(`${root}runs?suiteId=sandbox-suite&suiteVersion=1`)
  await preview.filter({ hasText: 'sandbox-suite v1' }).waitFor()
  await waitUntil(
    async () => (await page.getByLabel('运行环境', { exact: true }).locator('option').count()) >= 1,
    '运行环境选项未加载',
  )
  assert.equal(
    await page.getByLabel('运行环境', { exact: true }).inputValue(),
    'sandbox',
    'sandbox 测试集应默认选中 sandbox 环境，而不是列表首项的浏览器环境',
  )
  const sandboxPreview = await preview.innerText()
  assert.match(sandboxPreview, /适配器 sandbox/)
  assert.doesNotMatch(sandboxPreview, /无法读取访问入口摘要/)
  assert.doesNotMatch(sandboxPreview, /已失效或未授权/)
  assert.equal(await page.getByText(/无法读取访问入口摘要/).count(), 0)

  let submitted = null
  await page.route('**/api/v1/runs', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    submitted = route.request().postDataJSON()
    await route.fulfill({
      status: 422,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'TEST_STOP',
        message: '测试拦截提交',
        field: null,
        retryable: false,
      }),
    })
  })
  await page.getByRole('button', { name: '开始测试', exact: true }).click()
  await page.getByText('测试拦截提交', { exact: true }).waitFor()
  assert.equal(submitted.environment_id, 'sandbox')
  await page.unroute('**/api/v1/runs')

  const targetsPattern = '**/api/v1/browser-targets'
  let targetsFail = true
  await page.route(targetsPattern, async (route) => {
    if (targetsFail) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'INTERNAL_ERROR',
          message: '站点摘要暂时不可用',
          field: null,
          retryable: true,
        }),
      })
      return
    }
    await route.continue()
  })
  await page.goto(`${root}runs?suiteId=browser-suite&suiteVersion=1`)
  await preview.filter({ hasText: 'browser-suite v1' }).waitFor()
  await page.getByText(/无法读取访问入口摘要/).first().waitFor()
  const retryTargets = page.getByRole('button', { name: '重查访问入口摘要' }).first()
  await retryTargets.waitFor()
  targetsFail = false
  await retryTargets.click()
  await preview.filter({ hasText: /站点甲/ }).waitFor()
  await preview.filter({ hasText: 'https://site-a.example/' }).waitFor()
  await page.unroute(targetsPattern)
})

test('选项查询失败区分加载失败、保留输入并可重查', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'run_check_option_errors' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(20_000)
  page.setDefaultNavigationTimeout(20_000)

  await api.createSystem({ id: 'error-sys', name: '错误选项系统' })
  const build = (await api.createBuild('error-sys', { build: 'v1' })).data
  await api.saveSuiteVersion('error-suite', {
    name: '错误选项样例',
    cases: [
      {
        id: 'checks',
        name: '固定样例',
        rows: [{ id: 'target', values: { field: 'build', min_length: 1 } }],
        steps: [
          {
            id: 'read',
            uses: 'build.field@1',
            role: 'reader',
            args: { field: { $: 'row.field' } },
            timeout_ms: 10000,
          },
        ],
        checks: [
          {
            id: 'present',
            actual: 'facts.read.text',
            op: 'eq',
            expected: 'v1',
            block: true,
          },
        ],
      },
    ],
  })

  function failOnce(flag) {
    return async (route) => {
      if (route.request().method() === 'GET' && flag()) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'INTERNAL_ERROR',
            message: '选项暂时不可用',
            field: null,
            retryable: true,
          }),
        })
        return
      }
      await route.continue()
    }
  }

  let systemsFail = true
  await page.route(/\/api\/v1\/systems(?:\?|$)/, failOnce(() => systemsFail))
  await page.goto(
    `${root}runs?systemId=error-sys&suiteId=error-suite&suiteVersion=1&buildId=${build.id}`,
  )
  await page.getByText(/读取被测对象失败/).waitFor()
  await page.getByRole('button', { name: '重查被测对象', exact: true }).waitFor()
  assert.equal(await page.locator('#run-system').inputValue(), 'error-sys')
  assert.equal(await page.getByText('还没有被测对象').count(), 0)
  systemsFail = false
  await page.getByRole('button', { name: '重查被测对象', exact: true }).click()
  await waitUntil(
    async () =>
      (await page.locator('#run-system').inputValue()) === 'error-sys' &&
      (await page.locator('#run-system option').count()) >= 1,
    '重查被测对象后选项未恢复',
  )
  await page.unroute(/\/api\/v1\/systems(?:\?|$)/)

  let suitesFail = true
  await page.route(/\/api\/v1\/suites(?:\?|$)/, failOnce(() => suitesFail))
  await page.goto(
    `${root}runs?systemId=error-sys&suiteId=error-suite&suiteVersion=1&buildId=${build.id}`,
  )
  await page.getByText(/读取测试集失败/).waitFor()
  await page.getByRole('button', { name: '重查测试集列表', exact: true }).waitFor()
  assert.equal(await page.locator('#run-suite').inputValue(), 'error-suite')
  suitesFail = false
  await page.getByRole('button', { name: '重查测试集列表', exact: true }).click()
  await waitUntil(
    async () =>
      (await page.locator('#run-suite').inputValue()) === 'error-suite' &&
      (await page.locator('#run-suite option').count()) >= 1,
    '重查测试集后选项未恢复',
  )
  await page.unroute(/\/api\/v1\/suites(?:\?|$)/)

  let buildsFail = true
  await page.route(/\/api\/v1\/systems\/[^/]+\/builds(?:\?|$)/, failOnce(() => buildsFail))
  await page.goto(
    `${root}runs?systemId=error-sys&suiteId=error-suite&suiteVersion=1&buildId=${build.id}`,
  )
  await page.getByText(/读取被测版本失败/).waitFor()
  await page.getByRole('button', { name: '重查被测版本', exact: true }).waitFor()
  assert.equal(await page.locator('#run-build').inputValue(), build.id)
  buildsFail = false
  await page.getByRole('button', { name: '重查被测版本', exact: true }).click()
  await waitUntil(
    async () =>
      (await page.locator('#run-build').inputValue()) === build.id &&
      (await page.locator('#run-build option').allInnerTexts()).some((text) =>
        text.includes('v1'),
      ),
    '重查被测版本后选项未恢复',
  )
  await page.unroute(/\/api\/v1\/systems\/[^/]+\/builds(?:\?|$)/)

  let environmentsFail = true
  await page.route(/\/api\/v1\/environments(?:\?|$)/, failOnce(() => environmentsFail))
  await page.goto(
    `${root}runs?systemId=error-sys&buildId=${build.id}&suiteId=error-suite&suiteVersion=1`,
  )
  await page.locator('#run-environment').waitFor()
  await page.getByText(/读取运行环境失败/).waitFor()
  await page.getByRole('button', { name: '重查运行环境', exact: true }).waitFor()
  assert.equal(await page.getByText(/缺少运行环境/).count(), 0)
  assert.equal(await page.getByText('暂无运行环境').count(), 0)
  await page.locator('#run-device').fill('desktop')
  environmentsFail = false
  await page.getByRole('button', { name: '重查运行环境', exact: true }).click()
  await waitUntil(
    async () =>
      (await page.locator('#run-environment').inputValue()) === 'sandbox' &&
      (await page.locator('#run-environment option').count()) >= 1,
    '重查运行环境后选项未恢复',
  )
  assert.equal(await page.locator('#run-device').inputValue(), 'desktop')
  await page.unroute(/\/api\/v1\/environments(?:\?|$)/)
})
