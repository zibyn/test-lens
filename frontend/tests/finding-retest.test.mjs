import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'
import * as runStatus from '../src/lib/run-status.ts'

const SYSTEM_ID = 'retest-app'
const SUITE_ID = 'retest'
const ENVIRONMENT_ID = 'sandbox'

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

test('从失败建立问题，完成局部与全量复验并回看旧证据', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'finding_retest',
    worker: true,
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/15',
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

  await api.createSystem({ id: SYSTEM_ID, name: '复验应用' })
  const v1 = (await api.createBuild(SYSTEM_ID, { build: 'v1' })).data
  const v2 = (await api.createBuild(SYSTEM_ID, { build: 'v2', commit: 'b123456' })).data
  await api.saveSuiteVersion(SUITE_ID, {
    name: '问题复验样例',
    cases: [
      {
        id: 'checks',
        name: '固定样例',
        rows: [
          { id: 'target', values: { field: 'commit', min_length: 7 } },
          { id: 'other', values: { field: 'build', min_length: 99 } },
        ],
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

  async function startLive({ buildId, selection, key }) {
    const res = await api.request('POST', '/api/v1/runs', {
      body: {
        system_id: SYSTEM_ID,
        build_id: buildId,
        environment_id: ENVIRONMENT_ID,
        suite: { id: SUITE_ID, version: 1 },
        repeats: 2,
        selection,
      },
      headers: { 'Idempotency-Key': key },
      expect: [202],
    })
    const run = res.data
    await waitUntil(
      async () => (await api.getRun(run.id)).state === 'FINISHED',
      '隔离 Worker 未在时限内完成运行',
    )
    return run
  }

  const origin = await startLive({ buildId: v1.id, selection: { kind: 'all' }, key: 'ui-origin-01' })
  const originRunBefore = await api.getRun(origin.id)
  const originGateBefore = await api.getGateDecision(origin.id)
  const originReportBefore = await api.getReport(origin.id, 'analysis')

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  await page.getByRole('row').filter({ hasText: 'target' }).first().click()
  await page.getByRole('button', { name: '建立测试问题' }).first().click()
  await page.getByLabel('测试问题标题', { exact: true }).fill('复验目标行长度失败')
  await page.getByLabel('复核说明', { exact: true }).fill('修复版本上复测目标行')
  await page.getByLabel('负责人（可选）', { exact: true }).fill('研发丙')
  await page.getByRole('button', { name: '保存测试问题' }).click()
  await page.getByText('复验目标行长度失败', { exact: true }).waitFor()
  await page.getByText('待复验', { exact: true }).waitFor()
  await page.getByText('原始失败证据', { exact: true }).waitFor()
  const findingCardText = await page
    .locator('div')
    .filter({ hasText: '原始失败证据' })
    .first()
    .innerText()
  assert.match(findingCardText, /checks\/target#1/)
  assert.match(findingCardText, /被测版本 v1/)
  assert.match(findingCardText, /执行方式 平台执行/)
  assert.match(findingCardText, /重复次数 2 次/)
  assert.match(findingCardText, /研发丙/)
  assert.match(findingCardText, /修复版本上复测目标行/)
  assert.match(findingCardText, /仍需完成的动作/)

  await page.getByRole('link', { name: '预填局部复测（目标样例）' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  const prefillAlertText = await page
    .getByRole('alert')
    .filter({ hasText: '从测试问题预填复测条件' })
    .innerText()
  assert.match(
    prefillAlertText,
    /已保留被测对象、测试集版本、目标样例、执行方式、重复次数与可比执行条件/,
  )
  assert.match(prefillAlertText, /可选用原被测版本或新登记被测版本，提交后自动关联到该测试问题/)
  assert.doesNotMatch(prefillAlertText, /请选择修复构建后提交/)
  await waitUntil(
    async () =>
      (await page.getByLabel('被测对象', { exact: true }).inputValue()) === SYSTEM_ID &&
      (await page.getByLabel('测试集', { exact: true }).inputValue()) === SUITE_ID &&
      (await page.getByLabel('测试集版本', { exact: true }).inputValue()) === '1' &&
      (await page.getByLabel('重复次数（1-10）', { exact: true }).inputValue()) === '2' &&
      (await page.getByLabel('被测版本', { exact: true }).inputValue()) === v2.id &&
      (await page.getByRole('checkbox', { name: /target/ }).isChecked()) &&
      !(await page.getByRole('checkbox', { name: /other/ }).isChecked()),
    '局部复测预填未保留原条件与目标行，或未带入唯一修复候选版本',
  )
  assert.match(prefillAlertText, new RegExp(`原被测版本 v1`))
  const buildOptions = await page.getByLabel('被测版本', { exact: true }).locator('option').allInnerTexts()
  assert.ok(
    buildOptions.some((text) => text.includes('原被测版本') && text.includes('原版复现')),
    '局部复测应明确提供原版复现选项',
  )
  await page.getByRole('button', { name: '开始测试' }).click()
  await page.waitForURL(/\/runs\/run_/)
  const localRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  await waitUntil(
    async () => (await api.getRun(localRunId)).state === 'FINISHED',
    '局部复测运行未完成',
  )

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('复验目标行长度失败', { exact: true }).waitFor()
  await page.getByText('问题复验记录（1）', { exact: true }).waitFor()
  await page.getByText('局部通过，待全量').first().waitFor()
  const localCardText = await page
    .locator('section')
    .filter({ hasText: '问题复验记录（1）' })
    .innerText()
  assert.match(localCardText, /被测版本 v2/)
  assert.match(localCardText, /范围 指定样例/)
  assert.match(localCardText, /重复次数 2 次/)
  await page.getByText(/局部通过，待全量：仍需发起全量复测/).first().waitFor()

  await page.getByRole('link', { name: '预填全量复测' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('重复次数（1-10）', { exact: true }).inputValue(), '2')
  const fullPrefillAlertText = await page
    .getByRole('alert')
    .filter({ hasText: '从测试问题预填复测条件' })
    .innerText()
  assert.match(fullPrefillAlertText, /原被测版本 v1/)
  assert.match(fullPrefillAlertText, /已验证修复版本/)
  await waitUntil(
    async () => (await page.getByLabel('被测版本', { exact: true }).inputValue()) === v2.id,
    '全量复测应优先带入局部已验证的修复版本，而不是原失败版本',
  )
  await page.getByRole('button', { name: '开始测试' }).click()
  await page.waitForURL(/\/runs\/run_/)
  const fullRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  await waitUntil(
    async () => (await api.getRun(fullRunId)).state === 'FINISHED',
    '全量复测运行未完成',
  )

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('复验目标行长度失败', { exact: true }).waitFor()
  await page.getByText('问题复验记录（2）', { exact: true }).waitFor()
  await page.getByText('目标样例在全量中通过', { exact: true }).first().waitFor()
  await page.getByText('全量发布检查', { exact: true }).first().waitFor()
  await page
    .getByText(/通过 2 \/ 失败 2 \/ 无法判定 0 \/ 关键项阻断 2/)
    .first()
    .waitFor()
  await page.getByText(/单个测试问题解决不等于放行/).first().waitFor()
  const fullCardText = await page
    .locator('section')
    .filter({ hasText: '问题复验记录（2）' })
    .innerText()
  assert.match(fullCardText, /范围 全量测试/)
  assert.match(fullCardText, /局部通过，待全量/)
  assert.match(fullCardText, /目标样例在全量中通过/)

  const later = await startLive({
    buildId: v1.id,
    selection: { kind: 'selected', pairs: [{ case_id: 'checks', row_id: 'target' }] },
    key: 'ui-later-fail-01',
  })
  await page.getByLabel('已创建的复测运行 ID').fill(later.id)
  await page.getByRole('button', { name: '关联运行' }).click()
  await page.getByText('目标样例仍失败', { exact: true }).first().waitFor()
  const laterCardText = await page
    .locator('section')
    .filter({ hasText: '问题复验记录（3）' })
    .innerText()
  assert.match(laterCardText, /目标样例仍失败/)
  assert.match(laterCardText, /目标样例在全量中通过/)
  await page.getByText(/通过 2 \/ 失败 2 \/ 无法判定 0 \/ 关键项阻断 2/).first().waitFor()

  // 从关联的全量运行反查问题，并回看原始证据与旧运行报告不变。
  await page.goto(`${root}runs/${fullRunId}`)
  await page.getByText('测试问题与复验', { exact: true }).waitFor()
  await page.getByText('复验目标行长度失败', { exact: true }).waitFor()
  await page.getByText('原始失败证据', { exact: true }).waitFor()
  await page.getByText('目标样例在全量中通过', { exact: true }).first().waitFor()
  assert.deepEqual(await api.getRun(origin.id), originRunBefore)
  assert.deepEqual(await api.getGateDecision(origin.id), originGateBefore)
  assert.equal(await api.getReport(origin.id, 'analysis'), originReportBefore)
})

test('预填构建解析区分多已验证修复版本与分页不完整', () => {
  const origin = { id: 'origin-build', build: 'v1', commit: null }
  const other = { id: 'other-build', build: 'v2', commit: null }
  const multiple = runStatus.resolvePrefillBuild({
    selectedId: '',
    items: [origin, other],
    total: 2,
    pending: false,
    error: false,
    originBuildId: origin.id,
    verifiedFixIds: ['fix-a', 'fix-b'],
  })
  assert.equal(multiple.resolution.status, 'empty')
  assert.match(multiple.prompt ?? '', /存在多个已验证修复版本/)
  assert.match(multiple.prompt ?? '', /fix-a/)
  assert.match(multiple.prompt ?? '', /fix-b/)

  const selectedIncomplete = runStatus.resolvePrefillBuild({
    selectedId: 'fix-later',
    items: [origin, other],
    total: 150,
    pending: false,
    error: false,
    originBuildId: origin.id,
    verifiedFixIds: ['fix-later'],
  })
  assert.equal(selectedIncomplete.resolution.status, 'incomplete')
  assert.equal(selectedIncomplete.resolution.value, 'fix-later')
  assert.ok(selectedIncomplete.prompt, '分页不完整时应提示尚未确认')
  assert.doesNotMatch(selectedIncomplete.prompt, /不可选/)
  assert.match(selectedIncomplete.prompt, /未加载|无法确认|尚未加载/)

  const autoIncomplete = runStatus.resolvePrefillBuild({
    selectedId: '',
    items: [origin, other],
    total: 150,
    pending: false,
    error: false,
    originBuildId: origin.id,
    verifiedFixIds: ['fix-later'],
  })
  assert.equal(autoIncomplete.resolution.status, 'incomplete')
  assert.equal(autoIncomplete.resolution.value, 'fix-later')
  assert.ok(autoIncomplete.prompt, '已验证修复版本未加载时应提示确认')
  assert.doesNotMatch(autoIncomplete.prompt, /不可选/)
  assert.match(autoIncomplete.prompt, /未加载|无法确认|尚未加载/)

  const gone = runStatus.resolvePrefillBuild({
    selectedId: '',
    items: [origin, other],
    total: 2,
    pending: false,
    error: false,
    originBuildId: origin.id,
    verifiedFixIds: ['fix-gone'],
  })
  assert.equal(gone.resolution.status, 'invalid')
  assert.match(gone.prompt ?? '', /已不可选/)
})

test('平台复测预填保留原运行环境，不默认切到首项', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'finding_prefill_env',
    worker: true,
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/15',
    },
  })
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

  await api.createSystem({ id: 'env-prefill', name: '环境预填应用' })
  const build = (await api.createBuild('env-prefill', { build: 'v1' })).data
  await api.saveSuiteVersion('env-prefill', {
    name: '环境预填样例',
    cases: [
      {
        id: 'checks',
        name: '固定样例',
        rows: [{ id: 'target', values: { field: 'build', min_length: 99 } }],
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
  await api.request('POST', '/api/v1/environments', {
    body: { id: 'env-origin', name: '原环境', adapter: 'sandbox', config: {} },
    expect: [201],
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  await api.request('POST', '/api/v1/environments', {
    body: { id: 'env-newer', name: '新环境', adapter: 'sandbox', config: {} },
    expect: [201],
  })
  const origin = (
    await api.request('POST', '/api/v1/runs', {
      body: {
        system_id: 'env-prefill',
        build_id: build.id,
        environment_id: 'env-origin',
        suite: { id: 'env-prefill', version: 1 },
        repeats: 1,
        selection: { kind: 'all' },
      },
      headers: { 'Idempotency-Key': 'env-prefill-origin' },
      expect: [202],
    })
  ).data
  await waitUntil(
    async () => (await api.getRun(origin.id)).state === 'FINISHED',
    '隔离 Worker 未在时限内完成运行',
  )
  const trial = (await api.listTrials(origin.id)).items.find(
    (item) => item.verdict === 'FAIL',
  )
  const finding = (
    await api.request('POST', '/api/v1/findings', {
      body: {
        run_id: origin.id,
        trial_id: trial.id,
        check_id: 'length',
        title: '环境预填问题',
      },
      expect: [201],
    })
  ).data
  const prefillUrl = `${root}runs?findingId=${finding.id}&selectionKind=selected`

  await page.goto(prefillUrl)
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () =>
      (await page.getByLabel('运行环境', { exact: true }).locator('option').count()) >= 3,
    '运行环境选项未加载',
  )
  assert.equal(
    await page.getByLabel('运行环境', { exact: true }).inputValue(),
    'env-origin',
    '预填应保留原运行环境而不是默认选中首项',
  )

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
  assert.equal(submitted.environment_id, 'env-origin')
  await page.unroute('**/api/v1/runs')

  const findingPattern = `**/api/v1/findings/${finding.id}`
  let tamper = null
  await page.route(findingPattern, async (route) => {
    if (!tamper) return route.continue()
    const response = await route.fetch()
    const data = await response.json()
    if (tamper === 'missing') delete data.origin.environment_id
    if (tamper === 'removed') data.origin.environment_id = 'removed-env'
    if (tamper === 'adapter') data.origin.conditions.environment_adapter = 'browser'
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(data),
    })
  })

  tamper = 'removed'
  await page.goto(prefillUrl)
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () =>
      (await page.getByLabel('运行环境', { exact: true }).locator('option').count()) >= 3,
    '运行环境选项未加载',
  )
  assert.equal(await page.getByLabel('运行环境', { exact: true }).inputValue(), '')
  await page.getByText(/removed-env.*显式重新选择运行环境/).waitFor()

  tamper = 'missing'
  await page.goto(prefillUrl)
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () =>
      (await page.getByLabel('运行环境', { exact: true }).locator('option').count()) >= 3,
    '运行环境选项未加载',
  )
  assert.equal(await page.getByLabel('运行环境', { exact: true }).inputValue(), '')
  await page.getByText(/原问题缺少原运行环境编号.*显式重新选择运行环境/).waitFor()

  tamper = 'adapter'
  await page.goto(prefillUrl)
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () =>
      (await page.getByLabel('运行环境', { exact: true }).locator('option').count()) >= 1,
    '运行环境选项未加载',
  )
  assert.equal(await page.getByLabel('运行环境', { exact: true }).inputValue(), '')
  await page.getByText(/原运行环境 env-origin 已失效或不适用于当前测试集/).waitFor()

  tamper = 'missing'
  await page.goto(prefillUrl)
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () =>
      (await page.getByLabel('运行环境', { exact: true }).locator('option').count()) >= 1,
    '运行环境选项未加载',
  )
  assert.equal(await page.getByLabel('运行环境', { exact: true }).inputValue(), '')
  await page.getByText(/原问题缺少原运行环境编号.*显式重新选择运行环境/).waitFor()
  await page.getByLabel('运行环境', { exact: true }).selectOption('env-newer')
  await waitUntil(
    async () => (await page.getByLabel('运行环境', { exact: true }).inputValue()) === 'env-newer',
    '显式选择环境后未更新',
  )
  assert.equal(await page.getByText(/显式重新选择运行环境/).count(), 0)
  await page.unroute(findingPattern)
})

test('导入来源从问题预填完成局部与全量复测并自动关联', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'finding_import_retest',
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/15',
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

  await api.createSystem({ id: 'import-retest', name: '导入复验应用' })
  const v1 = (await api.createBuild('import-retest', { build: 'v1' })).data
  const v2 = (await api.createBuild('import-retest', { build: 'v2' })).data
  const v3 = (await api.createBuild('import-retest', { build: 'v3' })).data
  await api.saveSuiteVersion('import-retest', {
    name: '导入复验样例',
    cases: [
      {
        id: 'checks',
        name: '固定样例',
        rows: [
          { id: 'target', values: { object: 'sample-target', expected: 0 } },
          { id: 'other', values: { object: 'sample-other', expected: 0 } },
        ],
        sources: { business: { count: 'int' } },
        checks: [
          {
            id: 'count_matches',
            actual: 'facts.business.count',
            op: 'eq',
            expected: { $: 'row.expected' },
            block: true,
          },
        ],
      },
    ],
  })

  function observations(counts) {
    return counts.map(({ row, object, count, rep }) => ({
      case_id: 'checks',
      row_id: row,
      rep,
      source_id: `${row}-${count}-${rep}`,
      evidence: [
        {
          source: 'business',
          step: 1,
          object,
          observed_at_ms: 1760000400000 + rep,
          facts: { count },
        },
      ],
    }))
  }

  function importPayload(buildId, label, selection, rows) {
    return {
      system_id: 'import-retest',
      build_id: buildId,
      suite: { id: 'import-retest', version: 1 },
      repeats: 2,
      selection,
      source_label: label,
      device: 'desktop',
      data_seed: 'seed-a',
      observations: observations(rows),
    }
  }

  const origin = await api.importRun(
    importPayload(v1.id, 'origin-baseline', { kind: 'all' }, [
      { row: 'target', object: 'sample-target', count: 1, rep: 1 },
      { row: 'target', object: 'sample-target', count: 1, rep: 2 },
      { row: 'other', object: 'sample-other', count: 1, rep: 1 },
      { row: 'other', object: 'sample-other', count: 1, rep: 2 },
    ]),
    'import-retest-origin-01',
  )
  const originTrials = await api.listTrials(origin.id)
  const targetTrial = originTrials.items.find(
    (trial) => trial.row_id === 'target' && trial.rep === 1,
  )
  const finding = (
    await api.request('POST', '/api/v1/findings', {
      body: {
        run_id: origin.id,
        trial_id: targetTrial.id,
        check_id: 'count_matches',
        title: '导入来源目标样例失败',
      },
      expect: [201],
    })
  ).data
  const originReportBefore = await api.getReport(origin.id, 'analysis')

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('导入来源目标样例失败', { exact: true }).waitFor()
  await page.getByRole('link', { name: '预填局部复测（目标样例）' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  const prefillUrl = new URL(page.url())
  assert.equal(prefillUrl.pathname, '/runs/import')
  assert.equal(prefillUrl.searchParams.get('findingId'), finding.id)
  assert.deepEqual([...prefillUrl.searchParams.keys()].sort(), ['findingId', 'selectionKind'])
  assert.ok(!page.url().includes('desktop') && !page.url().includes('seed-a'))
  const localAlertText = await page
    .getByRole('alert')
    .filter({ hasText: '从测试问题预填复测条件' })
    .innerText()
  assert.match(localAlertText, /原被测版本 v1/)
  await waitUntil(
    async () =>
      (await page.getByLabel('被测对象', { exact: true }).inputValue()) === 'import-retest' &&
      (await page.getByLabel('测试集', { exact: true }).inputValue()) === 'import-retest' &&
      (await page.getByLabel('测试集版本', { exact: true }).inputValue()) === '1' &&
      (await page.getByLabel('重复次数（1-10）', { exact: true }).inputValue()) === '2' &&
      (await page.getByLabel('设备（可选）', { exact: true }).inputValue()) === 'desktop' &&
      (await page.getByLabel('数据种子（可选）', { exact: true }).inputValue()) === 'seed-a' &&
      (await page.getByRole('checkbox', { name: /target/ }).isChecked()) &&
      !(await page.getByRole('checkbox', { name: /other/ }).isChecked()),
    '导入局部复测预填未保留原条件、设备、种子与目标行',
  )
  assert.equal(await page.getByLabel('被测版本', { exact: true }).inputValue(), '')
  await page.getByText(/存在多个修复候选版本/).waitFor()
  const candidateOptions = await page
    .getByLabel('被测版本', { exact: true })
    .locator('option')
    .allInnerTexts()
  assert.ok(candidateOptions.some((text) => text.includes('原被测版本（原版复现）')))
  assert.ok(
    candidateOptions.some((text) => text.includes(v2.build) && text.includes('修复候选版本')),
  )
  assert.ok(
    candidateOptions.some((text) => text.includes(v3.build) && text.includes('修复候选版本')),
  )

  await page.getByLabel('被测版本', { exact: true }).selectOption(v2.id)
  await page.getByLabel('来源标识', { exact: true }).fill('retest-local-v2')
  await page.getByLabel('观测记录 JSON 数组（必选）', { exact: true }).fill(
    JSON.stringify(
      observations([
        { row: 'target', object: 'sample-target', count: 0, rep: 1 },
        { row: 'target', object: 'sample-target', count: 0, rep: 2 },
      ]),
    ),
  )
  await page.getByRole('button', { name: '开始导入' }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.doesNotMatch(page.url(), /associateFailed/)
  const localRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  await waitUntil(
    async () =>
      (await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })).data
        .retests.length === 1,
    '导入局部复测未自动关联到原问题',
  )
  let findingState = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.equal(findingState.retests[0].run_id, localRunId)
  assert.equal(findingState.retests[0].build_id, v2.id)
  assert.equal(findingState.retests[0].scope, 'selected')
  assert.equal(findingState.retests[0].state, 'PARTIAL_NOT_REPRODUCED')

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('问题复验记录（1）', { exact: true }).waitFor()
  assert.equal(await api.getRun(localRunId).then((run) => run.build.id), v2.id)
  await page.getByRole('link', { name: '预填全量复测' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () =>
      (await page.getByLabel('被测版本', { exact: true }).inputValue()) === v2.id &&
      (await page.getByLabel('设备（可选）', { exact: true }).inputValue()) === 'desktop' &&
      (await page.getByLabel('数据种子（可选）', { exact: true }).inputValue()) === 'seed-a',
    '全量复测应优先带入已验证修复版本并保留设备与种子',
  )
  const fullAlertText = await page
    .getByRole('alert')
    .filter({ hasText: '从测试问题预填复测条件' })
    .innerText()
  assert.match(fullAlertText, /原被测版本 v1/)
  assert.match(fullAlertText, /已验证修复版本/)
  await page.getByLabel('来源标识', { exact: true }).fill('retest-full-v2')
  await page.getByLabel('观测记录 JSON 数组（必选）', { exact: true }).fill(
    JSON.stringify(
      observations([
        { row: 'target', object: 'sample-target', count: 0, rep: 1 },
        { row: 'target', object: 'sample-target', count: 0, rep: 2 },
        { row: 'other', object: 'sample-other', count: 0, rep: 1 },
        { row: 'other', object: 'sample-other', count: 0, rep: 2 },
      ]),
    ),
  )
  await page.getByRole('button', { name: '开始导入' }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.doesNotMatch(page.url(), /associateFailed/)
  const fullRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  await waitUntil(
    async () =>
      (await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })).data
        .retests.length === 2,
    '导入全量复测未自动关联到原问题',
  )
  findingState = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.deepEqual(
    findingState.retests.map((item) => [item.run_id, item.build_id, item.scope]),
    [
      [localRunId, v2.id, 'selected'],
      [fullRunId, v2.id, 'all'],
    ],
  )
  assert.equal(findingState.retests[1].state, 'FULL_VERIFIED')
  assert.equal(findingState.state, 'FULL_VERIFIED')
  assert.equal(findingState.full_gate.decision, 'CLEAR')

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('问题复验记录（2）', { exact: true }).waitFor()
  await page.getByText('目标样例在全量中通过', { exact: true }).first().waitFor()
  await page.getByText(/通过 4 \/ 失败 0 \/ 无法判定 0 \/ 关键项阻断 0/).first().waitFor()
  assert.equal(await api.getReport(origin.id, 'analysis'), originReportBefore)
  assert.deepEqual(
    await page.getByLabel('已创建的复测运行 ID').inputValue().catch(() => ''),
    '',
  )
})

test('导入复测创建成功但关联失败时可只重试关联并返回原问题', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'finding_import_assoc_fail',
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/15',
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

  let importCreateRequests = 0
  let associationRequests = 0
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/runs/import') {
      importCreateRequests += 1
    }
  })

  await api.createSystem({ id: 'assoc-fail-import', name: '导入关联失败应用' })
  const v1 = (await api.createBuild('assoc-fail-import', { build: 'v1' })).data
  const v2 = (await api.createBuild('assoc-fail-import', { build: 'v2' })).data
  await api.saveSuiteVersion('assoc-fail-import', {
    name: '导入关联失败样例',
    cases: [
      {
        id: 'checks',
        name: '固定样例',
        rows: [
          { id: 'target', values: { object: 'sample-target', expected: 0 } },
          { id: 'other', values: { object: 'sample-other', expected: 0 } },
        ],
        sources: { business: { count: 'int' } },
        checks: [
          {
            id: 'count_matches',
            actual: 'facts.business.count',
            op: 'eq',
            expected: { $: 'row.expected' },
            block: true,
          },
        ],
      },
    ],
  })

  function observations(counts) {
    return counts.map(({ row, object, count, rep }) => ({
      case_id: 'checks',
      row_id: row,
      rep,
      source_id: `${row}-${count}-${rep}`,
      evidence: [
        {
          source: 'business',
          step: 1,
          object,
          observed_at_ms: 1760000400000 + rep,
          facts: { count },
        },
      ],
    }))
  }

  function importPayload(buildId, label, selection, rows) {
    return {
      system_id: 'assoc-fail-import',
      build_id: buildId,
      suite: { id: 'assoc-fail-import', version: 1 },
      repeats: 1,
      selection,
      source_label: label,
      device: 'desktop',
      data_seed: 'seed-a',
      observations: observations(rows),
    }
  }

  const origin = await api.importRun(
    importPayload(v1.id, 'assoc-origin', { kind: 'all' }, [
      { row: 'target', object: 'sample-target', count: 1, rep: 1 },
      { row: 'other', object: 'sample-other', count: 1, rep: 1 },
    ]),
    'assoc-fail-origin-01',
  )
  const originTrials = await api.listTrials(origin.id)
  const targetTrial = originTrials.items.find((trial) => trial.row_id === 'target')
  const finding = (
    await api.request('POST', '/api/v1/findings', {
      body: {
        run_id: origin.id,
        trial_id: targetTrial.id,
        check_id: 'count_matches',
        title: '导入关联失败目标行',
      },
      expect: [201],
    })
  ).data
  const runsBefore = (
    await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })
  ).data.total

  const associationPattern = '**/api/v1/findings/*/retests'
  await page.route(associationPattern, async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue()
      return
    }
    associationRequests += 1
    if (associationRequests === 1) {
      await route.fetch()
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'INTERNAL_ERROR',
          message: '网关响应丢失',
          field: null,
          retryable: true,
        }),
      })
      return
    }
    if (associationRequests === 2) {
      await route.fulfill({
        status: 422,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'RETEST_MISMATCH',
          message: '关联运行与被测执行条件不一致：数据种子(data_seed)',
          field: 'run_id',
          retryable: false,
        }),
      })
      return
    }
    await route.continue()
  })

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('导入关联失败目标行', { exact: true }).waitFor()
  await page.getByRole('link', { name: '预填局部复测（目标样例）' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () => (await page.getByLabel('被测版本', { exact: true }).inputValue()) === v2.id,
    '局部复测预填唯一修复版本未加载',
  )
  await page.getByLabel('来源标识', { exact: true }).fill('assoc-local-v2')
  await page.getByLabel('观测记录 JSON 数组（必选）', { exact: true }).fill(
    JSON.stringify(observations([{ row: 'target', object: 'sample-target', count: 0, rep: 1 }])),
  )
  await page.getByRole('button', { name: '开始导入' }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  const localRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  assert.equal(importCreateRequests, 1)
  assert.equal(associationRequests, 1)
  await waitUntil(
    async () =>
      (await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })).data
        .retests.length === 1,
    '关联响应丢失后服务器应已保存唯一关联',
  )
  await page.getByText(/已关联到测试问题/).waitFor()
  assert.equal(associationRequests, 1)
  assert.equal(
    (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })).data.total,
    runsBefore + 1,
  )
  await page.reload()
  await page.getByText(/已关联到测试问题/).waitFor()
  assert.equal(associationRequests, 1)
  assert.equal(importCreateRequests, 1)
  const returnLink = page.getByRole('link', { name: '返回原问题' })
  await returnLink.waitFor()
  assert.ok((await returnLink.getAttribute('href')).includes(`/runs/${origin.id}`))
  await returnLink.click()
  await page.waitForURL(new RegExp(`/runs/${origin.id}(?:$|[?#])`))
  await page.getByText('问题复验记录（1）', { exact: true }).waitFor()
  assert.equal(await api.getRun(localRunId).then((run) => run.build.id), v2.id)
  assert.equal(
    (await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })).data.state,
    'PARTIAL_NOT_REPRODUCED',
  )

  await page.getByRole('link', { name: '预填全量复测' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () => (await page.getByLabel('被测版本', { exact: true }).inputValue()) === v2.id,
    '全量复测未带入已验证修复版本',
  )
  const fullRows = [
    { row: 'target', object: 'sample-target', count: 0, rep: 1 },
    { row: 'other', object: 'sample-other', count: 0, rep: 1 },
  ]
  await page.getByLabel('来源标识', { exact: true }).fill('assoc-full-v2')
  await page.getByLabel('观测记录 JSON 数组（必选）', { exact: true }).fill(
    JSON.stringify(observations(fullRows)),
  )
  await page.getByRole('button', { name: '开始导入' }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  const fullRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  assert.equal(importCreateRequests, 2)
  assert.equal(associationRequests, 2)
  const runsAfterFailure = (
    await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })
  ).data.total
  assert.equal(runsAfterFailure, runsBefore + 2)
  await page.getByText(/自动关联到测试问题失败/).waitFor()
  await page.getByText(/数据种子/).waitFor()
  await page.getByText(/拒绝|失败/).first().waitFor()
  assert.equal(
    (await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })).data
      .retests.length,
    1,
  )
  const retryButton = page.getByRole('button', { name: '重试关联' })
  await retryButton.waitFor()
  assert.equal(
    (await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })).data.state,
    'PARTIAL_NOT_REPRODUCED',
  )
  assert.equal(
    (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })).data.total,
    runsAfterFailure,
  )

  await retryButton.click()
  await page.waitForURL(new RegExp(`/runs/${origin.id}(?:$|[?#])`))
  await page.getByText('问题复验记录（2）', { exact: true }).waitFor()
  await page.getByText('目标样例在全量中通过', { exact: true }).first().waitFor()
  assert.equal(importCreateRequests, 2)
  assert.equal(associationRequests, 3)
  const finalRuns = await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })
  assert.equal(finalRuns.data.total, runsAfterFailure)
  const finalFinding = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.deepEqual(
    finalFinding.retests.map((item) => [item.run_id, item.build_id, item.scope]),
    [
      [localRunId, v2.id, 'selected'],
      [fullRunId, v2.id, 'all'],
    ],
  )
  assert.equal(finalFinding.state, 'FULL_VERIFIED')
})

test('预填以服务端原条件为准，缺失不匹配时说明原因并可重选', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'finding_prefill_guard',
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/15',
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

  await api.createSystem({ id: 'prefill-guard', name: '预填核对应用' })
  const v1 = (await api.createBuild('prefill-guard', { build: 'v1' })).data
  const v2 = (await api.createBuild('prefill-guard', { build: 'v2' })).data
  await api.saveSuiteVersion('prefill-guard', {
    name: '预填核对样例',
    cases: [
      {
        id: 'checks',
        name: '固定样例',
        rows: [
          { id: 'target', values: { object: 'sample-target', expected: 0 } },
          { id: 'other', values: { object: 'sample-other', expected: 0 } },
        ],
        sources: { business: { count: 'int' } },
        checks: [
          {
            id: 'count_matches',
            actual: 'facts.business.count',
            op: 'eq',
            expected: { $: 'row.expected' },
            block: true,
          },
        ],
      },
    ],
  })

  function observations(row, object, count, repeats) {
    return Array.from({ length: repeats }, (_, index) => {
      const rep = index + 1
      return {
        case_id: 'checks',
        row_id: row,
        rep,
        source_id: `${row}-${count}-${rep}`,
        evidence: [
          {
            source: 'business',
            step: 1,
            object,
            observed_at_ms: 1760000400000 + rep,
            facts: { count },
          },
        ],
      }
    })
  }

  function importPayload(buildId, label, repeats, device, seed, rows) {
    return {
      system_id: 'prefill-guard',
      build_id: buildId,
      suite: { id: 'prefill-guard', version: 1 },
      repeats,
      selection: { kind: 'all' },
      source_label: label,
      device,
      data_seed: seed,
      observations: rows,
    }
  }

  const origin = await api.importRun(
    importPayload(v1.id, 'guard-origin-a', 2, 'desktop', 'seed-a', [
      ...observations('target', 'sample-target', 1, 2),
      ...observations('other', 'sample-other', 1, 2),
    ]),
    'prefill-guard-origin-a',
  )
  const originTrial = (await api.listTrials(origin.id)).items.find(
    (trial) => trial.row_id === 'target' && trial.rep === 1,
  )
  const finding = (
    await api.request('POST', '/api/v1/findings', {
      body: {
        run_id: origin.id,
        trial_id: originTrial.id,
        check_id: 'count_matches',
        title: '预填核对问题甲',
      },
      expect: [201],
    })
  ).data

  const originB = await api.importRun(
    importPayload(v1.id, 'guard-origin-b', 1, 'mobile', 'seed-b', [
      ...observations('target', 'sample-target', 1, 1),
      ...observations('other', 'sample-other', 1, 1),
    ]),
    'prefill-guard-origin-b',
  )
  const originBTrial = (await api.listTrials(originB.id)).items.find(
    (trial) => trial.row_id === 'target',
  )
  const findingB = (
    await api.request('POST', '/api/v1/findings', {
      body: {
        run_id: originB.id,
        trial_id: originBTrial.id,
        check_id: 'count_matches',
        title: '预填核对问题乙',
      },
      expect: [201],
    })
  ).data

  // 链接中夹带与原问题不一致的条件时拒绝预填并允许重新选择。
  await page.goto(
    `${root}runs/import?findingId=${finding.id}&selectionKind=selected&systemId=wrong-system`,
  )
  await page.getByText(/预填参数与服务器原问题条件不一致/).waitFor()
  await page.getByRole('link', { name: '返回原运行' }).waitFor()
  const reselect = page.getByRole('link', { name: '重新选择' })
  await reselect.waitFor()
  assert.equal(await reselect.getAttribute('href'), '/runs/import')
  assert.equal(await page.getByLabel('被测对象', { exact: true }).count(), 0)

  const findingPattern = `**/api/v1/findings/${finding.id}`
  let tamper = null
  await page.route(findingPattern, async (route) => {
    if (!tamper) {
      await route.continue()
      return
    }
    if (tamper === 'missing') {
      const response = await route.fetch()
      const data = await response.json()
      delete data.origin.conditions.repeats
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(data),
      })
      return
    }
    if (tamper === 'mismatch') {
      const response = await route.fetch()
      const data = await response.json()
      data.origin.conditions.system_id = 'other-system'
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(data),
      })
      return
    }
    if (tamper === 'gone') {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'NOT_FOUND',
          message: '测试问题不存在',
          field: null,
          retryable: false,
        }),
      })
      return
    }
    await route.continue()
  })

  tamper = 'missing'
  await page.goto(`${root}runs/import?findingId=${finding.id}&selectionKind=selected`)
  await page.getByText(/原问题缺少有效的原测试条件/).waitFor()
  assert.equal(await page.getByLabel('被测对象', { exact: true }).count(), 0)
  await page.getByRole('link', { name: '重新选择' }).waitFor()

  tamper = 'mismatch'
  await page.goto(`${root}runs/import?findingId=${finding.id}&selectionKind=selected`)
  await page.getByText(/原问题记录与原运行条件不一致/).waitFor()
  assert.equal(await page.getByLabel('被测对象', { exact: true }).count(), 0)

  tamper = 'gone'
  await page.goto(`${root}runs/import?findingId=${finding.id}&selectionKind=selected`)
  await page.getByText(/未取得原问题记录/).waitFor()
  await page.getByRole('link', { name: '重新选择' }).waitFor()
  assert.equal(await page.getByLabel('被测对象', { exact: true }).count(), 0)

  tamper = null
  await page.unroute(findingPattern)

  // 局部复测已有已验证修复版本，但该版本已不可选时提示重选，不静默切回原版。
  await new Promise((resolve) => setTimeout(resolve, 30))
  const localPass = await api.importRun(
    {
      system_id: 'prefill-guard',
      build_id: v2.id,
      suite: { id: 'prefill-guard', version: 1 },
      repeats: 2,
      selection: { kind: 'selected', pairs: [{ case_id: 'checks', row_id: 'target' }] },
      source_label: 'guard-local-v2',
      device: 'desktop',
      data_seed: 'seed-a',
      observations: observations('target', 'sample-target', 0, 2),
    },
    'prefill-guard-local-v2',
  )
  await api.request('POST', `/api/v1/findings/${finding.id}/retests`, {
    body: { run_id: localPass.id },
    expect: [201],
  })
  const buildsPattern = '**/api/v1/systems/prefill-guard/builds*'
  await page.route(buildsPattern, async (route) => {
    const response = await route.fetch()
    const data = await response.json()
    data.items = data.items.filter((item) => item.id !== v2.id)
    data.total = data.items.length
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(data),
    })
  })
  await page.goto(`${root}runs/import?findingId=${finding.id}&selectionKind=all`)
  await page.getByText(/已验证修复版本.*已不可选，请重新选择被测版本/).waitFor()
  await waitUntil(
    async () => (await page.getByLabel('被测版本', { exact: true }).inputValue()) === '',
    '已验证修复版本不可选时不应静默切回原失败版本',
  )
  await page.unroute(buildsPattern)

  // 唯一已验证修复版本不在已加载分页中时显示未确认并阻断提交，不提示“已不可选”。
  let incompleteImportPosts = 0
  const countIncompleteImport = (request) => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/api/v1/runs/import'
    ) {
      incompleteImportPosts += 1
    }
  }
  page.on('request', countIncompleteImport)
  await page.route(buildsPattern, async (route) => {
    const response = await route.fetch()
    const data = await response.json()
    data.items = data.items.filter((item) => item.id !== v2.id)
    data.total = 150
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(data),
    })
  })
  await page.goto(`${root}runs/import?findingId=${finding.id}&selectionKind=all`)
  await page.getByText(/已验证修复版本.*尚未加载到当前分页选项中/).waitFor()
  assert.doesNotMatch(await page.locator('form').innerText(), /已不可选/)
  await page.getByRole('button', { name: '开始导入' }).click()
  await page.waitForTimeout(200)
  assert.equal(incompleteImportPosts, 0)
  assert.match(page.url(), /\/runs\/import/)
  await page.unroute(buildsPattern)
  page.off('request', countIncompleteImport)

  // 显式选择原版复现（同版本）仍可完成并关联为仍复现。
  await page.goto(`${root}runs/import?findingId=${finding.id}&selectionKind=selected`)
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () => (await page.getByLabel('被测版本', { exact: true }).inputValue()) === v2.id,
    '修复候选版本未加载',
  )
  await page.getByLabel('被测版本', { exact: true }).selectOption(v1.id)
  await page.getByLabel('来源标识', { exact: true }).fill('guard-origin-repro')
  await page.getByLabel('观测记录 JSON 数组（必选）', { exact: true }).fill(
    JSON.stringify(observations('target', 'sample-target', 1, 2)),
  )
  await page.getByRole('button', { name: '开始导入' }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.doesNotMatch(page.url(), /associateFailed/)
  const reproRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  await waitUntil(
    async () =>
      (await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })).data
        .retests.length === 2,
    '同版本显式复现未关联到原问题',
  )
  const reproFinding = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.equal(reproFinding.retests[1].run_id, reproRunId)
  assert.equal(reproFinding.retests[1].build_id, v1.id)
  assert.equal(reproFinding.retests[1].state, 'STILL_REPRODUCING')

  // 切换到另一个问题时不带入上一个问题的预填内容。
  await page.goto(`${root}runs/import?findingId=${findingB.id}&selectionKind=selected`)
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () =>
      (await page.getByLabel('重复次数（1-10）', { exact: true }).inputValue()) === '1' &&
      (await page.getByLabel('设备（可选）', { exact: true }).inputValue()) === 'mobile' &&
      (await page.getByLabel('数据种子（可选）', { exact: true }).inputValue()) === 'seed-b' &&
      (await page.getByLabel('来源标识', { exact: true }).inputValue()) === '' &&
      (await page.getByLabel('观测记录 JSON 数组（必选）', { exact: true }).inputValue()) === '',
    '切换问题后仍带入上一个问题的内容',
  )
})

test('同一试验的两项失败检查可分别建立问题', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'finding_two_checks',
    worker: true,
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/15',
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

  await api.createSystem({ id: 'two-config', name: '双失败检查' })
  const build = (await api.createBuild('two-config', { build: 'v1' })).data
  await api.saveSuiteVersion('two-checks', {
    name: '双失败检查样例',
    cases: [
      {
        id: 'sample',
        name: '固定样例',
        rows: [{ id: 'target', values: {} }],
        steps: [
          {
            id: 'read',
            uses: 'build.field@1',
            role: 'reader',
            args: { field: 'commit' },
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
          {
            id: 'length',
            actual: 'facts.inspect.length',
            op: 'gte',
            expected: 7,
            block: true,
          },
        ],
      },
    ],
  })

  const run = (
    await api.request('POST', '/api/v1/runs', {
      body: {
        system_id: 'two-config',
        build_id: build.id,
        environment_id: 'sandbox',
        suite: { id: 'two-checks', version: 1 },
        repeats: 1,
        selection: { kind: 'all' },
      },
      headers: { 'Idempotency-Key': 'two-checks-origin' },
      expect: [202],
    })
  ).data
  await waitUntil(
    async () => (await api.getRun(run.id)).state === 'FINISHED',
    '隔离 Worker 未在时限内完成运行',
  )

  await page.goto(`${root}runs/${run.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  await page.getByRole('row').filter({ hasText: 'target' }).first().click()
  const createButtons = page.getByRole('button', { name: '建立测试问题' })
  await createButtons.first().waitFor()
  assert.equal(await createButtons.count(), 2)
  const [firstCheckId, secondCheckId] = ['present', 'length']

  await createButtons.nth(0).click()
  assert.equal(
    await page.getByLabel('测试问题标题', { exact: true }).inputValue(),
    `检查项 ${firstCheckId} 失败`,
  )
  await page.getByLabel('测试问题标题', { exact: true }).fill('第一项失败')
  await page.getByRole('button', { name: '保存测试问题' }).click()
  await page.getByText('第一项失败', { exact: true }).waitFor()

  await createButtons.nth(1).click()
  assert.equal(
    await page.getByLabel('测试问题标题', { exact: true }).inputValue(),
    `检查项 ${secondCheckId} 失败`,
  )
  await page.getByLabel('测试问题标题', { exact: true }).fill('第二项失败')
  await page.getByRole('button', { name: '保存测试问题' }).click()
  await page.getByText('第二项失败', { exact: true }).waitFor()

  const findings = await api.request('GET', `/api/v1/findings?run_id=${run.id}`, {
    expect: [200],
  })
  const checkIds = findings.data.items.map((finding) => finding.origin.check.id).sort()
  assert.deepEqual(checkIds, [firstCheckId, secondCheckId].sort())
})

test('自动关联失败时保留已创建运行并可只重试关联', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'finding_associate_fail',
    worker: true,
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/15',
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

  await api.createSystem({ id: 'retest-assoc-fail', name: '关联失败应用' })
  const v1 = (await api.createBuild('retest-assoc-fail', { build: 'v1' })).data
  const v2 = (await api.createBuild('retest-assoc-fail', { build: 'v2', commit: 'b123456' })).data
  await api.saveSuiteVersion('retest-assoc-fail', {
    name: '自动关联失败样例',
    cases: [
      {
        id: 'checks',
        name: '固定样例',
        rows: [{ id: 'target', values: { field: 'commit', min_length: 7 } }],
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

  const origin = (
    await api.request('POST', '/api/v1/runs', {
      body: {
        system_id: 'retest-assoc-fail',
        build_id: v1.id,
        environment_id: 'sandbox',
        suite: { id: 'retest-assoc-fail', version: 1 },
        repeats: 1,
        selection: { kind: 'all' },
      },
      headers: { 'Idempotency-Key': 'assoc-fail-origin' },
      expect: [202],
    })
  ).data
  await waitUntil(
    async () => (await api.getRun(origin.id)).state === 'FINISHED',
    '隔离 Worker 未在时限内完成运行',
  )

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  await page.getByRole('row').filter({ hasText: 'target' }).first().click()
  await page.getByRole('button', { name: '建立测试问题' }).first().click()
  await page.getByLabel('测试问题标题', { exact: true }).fill('关联失败目标行')
  await page.getByRole('button', { name: '保存测试问题' }).click()
  await page.getByText('关联失败目标行', { exact: true }).waitFor()
  const finding = (
    await api.request('GET', `/api/v1/findings?run_id=${origin.id}`, { expect: [200] })
  ).data.items[0]
  const runsBefore = (
    await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })
  ).data.total

  const retestsPattern = '**/api/v1/findings/*/retests'
  let failedOnce = false
  await page.route(retestsPattern, async (route) => {
    if (route.request().method() === 'POST' && !failedOnce) {
      failedOnce = true
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'INTERNAL_ERROR',
          message: '自动关联暂时失败',
          field: null,
          retryable: true,
        }),
      })
      return
    }
    await route.continue()
  })

  await page.getByRole('link', { name: '预填局部复测（目标样例）' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () => (await page.getByLabel('被测版本', { exact: true }).inputValue()) === v2.id,
    '局部复测预填唯一修复候选版本未加载',
  )
  await page.getByRole('button', { name: '开始测试' }).click()
  await page.waitForURL(/\/runs\/run_/)
  const retestRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  assert.notEqual(retestRunId, origin.id)

  await page.getByText(/新运行已创建，但自动关联到测试问题失败/).waitFor()
  await page.getByText(retestRunId, { exact: true }).first().waitFor()
  const returnLink = page.getByRole('link', { name: '返回原问题' })
  await returnLink.waitFor()
  assert.match(await returnLink.getAttribute('href'), new RegExp(`/runs/${origin.id}`))
  const retryButton = page.getByRole('button', { name: '重试关联' })
  await retryButton.waitFor()

  const unassociated = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.equal(unassociated.retests.length, 0)
  const runsAfter = (
    await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })
  ).data.total
  assert.equal(runsAfter, runsBefore + 1)
  await waitUntil(
    async () => (await api.getRun(retestRunId)).state === 'FINISHED',
    '关联失败后保留的复测运行未完成',
  )

  await page.unroute(retestsPattern)
  await retryButton.click()
  await page.waitForURL(new RegExp(`/runs/${origin.id}(?:$|[?#])`))
  await page.getByText('关联失败目标行', { exact: true }).waitFor()
  await page.getByText('问题复验记录（1）', { exact: true }).waitFor()
  await page.getByText('局部通过，待全量').first().waitFor()
  assert.equal(
    (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })).data.total,
    runsAfter,
  )
})
