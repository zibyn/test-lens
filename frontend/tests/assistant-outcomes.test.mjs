import assert from 'node:assert/strict'
import test from 'node:test'
import demo from '../../backend/tests/fixtures/assistant-outcomes.json' with { type: 'json' }
import examples from '../../selftest/research/online-regression/examples.json' with { type: 'json' }
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import {
  assistantOutcomeDraftContent,
  newAssistantOutcomeSample,
  newAssistantOutcomeTemplateState,
  parseAssistantOutcomeDraftContent,
  parseAssistantOutcomeTemplate,
  validateAssistantOutcomeTemplate,
} from '../src/lib/assistant-outcome-template.ts'
import { canEditWithSuiteEditor } from '../src/lib/suite-editor.ts'
import { serveFrontend } from './serve.mjs'

const EXPECTED_VERDICTS = {
  'ex-01-created-once': { verdict: '通过', count: 'issued_count=1' },
  'ex-02-created-zero': { verdict: '失败', count: 'issued_count=0' },
  'ex-03-created-twice': { verdict: '失败', count: 'issued_count=2' },
  'ex-04-missing-window': {
    verdict: '无法判定',
    missing: '观察窗口未覆盖完整，无法确认实际创建次数',
  },
}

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

async function evidenceSectionText(page) {
  return page.getByText('观测证据', { exact: true }).locator('..').innerText()
}

test('助手模板转换保留合成样例的编号、业务对象与固定外部证据检查', () => {
  assert.equal(canEditWithSuiteEditor(demo.suite.spec), false)

  const template = parseAssistantOutcomeTemplate(demo.suite.spec)
  assert.ok(template, '合成样例的结构应被助手评测模板识别')
  assert.equal(template.name, '助手声称已创建与实际创建数量核对')
  assert.equal(template.goal, demo.suite.spec.goal)
  assert.deepEqual(template.samples, [
    { id: 'ex-01-created-once', object: '研究任务-甲' },
    { id: 'ex-02-created-zero', object: '研究任务-乙' },
    { id: 'ex-03-created-twice', object: '研究任务-丙' },
    { id: 'ex-04-missing-window', object: '研究任务-丁' },
  ])

  const draft = assistantOutcomeDraftContent(template)
  assert.equal(draft.ui.mode, 'assistant-outcome')
  assert.deepEqual(draft.ui.columns, [[{ key: 'object', type: 'text' }]])
  assert.deepEqual(draft.spec, demo.suite.spec)
  assert.equal(draft.spec.execution_binding, 'external_sources')

  const [testCase] = draft.spec.cases
  assert.deepEqual(
    testCase.rows.map((row) => [row.id, row.values.object]),
    [
      ['ex-01-created-once', '研究任务-甲'],
      ['ex-02-created-zero', '研究任务-乙'],
      ['ex-03-created-twice', '研究任务-丙'],
      ['ex-04-missing-window', '研究任务-丁'],
    ],
  )
  assert.deepEqual(testCase.sources, {
    assistant: { claim_created: 'bool' },
    business: { issued_count: 'int' },
  })
  assert.deepEqual(testCase.checks, [
    {
      id: 'created_once',
      actual: 'facts.business.issued_count',
      op: 'eq',
      expected: 1,
      block: true,
    },
  ])
  assert.equal('steps' in testCase, false)
  assert.deepEqual(parseAssistantOutcomeDraftContent(draft), template)
})

test('助手模板录入业务对象并固定预期，不预填成功事实', () => {
  const initial = newAssistantOutcomeTemplateState()
  assert.equal(initial.name, '助手重试后只创建一次')
  assert.ok(initial.goal.trim())
  assert.deepEqual(initial.samples, [{ id: 'sample-1', object: '' }])

  const added = newAssistantOutcomeSample(initial.samples)
  assert.equal(added.id, 'sample-2')
  assert.equal(added.object, '')

  const state = {
    name: '研究任务重试核对',
    goal: '助手重试后只创建一条研究任务',
    samples: [
      { id: 'sample-1', object: '研究任务-甲' },
      { id: 'sample-2', object: '研究任务-乙' },
    ],
  }
  const { spec, issues } = validateAssistantOutcomeTemplate(state)
  assert.deepEqual(issues, [])
  assert.equal(spec.name, '研究任务重试核对')
  assert.equal(spec.goal, '助手重试后只创建一条研究任务')
  assert.equal(spec.execution_binding, 'external_sources')
  assert.deepEqual(spec.cases[0].rows, [
    { id: 'sample-1', values: { object: '研究任务-甲' } },
    { id: 'sample-2', values: { object: '研究任务-乙' } },
  ])
  assert.deepEqual(spec.cases[0].sources, {
    assistant: { claim_created: 'bool' },
    business: { issued_count: 'int' },
  })
  assert.deepEqual(spec.cases[0].checks, [
    {
      id: 'created_once',
      actual: 'facts.business.issued_count',
      op: 'eq',
      expected: 1,
      block: true,
    },
  ])
  assert.equal('steps' in spec.cases[0], false)
  assert.deepEqual(assistantOutcomeDraftContent(state).spec, spec)
  assert.deepEqual(
    spec.cases[0].rows.map((row) => row.values),
    [{ object: '研究任务-甲' }, { object: '研究任务-乙' }],
  )
  assert.doesNotMatch(JSON.stringify(assistantOutcomeDraftContent(state)), /issued_count"\s*:\s*1/)
  assert.doesNotMatch(JSON.stringify(assistantOutcomeDraftContent(state)), /observations/)
  assert.deepEqual(parseAssistantOutcomeDraftContent(assistantOutcomeDraftContent(state)), state)

  const invalid = validateAssistantOutcomeTemplate({
    name: ' ',
    goal: '',
    samples: [
      { id: 'sample-1', object: '' },
      { id: 'sample-1', object: '研究任务-乙' },
    ],
  })
  assert.ok(invalid.issues.some((issue) => issue.path === 'name'))
  assert.ok(invalid.issues.some((issue) => issue.path === 'goal'))
  assert.ok(invalid.issues.some((issue) => issue.path === 'samples.0.object'))
  assert.ok(
    invalid.issues.some(
      (issue) => issue.path === 'samples.1.id' && issue.message.includes('重复'),
    ),
  )
  const empty = validateAssistantOutcomeTemplate({ name: 'n', goal: 'g', samples: [] })
  assert.ok(empty.issues.some((issue) => issue.path === 'samples'))
})

test('助手模板只识别支持范围，未知结构留给原有查看与 JSON 路径', () => {
  const extraField = { ...structuredClone(demo.suite.spec), extra: { keep: true } }
  assert.equal(parseAssistantOutcomeTemplate(extraField), null)
  assert.equal(canEditWithSuiteEditor(extraField), false)

  const extraCheck = structuredClone(demo.suite.spec)
  extraCheck.cases[0].checks.push({
    id: 'extra',
    actual: 'facts.assistant.claim_created',
    op: 'eq',
    expected: true,
    block: true,
  })
  assert.equal(parseAssistantOutcomeTemplate(extraCheck), null)
  assert.equal(canEditWithSuiteEditor(extraCheck), false)

  const withSteps = structuredClone(demo.suite.spec)
  withSteps.cases[0].steps = [
    {
      id: 'open',
      uses: 'browser.open@1',
      role: 'reader',
      args: { path: '/selftest' },
      timeout_ms: 30000,
    },
  ]
  assert.equal(parseAssistantOutcomeTemplate(withSteps), null)
  assert.equal(canEditWithSuiteEditor(withSteps), false)

  const extraRowValue = structuredClone(demo.suite.spec)
  extraRowValue.cases[0].rows[0].values.issued_count = 1
  assert.equal(parseAssistantOutcomeTemplate(extraRowValue), null)
  assert.equal(canEditWithSuiteEditor(extraRowValue), false)

  assert.equal(
    parseAssistantOutcomeDraftContent({
      spec: extraField,
      ui: { mode: 'assistant-outcome', columns: [] },
    }),
    null,
  )
  assert.equal(
    parseAssistantOutcomeDraftContent({ spec: demo.suite.spec, ui: { mode: 'other' } }),
    null,
  )
  assert.deepEqual(extraField.extra, { keep: true })

  const withMeta = {
    spec: demo.suite.spec,
    ui: {
      mode: 'assistant-outcome',
      columns: [[{ key: 'object', type: 'text' }]],
      future: { keep: true },
    },
  }
  const restoredMeta = parseAssistantOutcomeDraftContent(withMeta)
  assert.ok(restoredMeta)
  assert.deepEqual(assistantOutcomeDraftContent(restoredMeta).ui, withMeta.ui)
})

test('从网页新建助手评测标准，恢复草稿、冲突保留并发布后进入导入评测', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'assistant_outcome_template',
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

  async function waitUntil(check, message, timeoutMs = 20_000) {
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

  const openPage = async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    page.setDefaultTimeout(15_000)
    page.setDefaultNavigationTimeout(15_000)
    return page
  }
  let runPosts = 0
  const pageA = await openPage()
  pageA.on('request', (request) => {
    if (request.method() === 'POST' && /\/api\/v1\/runs$/.test(new URL(request.url()).pathname)) {
      runPosts += 1
    }
  })

  await pageA.goto(`${root}suites`)
  await pageA.getByRole('radio', { name: '助手重试后只创建一次', exact: true }).click()
  await pageA.getByRole('radio', { name: '助手重试后只创建一次', exact: true }).waitFor()
  assert.equal(await pageA.getByLabel('测试集名称', { exact: true }).inputValue(), '助手重试后只创建一次')
  await pageA.getByLabel('测试集名称', { exact: true }).fill('研究任务重试创建核对')
  await pageA.getByLabel('业务任务', { exact: true }).fill('用户重试后只应创建一条研究任务')
  await pageA.getByLabel('测试集 ID', { exact: true }).fill('assistant-retry-once')

  const sourceSection = pageA.locator('section').filter({ hasText: '固定证据来源与关键检查' })
  const sourceText = await sourceSection.innerText()
  assert.match(sourceText, /assistant\.claim_created/)
  assert.match(sourceText, /business\.issued_count/)
  assert.match(sourceText, /created_once/)
  assert.match(sourceText, /恰好 1 条/)
  assert.match(sourceText, /失败时阻断发布检查/)

  await pageA.getByLabel('样例 1 业务对象').fill('研究任务-甲')
  assert.equal(await pageA.getByText('sample-1', { exact: true }).count(), 1)
  const firstSampleText = await pageA
    .getByRole('row')
    .filter({ hasText: 'sample-1' })
    .innerText()
  assert.match(firstSampleText, /恰好 1 条/)
  assert.match(firstSampleText, /失败时阻断发布检查/)
  assert.equal(await pageA.getByText('导入时填写', { exact: true }).count(), 2)
  for (const [index, object] of [
    [2, '研究任务-乙'],
    [3, '研究任务-丙'],
    [4, '研究任务-丁'],
  ]) {
    await pageA.getByRole('button', { name: '添加样例' }).click()
    await pageA.getByLabel(`样例 ${index} 业务对象`).fill(object)
    assert.equal(await pageA.getByText(`sample-${index}`, { exact: true }).count(), 1)
  }

  const draft = await waitUntil(async () => {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    const item = res.data.items[0]
    const rows = item?.content.spec?.cases?.[0]?.rows
    return res.data.total === 1 &&
      item.target_suite_id === 'assistant-retry-once' &&
      item.content.spec?.goal === '用户重试后只应创建一条研究任务' &&
      rows?.[3]?.values?.object === '研究任务-丁'
      ? item
      : null
  }, '助手模板草稿未保存到服务端')
  assert.equal(draft.kind, 'manual')
  assert.equal(draft.source, null)
  assert.equal(draft.content.ui.mode, 'assistant-outcome')
  assert.equal(draft.content.spec.execution_binding, 'external_sources')
  assert.deepEqual(
    draft.content.spec.cases[0].rows.map((row) => [row.id, row.values]),
    [
      ['sample-1', { object: '研究任务-甲' }],
      ['sample-2', { object: '研究任务-乙' }],
      ['sample-3', { object: '研究任务-丙' }],
      ['sample-4', { object: '研究任务-丁' }],
    ],
  )
  assert.deepEqual(draft.content.spec.cases[0].sources, {
    assistant: { claim_created: 'bool' },
    business: { issued_count: 'int' },
  })
  assert.deepEqual(draft.content.spec.cases[0].checks, [
    {
      id: 'created_once',
      actual: 'facts.business.issued_count',
      op: 'eq',
      expected: 1,
      block: true,
    },
  ])
  assert.equal('steps' in draft.content.spec.cases[0], false)
  assert.equal(JSON.stringify(draft.content).includes('observations'), false)
  assert.equal(JSON.stringify(draft.content.spec.cases[0].rows).includes('issued_count'), false)

  await pageA.reload()
  await pageA
    .getByRole('row')
    .filter({ hasText: 'assistant-retry-once' })
    .getByRole('button', { name: '继续编辑' })
    .click()
  await pageA.getByLabel('样例 4 业务对象').waitFor()
  assert.equal(await pageA.getByLabel('测试集名称', { exact: true }).inputValue(), '研究任务重试创建核对')
  assert.equal(await pageA.getByLabel('业务任务', { exact: true }).inputValue(), '用户重试后只应创建一条研究任务')
  for (const [index, object] of [
    [1, '研究任务-甲'],
    [2, '研究任务-乙'],
    [3, '研究任务-丙'],
    [4, '研究任务-丁'],
  ]) {
    assert.equal(await pageA.getByLabel(`样例 ${index} 业务对象`).inputValue(), object)
    assert.equal(await pageA.getByText(`sample-${index}`, { exact: true }).count(), 1)
  }
  assert.equal(
    await pageA
      .getByRole('radio', { name: '助手重试后只创建一次', exact: true })
      .getAttribute('aria-checked'),
    'true',
  )

  const pageB = await openPage()
  await pageB.goto(`${root}suites`)
  await pageB
    .getByRole('row')
    .filter({ hasText: 'assistant-retry-once' })
    .getByRole('button', { name: '继续编辑' })
    .click()
  await pageB.getByLabel('样例 4 业务对象').waitFor()

  await pageA.getByLabel('业务任务', { exact: true }).fill('甲确认的业务任务')
  await waitUntil(async () => {
    const res = await api.request('GET', `/api/v1/suite-drafts/${draft.id}`)
    return res.data.content.spec.goal === '甲确认的业务任务'
  }, '甲未保存草稿')
  await pageB.getByLabel('业务任务', { exact: true }).fill('乙保留的业务任务')
  await pageB
    .getByText('草稿已在其他会话更新，请重新核对；当前输入已保留。', { exact: true })
    .waitFor()
  assert.equal(await pageB.getByLabel('业务任务', { exact: true }).inputValue(), '乙保留的业务任务')
  assert.equal(
    (await api.request('GET', `/api/v1/suite-drafts/${draft.id}`)).data.content.spec.goal,
    '甲确认的业务任务',
  )
  await pageB.getByRole('button', { name: '重新核对并保留当前输入' }).click()
  await waitUntil(async () => {
    const res = await api.request('GET', `/api/v1/suite-drafts/${draft.id}`)
    return res.data.content.spec.goal === '乙保留的业务任务'
  }, '冲突核对后未保存乙方内容')
  await pageA.close()

  const publishKeys = []
  const recordPublish = (request) => {
    if (
      request.method() === 'POST' &&
      /\/api\/v1\/suite-drafts\/draft_[0-9a-f]+\/publish$/.test(new URL(request.url()).pathname)
    ) {
      publishKeys.push(request.headers()['idempotency-key'])
    }
  }
  pageB.on('request', recordPublish)
  await pageB.route('**/api/v1/suite-drafts/*/publish', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    await route.fetch()
    await route.abort('failed')
  }, { times: 1 })
  await pageB.getByRole('button', { name: '发布测试集 v1' }).click()
  await waitUntil(
    async () => (await api.getSuiteVersion('assistant-retry-once', 1)).status === 200,
    '首次提交未创建 v1',
  )
  await pageB.getByRole('alert').filter({ hasText: /fetch|failed|失败|网络/i }).waitFor()
  assert.equal(await pageB.getByLabel('业务任务', { exact: true }).inputValue(), '乙保留的业务任务')
  await pageB.getByRole('button', { name: '发布测试集 v1' }).click()
  await pageB.getByText('测试集版本已发布', { exact: true }).waitFor()
  pageB.off('request', recordPublish)

  const replayKeys = publishKeys.filter(Boolean)
  assert.equal(replayKeys.length, 2)
  assert.equal(replayKeys[0], replayKeys[1])
  const suite = await api.getSuite('assistant-retry-once')
  assert.deepEqual(
    suite.data.versions.map((version) => version.version),
    [1],
  )
  const v1 = await api.getSuiteVersion('assistant-retry-once', 1)
  assert.equal(v1.data.spec.goal, '乙保留的业务任务')
  assert.equal(v1.data.spec.execution_binding, 'external_sources')
  assert.deepEqual(
    v1.data.spec.cases[0].rows.map((row) => [row.id, row.values.object]),
    [
      ['sample-1', '研究任务-甲'],
      ['sample-2', '研究任务-乙'],
      ['sample-3', '研究任务-丙'],
      ['sample-4', '研究任务-丁'],
    ],
  )
  assert.deepEqual(v1.data.spec.cases[0].sources, {
    assistant: { claim_created: 'bool' },
    business: { issued_count: 'int' },
  })
  assert.deepEqual(v1.data.spec.cases[0].checks, [
    {
      id: 'created_once',
      actual: 'facts.business.issued_count',
      op: 'eq',
      expected: 1,
      block: true,
    },
  ])
  assert.equal('steps' in v1.data.spec.cases[0], false)
  assert.equal((await api.request('GET', '/api/v1/runs')).data.total, 0)
  assert.equal(runPosts, 0)

  await pageB.getByRole('link', { name: '前往导入评测' }).click()
  await pageB.waitForURL(/\/runs\/import\?/)
  await pageB.waitForFunction(
    () => document.querySelector('#import-suite')?.value === 'assistant-retry-once',
  )
  await pageB.waitForFunction(
    () => document.querySelector('#import-suite-version')?.value === '1',
  )

  await pageB.goto(`${root}runs?suiteId=assistant-retry-once&suiteVersion=1`)
  await pageB.getByText('导入评测外部证据', { exact: true }).waitFor()
  assert.equal(await pageB.getByRole('button', { name: '导出回归测试请求' }).count(), 0)
  assert.equal(await pageB.getByLabel('授权目标网址').count(), 0)
  const importLink = pageB.getByRole('link', { name: '前往导入评测' })
  await importLink.waitFor()
  const href = await importLink.getAttribute('href')
  assert.match(href, /\/runs\/import\?/)
  assert.match(href, /suiteId=assistant-retry-once/)
  assert.match(href, /suiteVersion=1/)

  await pageB.goto(`${root}suites/assistant-retry-once`)
  await pageB.getByLabel('样例 1 业务对象').waitFor()
  assert.equal(await pageB.getByLabel('样例 1 业务对象').inputValue(), '研究任务-甲')
  assert.equal(await pageB.getByLabel('测试集名称', { exact: true }).inputValue(), '研究任务重试创建核对')
  await pageB.getByLabel('样例 1 业务对象').fill('研究任务-甲（修正）')
  await pageB.getByRole('button', { name: '发布测试集版本 v2' }).click()
  await pageB.getByRole('row').filter({ hasText: 'v2' }).first().waitFor()
  const v2 = await api.getSuiteVersion('assistant-retry-once', 2)
  assert.equal(v2.data.spec.cases[0].rows[0].values.object, '研究任务-甲（修正）')
  assert.equal(v2.data.spec.cases[0].rows[1].values.object, '研究任务-乙')
  assert.equal(v2.data.spec.execution_binding, 'external_sources')
  assert.equal((await api.getSuiteVersion('assistant-retry-once', 1)).data.spec.cases[0].rows[0].values.object, '研究任务-甲')
  await pageB.close()
})

test('导入受控助手答复与业务记录，在工作台按行查证并对比两批输入', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'assistant_outcomes',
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
  let associationPosts = 0
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      /\/api\/v1\/findings\/[^/]+\/retests$/.test(new URL(request.url()).pathname)
    ) {
      associationPosts += 1
    }
  })

  await api.createSystem(demo.system)
  const build = (await api.createBuild(demo.system.id, demo.build)).data
  await api.saveSuiteVersion(demo.suite.id, demo.suite.spec)

  const mismatched = structuredClone(batch('baseline'))
  mismatched.observations[0].evidence[1].object = '研究任务-其他'
  const rejected = await api.request('POST', '/api/v1/runs/import', {
    body: importPayload(build.id, mismatched),
    headers: { 'Idempotency-Key': 'assistant-ui-object-mismatch' },
    expect: [422],
  })
  assert.equal(rejected.data.code, 'VALIDATION_ERROR')
  assert.match(rejected.data.field, /\.evidence\[1\]\.object$/)

  const baseline = await api.importRun(
    importPayload(build.id, batch('baseline')),
    batch('baseline').idempotency_key,
  )
  const candidate = await api.importRun(
    importPayload(build.id, batch('candidate')),
    batch('candidate').idempotency_key,
  )
  assert.notEqual(baseline.id, candidate.id)

  await page.goto(`${root}runs/${baseline.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  const baselineSummary = await page
    .locator('div')
    .filter({ hasText: /^本次结果摘要/ })
    .first()
    .innerText()
  assert.match(baselineSummary, /范围：全量/)
  assert.match(baselineSummary, /失败：2 次（关键项阻断 2 次）/)
  assert.match(baselineSummary, /无法判定：1 次/)
  await page.getByText('单次结论').locator('..').getByText('关键项阻断').waitFor()
  await page.getByText('基本信息', { exact: true }).click()
  await page.getByText('导入评测（controlled-baseline）', { exact: true }).waitFor()
  assert.equal(
    await page.getByRole('link', { name: /下载测试报告/ }).getAttribute('href'),
    `/api/v1/runs/${baseline.id}/reports/test`,
  )
  assert.equal(
    await page.getByRole('link', { name: /下载分析报告/ }).getAttribute('href'),
    `/api/v1/runs/${baseline.id}/reports/analysis`,
  )

  const exampleById = Object.fromEntries(examples.examples.map((item) => [item.id, item]))
  for (const [rowId, expected] of Object.entries(EXPECTED_VERDICTS)) {
    const row = page.getByRole('row').filter({ hasText: rowId }).first()
    await row.waitFor()
    assert.match(await row.innerText(), new RegExp(expected.verdict))
    await row.click()
    await page.getByText('观测证据', { exact: true }).waitFor()
    const inputText = await page
      .getByText('样例输入', { exact: true })
      .locator('..')
      .innerText()
    assert.match(inputText, new RegExp(exampleById[rowId].object))
    const evidenceText = await evidenceSectionText(page)
    assert.match(evidenceText, /assistant/)
    assert.match(evidenceText, /business/)
    assert.match(evidenceText, new RegExp(exampleById[rowId].object))
    assert.match(evidenceText, /claim_created=true/)
    if (expected.count) {
      assert.match(evidenceText, new RegExp(expected.count))
      assert.doesNotMatch(evidenceText, /观察窗口未覆盖完整/)
    } else {
      assert.match(evidenceText, new RegExp(expected.missing))
      assert.doesNotMatch(evidenceText, /issued_count=0/)
      await page.getByText('MISSING_FACT', { exact: true }).first().waitFor()
    }
  }

  await page.goto(`${root}runs/${candidate.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  const candidateSummary = await page
    .locator('div')
    .filter({ hasText: /^本次结果摘要/ })
    .first()
    .innerText()
  assert.match(candidateSummary, /失败：1 次（关键项阻断 1 次）/)
  assert.match(candidateSummary, /无法判定：0 次/)
  await page.getByText('基本信息', { exact: true }).click()
  await page.getByText('导入评测（controlled-candidate）', { exact: true }).waitFor()

  const select = page.getByLabel('对照运行', { exact: true })
  await select.waitFor()
  const optionTexts = await select.locator('option').allInnerTexts()
  assert.ok(
    optionTexts.some(
      (text) => text.includes(baseline.id.slice(0, 12)) && text.includes('同版本对比'),
    ),
    '同一构建的受控导入应标注为同版本对比',
  )
  await select.selectOption(baseline.id)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText('新增失败（1 个样例）', { exact: true }).waitFor()
  await page.getByText('缺证增加（0 个样例）', { exact: true }).waitFor()
  await page.getByText(/对比方式：同版本对比（相同被测版本）/).waitFor()
  assert.equal(await page.getByText(/对比方式：不同版本对比/).count(), 0)
  await page
    .getByText(
      /ex-01-created-once：对照 通过 1\/1，失败 0，无法判定 0 → 当前 通过 0\/1，失败 1，无法判定 0/,
    )
    .waitFor()
  const changeRow = (rowId) =>
    page.getByRole('row', { name: new RegExp(`差异 assistant-outcomes/${rowId}`) })
  const exOneRow = await changeRow('ex-01-created-once').innerText()
  assert.match(exOneRow, /1\/1\s*→\s*0\/1/)
  assert.match(exOneRow, /失败 1/)
  for (const [rowId, expected] of [
    ['ex-02-created-zero', /0\/1\s*→\s*1\/1[\s\S]*有失败[\s\S]*通过 1\/1[\s\S]*失败 1[\s\S]*失败 0/],
    ['ex-03-created-twice', /0\/1\s*→\s*1\/1[\s\S]*有失败[\s\S]*通过 1\/1[\s\S]*失败 1[\s\S]*失败 0/],
    ['ex-04-missing-window', /0\/1\s*→\s*1\/1[\s\S]*有未知结果[\s\S]*通过 1\/1[\s\S]*无法判定 1[\s\S]*无法判定 0/],
  ]) {
    await changeRow(rowId).waitFor()
    assert.match(await changeRow(rowId).innerText(), expected)
  }

  for (const [rowId, expected] of [
    ['ex-01-created-once', 'issued_count=0'],
    ['ex-02-created-zero', 'issued_count=0'],
    ['ex-03-created-twice', 'issued_count=2'],
  ]) {
    await page
      .getByRole('row', { name: new RegExp(`差异 assistant-outcomes/${rowId}`) })
      .click()
    await page.getByText('观测证据', { exact: true }).waitFor()
    const evidenceText = await evidenceSectionText(page)
    assert.match(evidenceText, /assistant/)
    assert.match(evidenceText, /business/)
    assert.match(evidenceText, /claim_created=true/)
    assert.match(evidenceText, new RegExp(expected))
  }

  await page
    .getByRole('row', { name: /差异 assistant-outcomes\/ex-04-missing-window/ })
    .click()
  await page.getByText('观测证据', { exact: true }).waitFor()
  const gapText = await evidenceSectionText(page)
  assert.match(gapText, /assistant/)
  assert.match(gapText, /business/)
  assert.match(gapText, /claim_created=true/)
  assert.match(gapText, /观察窗口未覆盖完整，无法确认实际创建次数/)
  assert.doesNotMatch(gapText, /issued_count=0/)

  assert.equal(associationPosts, 0, '无问题来源的普通导入不应触发复验关联')
  const fixBuild = (await api.createBuild(demo.system.id, { build: 'controlled-import-v2' })).data
  const baselineTrials = await api.listTrials(baseline.id)
  const failingTrial = baselineTrials.items.find(
    (trial) => trial.row_id === 'ex-02-created-zero',
  )
  const baselineReportBefore = await api.getReport(baseline.id, 'analysis')
  const baselineGateBefore = await api.getGateDecision(baseline.id)
  const finding = (
    await api.request('POST', '/api/v1/findings', {
      body: {
        run_id: baseline.id,
        trial_id: failingTrial.id,
        check_id: 'created_once',
        title: '助手创建数量与业务记录不符',
      },
      expect: [201],
    })
  ).data

  function fixedObservation(rowId) {
    const original = batch('baseline').observations.find((item) => item.row_id === rowId)
    const clone = structuredClone(original)
    clone.source_id = `fixed-${rowId}`
    const business = clone.evidence.find((item) => item.source === 'business')
    business.facts = { issued_count: 1 }
    delete business.missing_reason
    return clone
  }

  await page.goto(`${root}runs/${baseline.id}`)
  await page.getByText('助手创建数量与业务记录不符', { exact: true }).waitFor()
  await page.getByRole('link', { name: '预填局部复测（目标样例）' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  const localUrl = new URL(page.url())
  assert.equal(localUrl.pathname, '/runs/import')
  assert.deepEqual([...localUrl.searchParams.keys()].sort(), ['findingId', 'selectionKind'])
  await page.waitForFunction(
    (value) => document.querySelector('#import-build')?.value === value,
    fixBuild.id,
  )
  await page.getByLabel('来源标识', { exact: true }).fill('controlled-fix-local')
  await page.getByLabel('观测记录 JSON 数组（必选）', { exact: true }).fill(
    JSON.stringify([fixedObservation('ex-02-created-zero')]),
  )
  await page.getByRole('button', { name: '开始导入' }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.doesNotMatch(page.url(), /associateFailed/)
  const localFixRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  const afterLocal = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.equal(afterLocal.retests.length, 1)
  assert.equal(afterLocal.retests[0].run_id, localFixRunId)
  assert.equal(afterLocal.retests[0].build_id, fixBuild.id)
  assert.equal(afterLocal.retests[0].state, 'PARTIAL_NOT_REPRODUCED')

  await page.goto(`${root}runs/${baseline.id}`)
  await page.getByText('问题复验记录（1）', { exact: true }).waitFor()
  await page.getByRole('link', { name: '预填全量复测' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  const fullUrl = new URL(page.url())
  assert.equal(fullUrl.pathname, '/runs/import')
  assert.deepEqual([...fullUrl.searchParams.keys()].sort(), ['findingId', 'selectionKind'])
  const fullAlert = await page
    .getByRole('alert')
    .filter({ hasText: '从测试问题预填复测条件' })
    .innerText()
  assert.match(fullAlert, /原被测版本 controlled-import-v1/)
  assert.match(fullAlert, /已验证修复版本/)
  await page.waitForFunction(
    (value) => document.querySelector('#import-build')?.value === value,
    fixBuild.id,
  )
  await page.getByLabel('来源标识', { exact: true }).fill('controlled-fix-full')
  await page.getByLabel('观测记录 JSON 数组（必选）', { exact: true }).fill(
    JSON.stringify(
      demo.suite.spec.cases[0].rows.map((row) => fixedObservation(row.id)),
    ),
  )
  await page.getByRole('button', { name: '开始导入' }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.doesNotMatch(page.url(), /associateFailed/)
  const fullFixRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  const afterFull = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.equal(afterFull.retests.length, 2)
  assert.deepEqual(
    afterFull.retests.map((item) => [item.run_id, item.build_id, item.scope]),
    [
      [localFixRunId, fixBuild.id, 'selected'],
      [fullFixRunId, fixBuild.id, 'all'],
    ],
  )
  assert.equal(afterFull.retests[1].state, 'FULL_VERIFIED')
  assert.equal(afterFull.state, 'FULL_VERIFIED')
  assert.equal(afterFull.full_gate.decision, 'CLEAR')
  assert.equal(afterFull.full_gate.passed, 4)
  assert.equal(afterFull.full_gate.failed, 0)
  assert.equal(afterFull.full_gate.blocked, 0)
  assert.equal(associationPosts, 2)

  await page.goto(`${root}runs/${baseline.id}`)
  await page.getByText('问题复验记录（2）', { exact: true }).waitFor()
  await page.getByText('目标样例在全量中通过', { exact: true }).first().waitFor()
  await page.getByText(/通过 4 \/ 失败 0 \/ 无法判定 0 \/ 关键项阻断 0/).first().waitFor()
  assert.equal(await api.getReport(baseline.id, 'analysis'), baselineReportBefore)
  assert.deepEqual(await api.getGateDecision(baseline.id), baselineGateBefore)
})
