import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'
import * as runStatus from '../src/lib/run-status.ts'

const SYSTEM_ID = 'retest-app'
const SUITE_ID = 'retest'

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
  assert.match(findingCardText, /运行来源 平台执行/)
  assert.match(findingCardText, /执行方式 检查登记信息/)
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

test('从失败收录回归：原版与最新预期不同仍取原版、已收录不重复、冲突不污染旧报告', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'collect_regression',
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

  await api.createSystem({ id: 'collect-app', name: '收录回归应用' })
  const build = (await api.createBuild('collect-app', { build: 'v1' })).data
  const suiteV1 = {
    name: '订单数量回归样例',
    goal: '核对完整观察窗口内的订单创建数量',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'orders',
        name: '订单核对',
        rows: [
          { id: 'target', values: { object: '订单-甲', expected: 0 } },
          { id: 'other', values: { object: '订单-乙', expected: 0 } },
        ],
        sources: { business: { count: 'int' } },
        checks: [
          {
            id: 'count_matches',
            actual: 'facts.business.count',
            op: 'eq',
            expected: { $: 'row.expected' },
            block: true,
            depends_on_window: true,
          },
        ],
      },
    ],
  }
  await api.saveSuiteVersion('collect-regression', suiteV1)
  const suiteV2 = {
    ...structuredClone(suiteV1),
    cases: [
      {
        ...structuredClone(suiteV1.cases[0]),
        rows: [{ id: 'target', values: { object: '订单-甲', expected: 5 } }],
        checks: [
          ...structuredClone(suiteV1.cases[0].checks),
          {
            id: 'latest_only',
            actual: 'facts.business.count',
            op: 'lte',
            expected: 10,
            block: false,
          },
        ],
      },
    ],
  }
  const observations = [
    {
      case_id: 'orders',
      row_id: 'target',
      rep: 1,
      source_id: 'origin-target',
      evidence: [
        {
          source: 'business',
          step: 1,
          object: '订单-甲',
          observed_at_ms: 1760000400001,
          facts: { count: 1 },
          window_completeness: 'complete',
        },
      ],
    },
    {
      case_id: 'orders',
      row_id: 'other',
      rep: 1,
      source_id: 'origin-other',
      evidence: [
        {
          source: 'business',
          step: 1,
          object: '订单-乙',
          observed_at_ms: 1760000400002,
          facts: { count: 1 },
          window_completeness: 'complete',
        },
      ],
    },
  ]
  const origin = await api.importRun(
    {
      system_id: 'collect-app',
      build_id: build.id,
      suite: { id: 'collect-regression', version: 1 },
      repeats: 1,
      selection: { kind: 'all' },
      source_label: 'collect-origin',
      observations,
    },
    'collect-regression-origin-01',
  )
  const originTrials = await api.listTrials(origin.id)
  const targetTrial = originTrials.items.find((trial) => trial.row_id === 'target')
  const finding = (
    await api.request('POST', '/api/v1/findings', {
      body: {
        run_id: origin.id,
        trial_id: targetTrial.id,
        check_id: 'count_matches',
        title: '订单数量回归问题',
      },
      expect: [201],
    })
  ).data
  await api.saveSuiteVersion('collect-regression', suiteV2, 1)

  const originRunBefore = await api.getRun(origin.id)
  const originGateBefore = await api.getGateDecision(origin.id)
  const originReportBefore = await api.getReport(origin.id, 'analysis')
  const findingBefore = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  const runsBefore = (
    await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })
  ).data.total
  const suiteV1Before = await api.getSuiteVersion('collect-regression', 1)
  const suiteV2Before = await api.getSuiteVersion('collect-regression', 2)

  const versionRequests = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname.startsWith('/api/v1/suites/collect-regression/versions/')) {
      versionRequests.push(url.pathname)
    }
  })

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('订单数量回归问题', { exact: true }).waitFor()
  await page.getByRole('button', { name: '从测试问题收录回归用例' }).click()
  const collect = page.getByRole('region', { name: '收录为回归用例' })
  await collect.getByText('收录预览', { exact: true }).waitFor()
  assert.ok(
    versionRequests.includes('/api/v1/suites/collect-regression/versions/1'),
    '应收录时读取原运行冻结的测试集版本 v1',
  )
  assert.ok(
    !versionRequests.includes('/api/v1/suites/collect-regression/versions/2'),
    '不得改用最新版 v2',
  )
  const expectedRow = collect.getByRole('row').filter({ hasText: 'expected' })
  assert.match(await expectedRow.innerText(), /期望显示/)
  assert.match(await expectedRow.innerText(), /0/)
  assert.doesNotMatch(await expectedRow.innerText(), /5/)
  const collectText = await collect.innerText()
  assert.match(collectText, /目标检查项/)
  assert.match(collectText, /count_matches/)
  assert.match(collectText, /依赖完整观察窗口/)
  assert.doesNotMatch(collectText, /latest_only/)
  assert.match(collectText, /原测试集版本 collect-regression v1/)
  assert.ok(
    await collect.getByRole('link', { name: /复测原版本（v1）/ }).getAttribute('href').then((href) =>
      href?.startsWith('/runs/import?'),
    ),
  )

  await collect.getByRole('button', { name: '确认收录到草稿' }).click()
  await collect.getByText('已收录到回归草稿', { exact: true }).waitFor()
  let drafts = (
    await api.request('GET', '/api/v1/suite-drafts?kind=manual&target_suite_id=collect-regression', {
      expect: [200],
    })
  ).data
  assert.equal(drafts.total, 1)
  const createdDraft = drafts.items[0]
  assert.equal(createdDraft.kind, 'manual')
  assert.equal(createdDraft.target_suite_id, 'collect-regression')
  assert.equal(createdDraft.base_version, 1)
  assert.equal(createdDraft.source, null)
  assert.equal(createdDraft.published, null)
  assert.deepEqual(createdDraft.content.spec.cases.map((item) => item.id), ['orders'])
  assert.deepEqual(createdDraft.content.spec.cases[0].rows, [
    { id: 'target', values: { object: '订单-甲', expected: 0 } },
  ])
  assert.deepEqual(createdDraft.content.spec.cases[0].checks, suiteV1.cases[0].checks)
  assert.deepEqual(createdDraft.content.spec.cases[0].sources, suiteV1.cases[0].sources)
  assert.equal(createdDraft.content.spec.execution_binding, 'external_sources')
  assert.deepEqual(createdDraft.content.ui.regressionSources, [
    {
      run_id: origin.id,
      trial_id: targetTrial.id,
      finding_id: finding.id,
      check_id: 'count_matches',
      case_id: 'orders',
      row_id: 'target',
      suite_id: 'collect-regression',
      suite_version: 1,
      rep: 1,
    },
  ])
  assert.equal((await api.getSuiteVersion('collect-regression', 3)).status, 404)
  assert.equal((await api.getSuiteVersion('collect-regression', 1)).data.spec.name, suiteV1.name)
  assert.deepEqual(await api.getRun(origin.id), originRunBefore)
  assert.deepEqual(await api.getGateDecision(origin.id), originGateBefore)
  assert.equal(await api.getReport(origin.id, 'analysis'), originReportBefore)
  assert.deepEqual(
    (await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })).data,
    findingBefore,
  )

  // 编辑期间在清单里保留草稿级来源回链，可跳回原运行。
  await page.goto(`${root}suites/collect-regression`)
  await page.getByText('本测试集草稿', { exact: true }).waitFor()
  await page
    .getByRole('row')
    .filter({ hasText: createdDraft.id })
    .getByRole('button', { name: '继续编辑草稿' })
    .click()
  await page.getByLabel('测试集名称', { exact: true }).waitFor()
  const backlinkRegion = page.getByRole('region', { name: '草稿级来源回链' })
  await backlinkRegion.getByText('收录来源（草稿级回链）', { exact: true }).waitFor()
  const backlinkText = await backlinkRegion.innerText()
  assert.match(backlinkText, new RegExp(`原运行 ${origin.id}`))
  assert.match(backlinkText, new RegExp(`样例测试 ${targetTrial.id}`))
  assert.match(backlinkText, new RegExp(`测试问题 ${finding.id}`))
  assert.match(backlinkText, /检查项 count_matches/)
  assert.match(backlinkText, /原样例 orders\/target 第 1 次/)
  assert.match(backlinkText, /原测试集版本 collect-regression v1/)
  assert.equal(
    await backlinkRegion.getByRole('link', { name: `原运行 ${origin.id}` }).getAttribute('href'),
    `/runs/${origin.id}`,
  )

  // 已收录不重复：重新打开并选择该草稿时显示已收录，确认不可用。
  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('订单数量回归问题', { exact: true }).waitFor()
  await page.getByRole('button', { name: '从测试问题收录回归用例' }).click()
  const duplicateForm = page.getByRole('region', { name: '收录为回归用例' })
  await duplicateForm.getByText('收录预览', { exact: true }).waitFor()
  await duplicateForm.getByLabel('目标草稿', { exact: true }).selectOption(createdDraft.id)
  await duplicateForm.getByText('已收录', { exact: true }).waitFor()
  const duplicateConfirm = duplicateForm.getByRole('button', { name: '确认收录到草稿' })
  assert.equal(await duplicateConfirm.isDisabled(), true)
  assert.match(
    await duplicateForm.getByRole('alert').filter({ hasText: '已收录' }).innerText(),
    /orders.*target|target.*orders/,
  )
  assert.equal(
    (await api.request('GET', `/api/v1/suite-drafts/${createdDraft.id}`, { expect: [200] })).data
      .revision,
    1,
  )

  // 修改成新样例：稳定编号、保留引用并写入已有草稿。
  await duplicateForm.getByRole('button', { name: '修改为新样例' }).click()
  const rowIdInput = duplicateForm.getByLabel('新样例编号', { exact: true })
  await waitUntil(async () => (await rowIdInput.inputValue()) === 'target-2', '新样例未分配稳定编号')
  await duplicateForm.getByLabel('期望显示', { exact: true }).fill('2')
  await duplicateForm.getByText(/（新样例）/).waitFor()
  await duplicateForm.getByRole('button', { name: '确认收录到草稿' }).click()
  await duplicateForm.getByText('已收录到回归草稿', { exact: true }).waitFor()
  const afterVariant = (
    await api.request('GET', `/api/v1/suite-drafts/${createdDraft.id}`, { expect: [200] })
  ).data
  assert.equal(afterVariant.revision, 2)
  assert.deepEqual(afterVariant.content.spec.cases[0].rows, [
    { id: 'target', values: { object: '订单-甲', expected: 0 } },
    { id: 'target-2', values: { object: '订单-甲', expected: 2 } },
  ])
  assert.deepEqual(afterVariant.content.spec.cases[0].checks, suiteV1.cases[0].checks)
  assert.deepEqual(afterVariant.content.ui.regressionSources, createdDraft.content.ui.regressionSources)

  // 失败样例详情也能进入收录；取消不写入任何内容。
  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('订单数量回归问题', { exact: true }).waitFor()
  await page.getByRole('row').filter({ hasText: 'target' }).first().click()
  await page.getByText('样例输入', { exact: true }).waitFor()
  await page.getByRole('button', { name: '收录为回归', exact: true }).first().click()
  const trialCollect = page.getByRole('region', { name: '收录为回归用例' })
  await trialCollect.getByText('收录预览', { exact: true }).waitFor()
  const trialCollectText = await trialCollect.innerText()
  assert.match(trialCollectText, /样例测试/)
  assert.doesNotMatch(trialCollectText, new RegExp(`测试问题 ${finding.id}`))
  await trialCollect.getByRole('button', { name: '取消', exact: true }).click()
  await trialCollect.waitFor({ state: 'detached' })
  const afterCancel = (
    await api.request('GET', `/api/v1/suite-drafts/${createdDraft.id}`, { expect: [200] })
  ).data
  assert.deepEqual(afterCancel, afterVariant)

  // 目标草稿有新修订：保留本地预览并要求重新核对，冲突不覆盖草稿也不污染旧报告。
  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('订单数量回归问题', { exact: true }).waitFor()
  await page.getByRole('button', { name: '从测试问题收录回归用例' }).click()
  const conflictForm = page.getByRole('region', { name: '收录为回归用例' })
  await conflictForm.getByText('收录预览', { exact: true }).waitFor()
  await conflictForm.getByLabel('目标草稿', { exact: true }).selectOption(createdDraft.id)
  await conflictForm.getByText('已收录', { exact: true }).waitFor()
  await conflictForm.getByRole('button', { name: '修改为新样例' }).click()
  await conflictForm.getByLabel('期望显示', { exact: true }).fill('7')
  await conflictForm.getByText(/target-3/).first().waitFor()

  const externalContent = structuredClone(afterVariant.content)
  externalContent.spec.name = '其他会话已更新的回归草稿'
  const externalUpdate = (
    await api.request('PUT', `/api/v1/suite-drafts/${createdDraft.id}`, {
      body: {
        expected_revision: afterVariant.revision,
        target_suite_id: createdDraft.target_suite_id,
        base_version: createdDraft.base_version,
        content: externalContent,
        source: null,
      },
      expect: [200],
    })
  ).data
  assert.equal(externalUpdate.revision, 3)

  await conflictForm.getByRole('button', { name: '确认收录到草稿' }).click()
  await conflictForm.getByText('目标草稿已有新修订', { exact: true }).waitFor()
  await conflictForm
    .getByText('草稿已被更新，请重新核对；当前预览已保留。', { exact: true })
    .waitFor()
  assert.equal(await conflictForm.getByLabel('期望显示', { exact: true }).inputValue(), '7')
  await conflictForm.getByText('收录预览', { exact: true }).waitFor()
  assert.equal(
    await conflictForm.getByRole('button', { name: '确认收录到草稿' }).isDisabled(),
    true,
  )
  const afterConflict = (
    await api.request('GET', `/api/v1/suite-drafts/${createdDraft.id}`, { expect: [200] })
  ).data
  assert.equal(afterConflict.revision, 3)
  assert.equal(afterConflict.content.spec.name, '其他会话已更新的回归草稿')
  assert.equal(afterConflict.content.spec.cases[0].rows.length, 2)

  await conflictForm.getByRole('button', { name: '重新核对' }).click()
  await waitUntil(
    async () =>
      !(await conflictForm.getByRole('button', { name: '确认收录到草稿' }).isDisabled()),
    '重新核对后应可再次确认',
  )
  assert.equal(await conflictForm.getByLabel('期望显示', { exact: true }).inputValue(), '7')
  await conflictForm.getByRole('button', { name: '确认收录到草稿' }).click()
  await conflictForm.getByText('已收录到回归草稿', { exact: true }).waitFor()
  const finalDraft = (
    await api.request('GET', `/api/v1/suite-drafts/${createdDraft.id}`, { expect: [200] })
  ).data
  assert.equal(finalDraft.revision, 4)
  assert.equal(finalDraft.content.spec.name, '其他会话已更新的回归草稿')
  assert.deepEqual(finalDraft.content.spec.cases[0].rows, [
    { id: 'target', values: { object: '订单-甲', expected: 0 } },
    { id: 'target-2', values: { object: '订单-甲', expected: 2 } },
    { id: 'target-3', values: { object: '订单-甲', expected: 7 } },
  ])
  assert.deepEqual(finalDraft.content.spec.cases[0].checks, suiteV1.cases[0].checks)
  assert.equal(finalDraft.source, null)
  assert.equal(finalDraft.published, null)

  assert.deepEqual(await api.getRun(origin.id), originRunBefore)
  assert.deepEqual(await api.getGateDecision(origin.id), originGateBefore)
  assert.equal(await api.getReport(origin.id, 'analysis'), originReportBefore)
  assert.deepEqual(
    (await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })).data,
    findingBefore,
  )
  assert.equal(
    (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })).data.total,
    runsBefore,
  )
  assert.deepEqual(await api.getSuiteVersion('collect-regression', 1), suiteV1Before)
  assert.deepEqual(await api.getSuiteVersion('collect-regression', 2), suiteV2Before)
  assert.equal((await api.getSuiteVersion('collect-regression', 3)).status, 404)
})
