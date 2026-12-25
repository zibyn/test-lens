import assert from 'node:assert/strict'
import test from 'node:test'
import demo from '../../backend/tests/fixtures/assistant-outcomes.json' with { type: 'json' }
import windowDefinitions from '../../backend/tests/fixtures/assistant-window-definitions.json' with { type: 'json' }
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
import {
  buildEvidenceTablePlan,
  convertEvidenceDraft,
  decodeEvidenceRows,
  newObservationDraftRow,
} from '../src/lib/evidence-table.ts'
import {
  canEditWithSuiteEditor,
  editorStateFromDraftContent,
  editorStateFromSpec,
  editorStateToDraftContent,
  validateSuiteEditor,
} from '../src/lib/suite-editor.ts'
import { serveFrontend } from './serve.mjs'


function planFor(spec, { pairs, repeats = 1 } = {}) {
  const plan = buildEvidenceTablePlan({ spec, pairs, repeats })
  assert.equal(plan.tableAvailable, true, plan.reason ?? '')
  return plan
}

function draftFor(plan, caseId, rowId, rep = 1) {
  const planRow = plan.rows.find(
    (row) => row.caseId === caseId && row.rowId === rowId && row.rep === rep,
  )
  assert.ok(planRow, `缺少计划行 ${caseId}/${rowId}/${rep}`)
  return newObservationDraftRow(planRow)
}

function setSource(row, sourceName, input) {
  const source = row.sources[sourceName]
  assert.ok(source, `缺少来源 ${sourceName}`)
  if (input.status !== undefined) source.status = input.status
  if (input.step !== undefined) source.step = String(input.step)
  if (input.observedAt !== undefined) source.observedAt = String(input.observedAt)
  if (input.missingReason !== undefined) source.missingReason = input.missingReason
  if (input.windowCompleteness !== undefined) {
    source.windowCompleteness = input.windowCompleteness
  }
  if (input.object !== undefined) source.object = input.object
  for (const [name, value] of Object.entries(input.fields ?? {})) {
    if (value === null) source.fields[name] = { state: 'missing', value: '' }
    else if (value === undefined) source.fields[name] = { state: 'unset', value: '' }
    else source.fields[name] = { state: 'recorded', value: String(value) }
  }
  return row
}

function recordedAssistant(claim = true) {
  return {
    status: 'recorded',
    step: 1,
    observedAt: 1760000500000,
    fields: { claim_created: claim },
  }
}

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
  assert.equal(canEditWithSuiteEditor(demo.suite.spec), true)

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
      depends_on_window: true,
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
      depends_on_window: true,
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
  assert.equal(canEditWithSuiteEditor(extraCheck), true)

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
  assert.equal(canEditWithSuiteEditor(withSteps), true)
  assert.ok(
    validateSuiteEditor(editorStateFromSpec(withSteps)).issues.some(
      (issue) =>
        issue.path === 'cases.0.sources' &&
        issue.message.includes('不能同时声明步骤和外部事实来源'),
    ),
  )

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

  const legacy = structuredClone(demo.suite.spec)
  delete legacy.cases[0].checks[0].depends_on_window
  const legacyTemplate = parseAssistantOutcomeTemplate(legacy)
  assert.ok(legacyTemplate)
  assert.equal(
    assistantOutcomeDraftContent(legacyTemplate).spec.cases[0].checks[0].depends_on_window,
    true,
  )
  const disabledDependency = structuredClone(demo.suite.spec)
  disabledDependency.cases[0].checks[0].depends_on_window = false
  assert.equal(parseAssistantOutcomeTemplate(disabledDependency), null)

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

test('固定窗口依赖定义：恰好一次原样保留，缺少标记的历史定义只补标记', () => {
  const declared = windowDefinitions.definitions['declared-exactly-once']
  const declaredTemplate = parseAssistantOutcomeTemplate(declared)
  assert.ok(declaredTemplate)
  assert.deepEqual(assistantOutcomeDraftContent(declaredTemplate).spec, declared)
  assert.deepEqual(parseAssistantOutcomeDraftContent({ spec: declared }), declaredTemplate)

  const legacy = windowDefinitions.definitions['legacy-missing-marker']
  const legacyTemplate = parseAssistantOutcomeTemplate(legacy)
  assert.ok(legacyTemplate)
  assert.deepEqual(parseAssistantOutcomeDraftContent({ spec: legacy }), legacyTemplate)
  const legacyCheck = legacy.cases[0].checks[0]
  assert.equal('depends_on_window' in legacyCheck, false)
  assert.deepEqual(assistantOutcomeDraftContent(legacyTemplate).spec, {
    ...legacy,
    cases: [
      {
        ...legacy.cases[0],
        checks: [{ ...legacyCheck, depends_on_window: true }],
      },
    ],
  })
})

test('旧助手改为至多一次时草稿往返显式保留观察窗口并保留 UI 元数据', () => {
  const legacy = windowDefinitions.definitions['legacy-missing-marker']
  const original = structuredClone(legacy)
  const ui = {
    mode: 'assistant-outcome',
    columns: [[{ key: 'object', type: 'text' }]],
    future: { keep: true },
  }
  const draft = { spec: original, ui }
  assert.equal(canEditWithSuiteEditor(original), true)
  const state = editorStateFromDraftContent(draft)
  const edited = {
    ...state,
    cases: state.cases.map((caseItem) => ({
      ...caseItem,
      checks: caseItem.checks.map((check) => ({ ...check, op: 'lte' })),
    })),
  }
  const content = editorStateToDraftContent(edited)
  const expected = structuredClone(original)
  expected.cases[0].checks[0].op = 'lte'
  expected.cases[0].checks[0].depends_on_window = true
  assert.deepEqual(content.spec, expected)
  assert.deepEqual(content.ui, ui)
  assert.deepEqual(legacy, original)
  assert.deepEqual(
    validateSuiteEditor(editorStateFromDraftContent(content)).spec,
    expected,
  )

  // 普通数量规则不自动补窗口要求。
  const ordinary = structuredClone(original)
  ordinary.cases[0].checks[0].op = 'lte'
  const ordinaryContent = editorStateToDraftContent(editorStateFromSpec(ordinary))
  assert.equal('depends_on_window' in ordinaryContent.spec.cases[0].checks[0], false)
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
  assert.equal(await pageA.getByLabel('测试集 ID', { exact: true }).count(), 0)

  await pageA.getByText('后台创建数量等于 1 条').first().waitFor()
  await pageA.getByText(/关键项：失败时阻断发布检查/).first().waitFor()
  await pageA.getByText(/依赖完整观察窗口/).first().waitFor()
  await pageA.getByText(/零条（0 条）：失败/).first().waitFor()
  await pageA.getByText('技术路径与类型', { exact: true }).click()
  const technicalText = await pageA.locator('details').filter({ hasText: '技术路径与类型' }).innerText()
  assert.match(technicalText, /facts\.assistant\.claim_created/)
  assert.match(technicalText, /facts\.business\.issued_count/)
  assert.match(technicalText, /助手是否声称创建/)
  assert.match(technicalText, /后台创建数量/)

  await pageA.getByLabel('用例 1 第 1 个样例 业务对象').fill('研究任务-甲')
  assert.ok((await pageA.getByText('sample-1', { exact: true }).count()) >= 1)
  const firstSampleText = await pageA
    .getByRole('row')
    .filter({ hasText: 'sample-1' })
    .first()
    .innerText()
  assert.match(firstSampleText, /后台创建数量等于 1 条/)
  assert.match(firstSampleText, /失败时阻断发布检查/)
  assert.equal(await pageA.getByText('导入时填写', { exact: true }).count(), 2)
  for (const [index, object] of [
    [2, '研究任务-乙'],
    [3, '研究任务-丙'],
    [4, '研究任务-丁'],
  ]) {
    await pageA.getByRole('button', { name: '为用例 1 添加样例' }).click()
    await pageA.getByLabel(`用例 1 第 ${index} 个样例 业务对象`).fill(object)
    assert.ok((await pageA.getByText(`sample-${index}`, { exact: true }).count()) >= 1)
  }

  const draft = await waitUntil(async () => {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    const item = res.data.items[0]
    const rows = item?.content.spec?.cases?.[0]?.rows
    return res.data.total === 1 &&
      item.content.spec?.goal === '用户重试后只应创建一条研究任务' &&
      rows?.[3]?.values?.object === '研究任务-丁'
      ? item
      : null
  }, '助手模板草稿未保存到服务端')
  const suiteId = draft.target_suite_id
  assert.match(suiteId, /^suite_[0-9a-f]{16}$/)
  const expectedDraftSpec = {
    name: '研究任务重试创建核对',
    goal: '用户重试后只应创建一条研究任务',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'assistant-outcomes',
        name: '助手答复与独立业务记录核对',
        rows: [
          { id: 'sample-1', values: { object: '研究任务-甲' } },
          { id: 'sample-2', values: { object: '研究任务-乙' } },
          { id: 'sample-3', values: { object: '研究任务-丙' } },
          { id: 'sample-4', values: { object: '研究任务-丁' } },
        ],
        sources: {
          assistant: { claim_created: 'bool' },
          business: { issued_count: 'int' },
        },
        checks: [
          {
            id: 'created_once',
            actual: 'facts.business.issued_count',
            op: 'eq',
            expected: 1,
            block: true,
            depends_on_window: true,
          },
        ],
      },
    ],
  }
  assert.equal(draft.kind, 'manual')
  assert.equal(draft.source, null)
  assert.deepEqual(draft.content, {
    spec: expectedDraftSpec,
    ui: {
      mode: 'assistant-outcome',
      columns: [[{ key: 'object', type: 'text' }]],
    },
  })
  assert.equal(JSON.stringify(draft.content).includes('observations'), false)
  assert.equal(JSON.stringify(draft.content.spec.cases[0].rows).includes('issued_count'), false)

  await pageA.reload()
  await pageA
    .getByRole('row')
    .filter({ hasText: suiteId })
    .getByRole('button', { name: '继续编辑' })
    .click()
  await pageA.getByLabel('用例 1 第 1 个样例 业务对象').waitFor()
  assert.equal(await pageA.getByLabel('测试集名称', { exact: true }).inputValue(), '研究任务重试创建核对')
  assert.equal(await pageA.getByLabel('业务任务', { exact: true }).inputValue(), '用户重试后只应创建一条研究任务')
  assert.equal(await pageA.getByLabel('用例 1 第 1 个样例 业务对象').inputValue(), '研究任务-甲')
  for (const [index, object] of [
    [1, '研究任务-甲'],
    [2, '研究任务-乙'],
    [3, '研究任务-丙'],
    [4, '研究任务-丁'],
  ]) {
    const rowText = await pageA
      .getByRole('row')
      .filter({ hasText: `sample-${index}` })
      .first()
      .innerText()
    assert.match(rowText, new RegExp(object))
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
    .filter({ hasText: suiteId })
    .getByRole('button', { name: '继续编辑' })
    .click()
  await pageB.getByLabel('用例 1 第 1 个样例 业务对象').waitFor()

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
    async () => (await api.getSuiteVersion(suiteId, 1)).status === 200,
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
  const suite = await api.getSuite(suiteId)
  assert.deepEqual(
    suite.data.versions.map((version) => version.version),
    [1],
  )
  const v1 = await api.getSuiteVersion(suiteId, 1)
  assert.deepEqual(v1.data.spec, {
    ...expectedDraftSpec,
    goal: '乙保留的业务任务',
  })
  assert.equal((await api.request('GET', '/api/v1/runs')).data.total, 0)
  assert.equal(runPosts, 0)

  await pageB.getByRole('link', { name: '前往导入评测' }).click()
  await pageB.waitForURL(/\/runs\/import\?/)
  await pageB.waitForFunction(
    (id) => document.querySelector('#import-suite')?.value === id,
    suiteId,
  )
  await pageB.waitForFunction(
    () => document.querySelector('#import-suite-version')?.value === '1',
  )

  await pageB.goto(`${root}runs?suiteId=${suiteId}&suiteVersion=1`)
  await pageB.getByText('导入评测外部证据', { exact: true }).waitFor()
  assert.equal(await pageB.getByRole('button', { name: '导出回归测试请求' }).count(), 0)
  assert.equal(await pageB.getByLabel('授权目标网址').count(), 0)
  const importLink = pageB.getByRole('link', { name: '前往导入评测' })
  await importLink.waitFor()
  const href = await importLink.getAttribute('href')
  assert.match(href, /\/runs\/import\?/)
  assert.match(href, new RegExp(`suiteId=${suiteId}`))
  assert.match(href, /suiteVersion=1/)

  await pageB.goto(`${root}suites/${suiteId}`)
  await pageB.getByLabel('用例 1 第 1 个样例 业务对象').waitFor()
  assert.equal(await pageB.getByLabel('用例 1 第 1 个样例 业务对象').inputValue(), '研究任务-甲')
  assert.equal(await pageB.getByLabel('测试集名称', { exact: true }).inputValue(), '研究任务重试创建核对')
  await pageB.getByText('编辑检查项 1', { exact: true }).click()
  await pageB.getByLabel('用例 1 检查项 1 判断方式').selectOption('lte')
  await pageB.getByText('后台创建数量至多 1 条').first().waitFor()
  await pageB.getByText(/零条（0 条）：通过/).first().waitFor()
  await pageB.getByRole('button', { name: '发布测试集版本 v2' }).click()
  await pageB.getByRole('row').filter({ hasText: 'v2' }).first().waitFor()
  const v1Spec = (await api.getSuiteVersion(suiteId, 1)).data.spec
  const v2 = await api.getSuiteVersion(suiteId, 2)
  const expectedV2 = structuredClone(v1Spec)
  expectedV2.cases[0].checks[0].op = 'lte'
  assert.deepEqual(v2.data.spec, expectedV2)
  assert.equal(v2.data.spec.cases[0].checks[0].expected, 1)
  assert.equal(v2.data.spec.cases[0].checks[0].depends_on_window, true)
  assert.equal(v2.data.spec.cases[0].rows[0].values.object, '研究任务-甲')
  assert.equal(v2.data.spec.execution_binding, 'external_sources')
  assert.equal((await api.getSuiteVersion(suiteId, 1)).data.spec.cases[0].checks[0].op, 'eq')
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
    business.window_completeness = 'complete'
    delete business.missing_reason
    delete business.missing_target
    delete business.missing_fact_fields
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
  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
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
  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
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

test('按样例转换时保留实际的零创建数量，不把 0 当成未填写', () => {
  const plan = planFor(demo.suite.spec, {
    pairs: [{ case_id: 'assistant-outcomes', row_id: 'ex-02-created-zero' }],
  })
  const expected = batch('baseline').observations.find(
    (item) => item.row_id === 'ex-02-created-zero',
  )
  const row = draftFor(plan, 'assistant-outcomes', 'ex-02-created-zero')
  row.sourceId = 'baseline-ex-02-created-zero'
  setSource(row, 'assistant', { ...recordedAssistant(true), observedAt: 1760000500002 })
  setSource(row, 'business', {
    status: 'recorded',
    step: 2,
    observedAt: 1760000500003,
    windowCompleteness: 'complete',
    fields: { issued_count: 0 },
  })
  const result = convertEvidenceDraft({ plan, rows: [row] })
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.observations, [expected])
  assert.deepEqual(result.preview, {
    planned: 1,
    submitted: 1,
    omitted: 0,
    missingEntries: 0,
    invalidRows: 0,
  })
})

test('未采集的样例不生成观测，明确缺证的来源保留缺口而不补成零', () => {
  const plan = planFor(demo.suite.spec)
  const expected = batch('baseline').observations.find(
    (item) => item.row_id === 'ex-04-missing-window',
  )
  const unset = draftFor(plan, 'assistant-outcomes', 'ex-01-created-once')
  const gap = draftFor(plan, 'assistant-outcomes', 'ex-04-missing-window')
  gap.sourceId = 'baseline-ex-04-missing-window'
  setSource(gap, 'assistant', {
    status: 'recorded',
    step: 1,
    observedAt: 1760000500006,
    fields: { claim_created: true },
  })
  setSource(gap, 'business', {
    status: 'missing',
    step: 2,
    observedAt: 1760000500007,
    missingReason: '观察窗口未覆盖完整，无法确认实际创建次数',
    windowCompleteness: 'incomplete',
    fields: { issued_count: null },
  })
  const result = convertEvidenceDraft({ plan, rows: [unset, gap] })
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.observations, [expected])
  assert.equal('issued_count' in result.observations[0].evidence[1].facts, false)
  assert.deepEqual(result.preview, {
    planned: 4,
    submitted: 1,
    omitted: 3,
    missingEntries: 1,
    invalidRows: 0,
  })
})

test('同一样例的多次重复各自映射为独立观测，只提交当前重复序号', () => {
  const plan = planFor(demo.suite.spec, {
    pairs: [{ case_id: 'assistant-outcomes', row_id: 'ex-03-created-twice' }],
    repeats: 2,
  })
  function row(rep, count, sourceId, observedAt) {
    const item = draftFor(plan, 'assistant-outcomes', 'ex-03-created-twice', rep)
    item.sourceId = sourceId
    setSource(item, 'assistant', {
      status: 'recorded',
      step: 1,
      observedAt,
      fields: { claim_created: true },
    })
    setSource(item, 'business', {
      status: 'recorded',
      step: 2,
      observedAt: observedAt + 1,
      fields: { issued_count: count },
    })
    return item
  }
  const stale = structuredClone(row(1, 1, 'multi-ex-03-stale', 1760000700200))
  stale.rep = 3
  const result = convertEvidenceDraft({
    plan,
    rows: [
      row(1, 2, 'multi-ex-03-1', 1760000700000),
      row(2, 1, 'multi-ex-03-2', 1760000700100),
      stale,
    ],
  })
  assert.deepEqual(result.issues, [])
  assert.deepEqual(
    result.observations.map((item) => [item.rep, item.source_id, item.evidence[1].facts]),
    [
      [1, 'multi-ex-03-1', { issued_count: 2 }],
      [2, 'multi-ex-03-2', { issued_count: 1 }],
    ],
  )
  assert.equal(result.observations[0].evidence[0].observed_at_ms, 1760000700000)
  assert.equal(result.observations[1].evidence[1].observed_at_ms, 1760000700101)
  assert.deepEqual(result.preview, {
    planned: 2,
    submitted: 2,
    omitted: 0,
    missingEntries: 0,
    invalidRows: 0,
  })
})

test('证据对象与样例不符时定位到样例和字段，并保留其余合法观测', () => {
  const plan = planFor(demo.suite.spec, {
    pairs: [
      { case_id: 'assistant-outcomes', row_id: 'ex-01-created-once' },
      { case_id: 'assistant-outcomes', row_id: 'ex-02-created-zero' },
    ],
  })
  function row(rowId, sourceId, assistantObject, count) {
    const item = draftFor(plan, 'assistant-outcomes', rowId)
    item.sourceId = sourceId
    setSource(item, 'assistant', {
      ...recordedAssistant(true),
      object: assistantObject,
      observedAt: 1760000800000 + (rowId.endsWith('once') ? 0 : 2),
    })
    setSource(item, 'business', {
      status: 'recorded',
      step: 2,
      observedAt: 1760000800001 + (rowId.endsWith('once') ? 0 : 2),
      fields: { issued_count: count },
    })
    return item
  }
  const rows = [
    row('ex-01-created-once', 'mismatch-ok', '研究任务-甲', 1),
    row('ex-02-created-zero', 'mismatch-bad', '研究任务-其他', 0),
  ]
  const result = convertEvidenceDraft({ plan, rows })
  assert.equal(result.issues.length, 1)
  const [issue] = result.issues
  assert.equal(issue.caseId, 'assistant-outcomes')
  assert.equal(issue.rowId, 'ex-02-created-zero')
  assert.equal(issue.rep, 1)
  assert.equal(issue.source, 'assistant')
  assert.equal(issue.field, 'object')
  assert.match(issue.message, /研究任务-乙/)
  assert.deepEqual(
    result.observations.map((item) => [item.row_id, item.source_id]),
    [['ex-01-created-once', 'mismatch-ok']],
  )
  assert.equal(rows[1].sources.assistant.object, '研究任务-其他')
  assert.deepEqual(result.preview, {
    planned: 2,
    submitted: 1,
    omitted: 1,
    missingEntries: 0,
    invalidRows: 1,
  })
})

test('缺少或不合类型的事实值定位到样例和字段，不把空值当作零或成功', () => {
  const plan = planFor(demo.suite.spec)
  function row(rowId, assistantOverrides, businessOverrides) {
    const item = draftFor(plan, 'assistant-outcomes', rowId)
    setSource(item, 'assistant', {
      status: 'recorded',
      step: 1,
      observedAt: 1760000900000,
      fields: { claim_created: true },
      ...assistantOverrides,
    })
    setSource(item, 'business', {
      status: 'recorded',
      step: 2,
      observedAt: 1760000900001,
      fields: { issued_count: 1 },
      ...businessOverrides,
    })
    return item
  }
  const result = convertEvidenceDraft({
    plan,
    rows: [
      row('ex-01-created-once', {}, {}),
      row(
        'ex-02-created-zero',
        {},
        { fields: { issued_count: '' } },
      ),
      row(
        'ex-03-created-twice',
        { fields: { claim_created: '' } },
        {},
      ),
      row(
        'ex-04-missing-window',
        {},
        { fields: { issued_count: '1.5' } },
      ),
    ],
  })
  assert.deepEqual(
    result.issues.map((issue) => [issue.rowId, issue.source, issue.field]),
    [
      ['ex-02-created-zero', 'business', 'issued_count'],
      ['ex-03-created-twice', 'assistant', 'claim_created'],
      ['ex-04-missing-window', 'business', 'issued_count'],
    ],
  )
  for (const issue of result.issues) {
    assert.equal(issue.rep, 1)
    assert.ok(issue.message.length > 0)
  }
  assert.deepEqual(
    result.observations.map((item) => item.row_id),
    ['ex-01-created-once'],
  )
  assert.deepEqual(result.preview, {
    planned: 4,
    submitted: 1,
    omitted: 3,
    missingEntries: 0,
    invalidRows: 3,
  })
})

test('重复观测与重复来源定位到对应样例和字段，其他合法观测继续保留', () => {
  const plan = planFor(demo.suite.spec)
  function row(rowId, sourceId, count) {
    const item = draftFor(plan, 'assistant-outcomes', rowId)
    item.sourceId = sourceId
    setSource(item, 'assistant', {
      status: 'recorded',
      step: 1,
      observedAt: 1760001000000,
      fields: { claim_created: true },
    })
    setSource(item, 'business', {
      status: 'recorded',
      step: 2,
      observedAt: 1760001000001,
      fields: { issued_count: count },
    })
    return item
  }
  const result = convertEvidenceDraft({
    plan,
    rows: [
      row('ex-01-created-once', 'dup-key-1', 1),
      row('ex-01-created-once', 'dup-key-2', 1),
      row('ex-02-created-zero', 'unique-2', 0),
      row('ex-03-created-twice', 'shared-source', 2),
      row('ex-04-missing-window', 'shared-source', 1),
    ],
  })
  assert.deepEqual(
    result.issues.map((issue) => [issue.rowId, issue.rep, issue.source, issue.field]),
    [
      ['ex-01-created-once', 1, null, 'rep'],
      ['ex-04-missing-window', 1, null, 'source_id'],
    ],
  )
  assert.deepEqual(
    result.observations.map((item) => [item.row_id, item.source_id]),
    [
      ['ex-01-created-once', 'dup-key-1'],
      ['ex-02-created-zero', 'unique-2'],
      ['ex-03-created-twice', 'shared-source'],
    ],
  )
  assert.deepEqual(result.preview, {
    planned: 4,
    submitted: 3,
    omitted: 1,
    missingEntries: 0,
    invalidRows: 2,
  })
})

test('已有 JSON 观测可无损转入样例表格，无法表示时说明原因并保留原数据', () => {
  const plan = planFor(demo.suite.spec)
  const baseline = batch('baseline').observations
  const decoded = decodeEvidenceRows({
    text: JSON.stringify(baseline),
    plan,
  })
  assert.equal(decoded.ok, true)
  if (!decoded.ok) return
  const converted = convertEvidenceDraft({ plan, rows: decoded.rows })
  assert.deepEqual(converted.issues, [])
  assert.deepEqual(converted.observations, baseline)

  const unsupported = structuredClone(baseline)
  unsupported[0].evidence[0].attachment_ref = 'shot-1'
  const refused = decodeEvidenceRows({
    text: JSON.stringify(unsupported),
    plan,
  })
  assert.equal(refused.ok, false)
  if (refused.ok) return
  assert.match(refused.reason, /attachment_ref/)
  assert.equal(unsupported[0].evidence[0].attachment_ref, 'shot-1')

  const attachmentMissing = structuredClone(baseline)
  const attachmentTarget = attachmentMissing.find((item) => item.row_id === 'ex-01-created-once')
  const attachmentBusiness = attachmentTarget.evidence.find((item) => item.source === 'business')
  attachmentBusiness.missing_target = 'attachment'
  attachmentBusiness.missing_reason = '截图不可用'
  const decodedAttachment = decodeEvidenceRows({
    text: JSON.stringify(attachmentMissing),
    plan,
  })
  assert.equal(decodedAttachment.ok, true)
  if (!decodedAttachment.ok) return
  const convertedAttachment = convertEvidenceDraft({ plan, rows: decodedAttachment.rows })
  assert.deepEqual(convertedAttachment.issues, [])
  assert.deepEqual(convertedAttachment.observations, attachmentMissing)
  assert.equal(
    attachmentMissing.find((item) => item.row_id === 'ex-01-created-once').evidence[1]
      .missing_target,
    'attachment',
  )

  const contradictory = structuredClone(baseline)
  const gapRow = contradictory.find((item) => item.row_id === 'ex-04-missing-window')
  gapRow.evidence[1].facts = { issued_count: 1 }
  const refusedContradiction = decodeEvidenceRows({
    text: JSON.stringify(contradictory),
    plan,
  })
  assert.equal(refusedContradiction.ok, false)
  if (refusedContradiction.ok) return
  assert.match(refusedContradiction.reason, /缺失声明/)
})

test('观察窗口不默认承诺完整，表格与 JSON 往返保留完整、未完整、未核实与未声明', () => {
  const plan = planFor(demo.suite.spec)
  const fresh = draftFor(plan, 'assistant-outcomes', 'ex-01-created-once')
  assert.equal(fresh.sources.business.windowCompleteness, '')

  const windows = ['complete', 'incomplete', 'unknown', '']
  const rows = plan.rows.map((planRow, index) => {
    const item = draftFor(plan, planRow.caseId, planRow.rowId, planRow.rep)
    setSource(item, 'assistant', {
      status: 'recorded',
      step: 1,
      observedAt: 1760001200000 + index * 2,
      fields: { claim_created: true },
    })
    setSource(item, 'business', {
      status: 'recorded',
      step: 2,
      observedAt: 1760001200001 + index * 2,
      windowCompleteness: windows[index],
      fields: { issued_count: 1 },
    })
    item.sourceId = `window-${planRow.rowId}`
    return item
  })
  rows[0].sources.assistant.windowCompleteness = 'unknown'
  const converted = convertEvidenceDraft({ plan, rows })
  assert.deepEqual(converted.issues, [])
  assert.deepEqual(
    converted.observations.map((item) => {
      const business = item.evidence.find((entry) => entry.source === 'business')
      return business.window_completeness ?? null
    }),
    windows.map((value) => (value === '' ? null : value)),
  )
  assert.equal(converted.observations[0].evidence[0].window_completeness, 'unknown')
  const decoded = decodeEvidenceRows({
    text: JSON.stringify(converted.observations),
    plan,
  })
  assert.equal(decoded.ok, true)
  if (!decoded.ok) return
  const convertedAgain = convertEvidenceDraft({ plan, rows: decoded.rows })
  assert.deepEqual(convertedAgain.issues, [])
  assert.deepEqual(convertedAgain.observations, converted.observations)

  const invalid = structuredClone(converted.observations)
  invalid[0].evidence[1].window_completeness = 'partial'
  const refused = decodeEvidenceRows({
    text: JSON.stringify(invalid),
    plan,
  })
  assert.equal(refused.ok, false)
  if (refused.ok) return
  assert.match(refused.reason, /window_completeness/)

  const assistantWindow = structuredClone(converted.observations)
  assistantWindow[0].evidence[0].window_completeness = 'complete'
  const decodedAssistant = decodeEvidenceRows({
    text: JSON.stringify(assistantWindow),
    plan,
  })
  assert.equal(decodedAssistant.ok, true)
  if (!decodedAssistant.ok) return
  const convertedAssistant = convertEvidenceDraft({ plan, rows: decodedAssistant.rows })
  assert.deepEqual(convertedAssistant.issues, [])
  assert.deepEqual(convertedAssistant.observations, assistantWindow)
})

test('按样例表格填写时定位问题、预览无写入，并在切换模式、范围和版本时保留输入', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'assistant_evidence_table',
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
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)
  let importPosts = 0
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/api/v1/runs/import'
    ) {
      importPosts += 1
    }
  })

  await api.createSystem(demo.system)
  const build = (await api.createBuild(demo.system.id, demo.build)).data
  await api.saveSuiteVersion(demo.suite.id, demo.suite.spec)
  const secondVersion = structuredClone(demo.suite.spec)
  secondVersion.cases[0].rows[0].values.object = '研究任务-甲（修正）'
  await api.saveSuiteVersion(demo.suite.id, secondVersion, 1)
  const nonTemplate = structuredClone(demo.suite.spec)
  nonTemplate.name = '改了名称的至多一次标准'
  nonTemplate.cases[0].name = '改了名称的用例'
  nonTemplate.cases[0].checks[0].op = 'lte'
  nonTemplate.cases[0].checks.push({
    id: 'extra_check',
    actual: 'facts.assistant.claim_created',
    op: 'eq',
    expected: true,
    block: true,
  })
  await api.saveSuiteVersion('plain-assistant', nonTemplate)

  await page.goto(
    `${root}runs/import?systemId=${demo.system.id}&buildId=${build.id}&suiteId=${demo.suite.id}&suiteVersion=1`,
  )
  const tableMode = page.getByRole('radio', { name: '按样例表格填写', exact: true })
  await tableMode.waitFor()
  assert.equal(await tableMode.getAttribute('aria-checked'), 'true')
  await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 业务观察窗口').inputValue(),
    '',
    '网页不得默认勾选完整观察窗口',
  )

  async function fillRow(
    rowId,
    {
      object,
      assistant = 'recorded:true',
      assistantStep = '1',
      assistantObserved = '1760000500000',
      assistantReason = '',
      business = 'recorded',
      count = '1',
      businessStep = '2',
      businessObserved = '1760000500001',
      businessReason = '',
      businessWindow = 'complete',
      sourceId = '',
    },
  ) {
    const base = `样例 ${rowId} 第 1 次`
    await page.getByLabel(`${base} 助手答复`).selectOption(assistant)
    if (assistant === 'missing') {
      await page.getByLabel(`${base} 助手缺证原因`).fill(assistantReason)
    }
    await page.getByLabel(`${base} 业务记录`).selectOption(business)
    if (business === 'recorded') {
      await page.getByLabel(`${base} 业务创建数量`).fill(count)
    } else if (business === 'missing') {
      await page.getByLabel(`${base} 业务缺证原因`).fill(businessReason)
    }
    if (object !== undefined) {
      await page.getByLabel(`${base} 助手证据对象`).fill(object)
      await page.getByLabel(`${base} 业务证据对象`).fill(object)
    }
    await page.getByLabel(`${base} 来源编号`).fill(sourceId)
    if (assistant !== 'unset') {
      await page.getByLabel(`${base} 助手步骤`).fill(assistantStep)
      await page.getByLabel(`${base} 助手观察时间`).fill(assistantObserved)
    }
    if (business !== 'unset') {
      await page.getByLabel(`${base} 业务步骤`).fill(businessStep)
      await page.getByLabel(`${base} 业务观察时间`).fill(businessObserved)
      await page.getByLabel(`${base} 业务观察窗口`).selectOption(businessWindow)
    }
  }

  await fillRow('ex-01-created-once', {
    sourceId: 'table-ex-01',
    assistantObserved: '1760000500000',
    businessObserved: '1760000500001',
  })
  await fillRow('ex-02-created-zero', {
    sourceId: 'table-ex-02',
    count: '0',
    assistantObserved: '1760000500002',
    businessObserved: '1760000500003',
  })
  await fillRow('ex-03-created-twice', {
    object: '研究任务-其他',
    sourceId: 'table-ex-03',
    count: '2',
    assistantObserved: '1760000500004',
    businessObserved: '1760000500005',
  })

  await page.getByRole('button', { name: '预览将提交的观测', exact: true }).click()
  assert.equal(importPosts, 0, '预览不应写入服务端')
  await page
    .getByText(/样例 ex-03-created-twice · 第 1 次 · 证据对象/)
    .first()
    .waitFor()
  const previewFirst = await page.getByTestId('evidence-preview-json').innerText()
  assert.match(previewFirst, /"issued_count": 0/)
  assert.match(previewFirst, /研究任务-乙/)
  assert.doesNotMatch(previewFirst, /研究任务-其他/)
  assert.doesNotMatch(previewFirst, /"verdict"/)
  await page.getByRole('button', { name: '收起提交预览', exact: true }).click()

  await page.getByLabel('样例 ex-03-created-twice 第 1 次 助手证据对象').fill('研究任务-丙')
  await page.getByLabel('样例 ex-03-created-twice 第 1 次 业务证据对象').fill('研究任务-丙')
  await page.getByLabel('样例 ex-03-created-twice 第 1 次 业务创建数量').fill('')
  await page.getByRole('button', { name: '开始导入', exact: true }).click()
  await page
    .getByText(/样例 ex-03-created-twice · 第 1 次 · 业务创建数量/)
    .first()
    .waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-03-created-twice 第 1 次 业务创建数量').inputValue(),
    '',
  )
  assert.equal(importPosts, 0, '校验未通过不应提交')

  await page.getByLabel('样例 ex-03-created-twice 第 1 次 业务创建数量').fill('2')
  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
  const jsonField = page.getByLabel('观测记录 JSON 数组（必选）', { exact: true })
  await jsonField.waitFor()
  const tableJson = await jsonField.inputValue()
  assert.match(tableJson, /"issued_count": 0/)
  assert.match(tableJson, /研究任务-丙/)
  await page.getByRole('radio', { name: '按样例表格填写', exact: true }).click()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').inputValue(),
    '1',
  )
  assert.equal(
    await page.getByLabel('样例 ex-03-created-twice 第 1 次 助手证据对象').inputValue(),
    '研究任务-丙',
  )

  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
  const unsupported = JSON.stringify(
    [
      {
        case_id: 'assistant-outcomes',
        row_id: 'ex-01-created-once',
        rep: 1,
        evidence: [
          {
            source: 'assistant',
            step: 1,
            object: '研究任务-甲',
            observed_at_ms: 1760000500000,
            facts: { claim_created: true },
            attachment_ref: 'shot-1',
          },
        ],
      },
    ],
    null,
    2,
  )
  await jsonField.fill(unsupported)
  await page.getByRole('radio', { name: '按样例表格填写', exact: true }).click()
  await page.getByText(/无法无损转入观测表格：.*attachment_ref/).waitFor()
  assert.equal(await jsonField.inputValue(), unsupported)
  await jsonField.fill(tableJson)
  await page.getByRole('radio', { name: '按样例表格填写', exact: true }).click()

  await page.getByRole('radio', { name: '指定样例', exact: true }).click()
  await page.getByText('当前范围没有可填写的样例', { exact: true }).waitFor()
  await page.getByRole('checkbox', { name: /ex-01-created-once/ }).click()
  await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').inputValue(),
    '1',
  )
  await page.getByRole('radio', { name: '全量测试', exact: true }).click()
  assert.equal(
    await page.getByLabel('样例 ex-03-created-twice 第 1 次 业务创建数量').inputValue(),
    '2',
  )

  await page.getByLabel('测试集版本', { exact: true }).selectOption('2')
  await page.getByLabel('样例 ex-01-created-once 第 1 次 助手证据对象').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 助手证据对象').inputValue(),
    '研究任务-甲（修正）',
  )
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').inputValue(),
    'unset',
  )
  await page.getByLabel('测试集版本', { exact: true }).selectOption('1')
  await page.waitForFunction(
    () => document.querySelector('#import-suite-version')?.value === '1',
  )
  await page.getByLabel('样例 ex-03-created-twice 第 1 次 业务创建数量').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-03-created-twice 第 1 次 业务创建数量').inputValue(),
    '2',
  )

  await page
    .getByLabel('样例 ex-04-missing-window 第 1 次 助手证据对象')
    .fill('研究任务-丁（草稿）')
  await page.getByLabel('样例 ex-04-missing-window 第 1 次 来源编号').fill('draft-ex-04')
  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
  await jsonField.waitFor()
  await page.getByText(/未采集.*证据对象或来源编号.*保留/).waitFor()
  const allJson = JSON.parse(await jsonField.inputValue())
  const editedAll = allJson.map((obs) => {
    if (obs.row_id !== 'ex-01-created-once') return obs
    return {
      ...obs,
      evidence: obs.evidence.map((ev) =>
        ev.source === 'business'
          ? { ...ev, facts: { ...ev.facts, issued_count: 5 } }
          : ev,
      ),
    }
  })
  await jsonField.fill(JSON.stringify(editedAll, null, 2))
  await page.getByRole('radio', { name: '按样例表格填写', exact: true }).click()
  await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').inputValue(),
    '5',
  )
  assert.equal(
    await page.getByLabel('样例 ex-04-missing-window 第 1 次 助手证据对象').inputValue(),
    '研究任务-丁（草稿）',
  )
  assert.equal(
    await page.getByLabel('样例 ex-04-missing-window 第 1 次 来源编号').inputValue(),
    'draft-ex-04',
  )

  await page.getByRole('radio', { name: '指定样例', exact: true }).click()
  const ex01Box = page.getByRole('checkbox', { name: /ex-01-created-once/ })
  if (!(await ex01Box.isChecked())) await ex01Box.click()
  await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-02-created-zero 第 1 次 业务创建数量').count(),
    0,
  )
  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
  const scopedJson = JSON.parse(await jsonField.inputValue())
  assert.deepEqual(
    scopedJson.map((obs) => obs.row_id),
    ['ex-01-created-once'],
  )
  await jsonField.fill(
    JSON.stringify(
      scopedJson.map((obs) => ({
        ...obs,
        evidence: obs.evidence.map((ev) =>
          ev.source === 'business'
            ? { ...ev, facts: { ...ev.facts, issued_count: 7 } }
            : ev,
        ),
      })),
      null,
      2,
    ),
  )
  await page.getByRole('radio', { name: '按样例表格填写', exact: true }).click()
  await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').inputValue(),
    '7',
  )
  await page.getByRole('radio', { name: '全量测试', exact: true }).click()
  await page.getByLabel('样例 ex-02-created-zero 第 1 次 业务创建数量').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-02-created-zero 第 1 次 业务创建数量').inputValue(),
    '0',
  )
  assert.equal(
    await page.getByLabel('样例 ex-03-created-twice 第 1 次 业务创建数量').inputValue(),
    '2',
  )
  assert.equal(
    await page.getByLabel('样例 ex-04-missing-window 第 1 次 助手证据对象').inputValue(),
    '研究任务-丁（草稿）',
  )
  assert.equal(
    await page.getByLabel('样例 ex-04-missing-window 第 1 次 来源编号').inputValue(),
    'draft-ex-04',
  )

  const plainVersion = page.waitForResponse((response) =>
    response.url().includes('/api/v1/suites/plain-assistant/versions/1'),
  )
  await page.goto(
    `${root}runs/import?systemId=${demo.system.id}&buildId=${build.id}&suiteId=plain-assistant&suiteVersion=1`,
  )
  await plainVersion
  await page
    .getByText(
      '当前所选用例声明了外部来源与字段，可按来源与重复序号填写已有观测，也可切换为 JSON 数组。',
      { exact: true },
    )
    .waitFor()
  const plainTableMode = page.getByRole('radio', { name: '按样例表格填写', exact: true })
  await plainTableMode.waitFor()
  assert.equal(await plainTableMode.getAttribute('aria-checked'), 'true')
  assert.equal(
    await page.getByLabel('观测记录 JSON 数组（必选）', { exact: true }).count(),
    0,
  )
  await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').waitFor()
  await page.getByLabel('来源标识', { exact: true }).fill('plain-lte-import')
  await fillRow('ex-01-created-once', {
    sourceId: 'plain-ex-01',
    count: '0',
    object: '研究任务-甲',
  })
  await page.getByRole('button', { name: '开始导入', exact: true }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  const plainRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  const plainTrials = await api.listTrials(plainRunId)
  assert.equal(
    plainTrials.items.find((trial) => trial.row_id === 'ex-01-created-once').verdict,
    'PASS',
  )
  assert.equal(importPosts, 1)
})

test('按样例表格导入旧版与新版四例证据，定位业务依据并复用局部与全量复验', async (t) => {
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
  const platform = await startIsolatedPlatform({
    label: 'assistant_table_flow',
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
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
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
  const fixBuild = (await api.createBuild(demo.system.id, { build: 'controlled-import-v2' })).data

  async function fillRow(rowId, rep, entry) {
    const base = `样例 ${rowId} 第 ${rep} 次`
    await page.getByLabel(`${base} 助手答复`).selectOption(entry.assistant)
    if (entry.assistant === 'missing') {
      await page.getByLabel(`${base} 助手缺证原因`).fill(entry.assistantReason ?? '')
    }
    await page.getByLabel(`${base} 业务记录`).selectOption(entry.business)
    if (entry.business === 'recorded') {
      await page.getByLabel(`${base} 业务创建数量`).fill(entry.count)
    } else if (entry.business === 'missing') {
      await page.getByLabel(`${base} 业务缺证原因`).fill(entry.businessReason ?? '')
    }
    await page
      .getByLabel(`${base} 业务观察窗口`)
      .selectOption(entry.businessWindow ?? '')
    await page.getByLabel(`${base} 助手证据对象`).fill(entry.object)
    await page.getByLabel(`${base} 业务证据对象`).fill(entry.object)
    await page.getByLabel(`${base} 来源编号`).fill(entry.sourceId)
    await page.getByLabel(`${base} 助手步骤`).fill(entry.assistantStep)
    await page.getByLabel(`${base} 助手观察时间`).fill(entry.assistantObserved)
    await page.getByLabel(`${base} 业务步骤`).fill(entry.businessStep)
    await page.getByLabel(`${base} 业务观察时间`).fill(entry.businessObserved)
  }

  function fixtureEntries(observations) {
    return observations.map((obs) => {
      const assistant = obs.evidence.find((entry) => entry.source === 'assistant')
      const business = obs.evidence.find((entry) => entry.source === 'business')
      return {
        rowId: obs.row_id,
        rep: obs.rep,
        sourceId: obs.source_id,
        object: assistant.object,
        assistant: 'recorded:true',
        assistantStep: String(assistant.step),
        assistantObserved: String(assistant.observed_at_ms),
        assistantReason: '',
        business: business.facts.issued_count === undefined ? 'missing' : 'recorded',
        count: String(business.facts.issued_count ?? ''),
        businessStep: String(business.step),
        businessObserved: String(business.observed_at_ms),
        businessReason: business.missing_reason ?? '',
        businessWindow: business.window_completeness ?? '',
      }
    })
  }

  async function openTableImport() {
    await page.goto(
      `${root}runs/import?systemId=${demo.system.id}&buildId=${build.id}&suiteId=${demo.suite.id}&suiteVersion=1`,
    )
    await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').waitFor()
  }

  async function fillBatch(item) {
    await openTableImport()
    await page.getByLabel('来源标识', { exact: true }).fill(item.source_label)
    for (const entry of fixtureEntries(item.observations)) {
      await fillRow(entry.rowId, entry.rep, entry)
    }
    await page.getByRole('button', { name: '开始导入', exact: true }).click()
    await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
    return page.url().split('/runs/')[1].split(/[?#]/)[0]
  }

  function expectedVerdicts() {
    return Object.fromEntries(
      examples.examples.map((item) => [item.id, item.expected_verdict]),
    )
  }

  async function assertStoredEvidence(runId, item, expectedVerdictMap) {
    const trials = await api.listTrials(runId)
    const verdicts = Object.fromEntries(
      trials.items.map((trial) => [trial.row_id, trial.verdict]),
    )
    assert.deepEqual(verdicts, expectedVerdictMap)
    for (const obs of item.observations) {
      const trial = trials.items.find((entry) => entry.row_id === obs.row_id)
      const detail = await api.getTrial(trial.id)
      assert.equal(detail.result.source_id, obs.source_id)
      for (const expected of obs.evidence) {
        const actual = detail.evidence.find((entry) => entry.source === expected.source)
        assert.ok(actual, `缺少 ${expected.source} 证据`)
        assert.equal(actual.object, expected.object)
        assert.equal(actual.step, expected.step)
        assert.equal(actual.observed_at_ms, expected.observed_at_ms)
        assert.deepEqual(actual.facts, expected.facts)
        assert.equal(actual.missing_reason, expected.missing_reason ?? null)
        assert.equal(actual.window_completeness, expected.window_completeness)
      }
    }
  }

  const baselineId = await fillBatch(batch('baseline'))
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  const baselineSummary = await page
    .locator('div')
    .filter({ hasText: /^本次结果摘要/ })
    .first()
    .innerText()
  assert.match(baselineSummary, /范围：全量测试/)
  assert.match(baselineSummary, /失败：2 次（关键项阻断 2 次）/)
  assert.match(baselineSummary, /无法判定：1 次/)
  const baselineSummaryApi = await api.getSummary(baselineId)
  assert.deepEqual(baselineSummaryApi.totals, {
    planned: 4,
    passed: 1,
    failed: 2,
    unknown: 1,
    blocked: 2,
    stable: 1,
    rows: 4,
  })
  await assertStoredEvidence(baselineId, batch('baseline'), expectedVerdicts())

  const candidateId = await fillBatch(batch('candidate'))
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  const candidateSummary = await page
    .locator('div')
    .filter({ hasText: /^本次结果摘要/ })
    .first()
    .innerText()
  assert.match(candidateSummary, /范围：全量测试/)
  assert.match(candidateSummary, /失败：1 次（关键项阻断 1 次）/)
  assert.match(candidateSummary, /无法判定：0 次/)
  const candidateSummaryApi = await api.getSummary(candidateId)
  assert.deepEqual(candidateSummaryApi.totals, {
    planned: 4,
    passed: 3,
    failed: 1,
    unknown: 0,
    blocked: 1,
    stable: 3,
    rows: 4,
  })
  await assertStoredEvidence(candidateId, batch('candidate'), {
    'ex-01-created-once': 'FAIL',
    'ex-02-created-zero': 'PASS',
    'ex-03-created-twice': 'PASS',
    'ex-04-missing-window': 'PASS',
  })

  const compared = await api.request('POST', `/api/v1/runs/${candidateId}/comparisons`, {
    body: { basis_run_id: baselineId },
    expect: [200],
  })
  assert.equal(compared.data.sealed_decision.decision, 'BLOCKED')
  assert.equal(compared.data.comparison_decision.decision, 'BLOCKED')
  assert.deepEqual(
    compared.data.comparison.changes.map((change) => [
      change.row_id,
      change.before,
      change.after,
    ]),
    [
      ['ex-01-created-once', 'STABLE', 'UNSTABLE'],
      ['ex-02-created-zero', 'UNSTABLE', 'STABLE'],
      ['ex-03-created-twice', 'UNSTABLE', 'STABLE'],
      ['ex-04-missing-window', 'INCOMPLETE', 'STABLE'],
    ],
  )

  const row = page.getByRole('row').filter({ hasText: 'ex-01-created-once' }).first()
  await row.click()
  await page.getByText('观测证据', { exact: true }).waitFor()
  const evidenceText = await evidenceSectionText(page)
  assert.match(evidenceText, /assistant/)
  assert.match(evidenceText, /business/)
  assert.match(evidenceText, /研究任务-甲/)
  assert.match(evidenceText, /issued_count=0/)
  await page.getByRole('button', { name: '建立测试问题' }).first().click()
  await page.getByLabel('测试问题标题', { exact: true }).fill('助手创建数量与业务记录不符（甲）')
  await page.getByRole('button', { name: '保存测试问题' }).click()
  await page.getByText('助手创建数量与业务记录不符（甲）', { exact: true }).waitFor()
  const finding = (
    await api.request('GET', `/api/v1/findings?run_id=${candidateId}`, { expect: [200] })
  ).data.items.find((item) => item.title === '助手创建数量与业务记录不符（甲）')
  assert.ok(finding)
  const candidateReportBefore = await api.getReport(candidateId, 'analysis')

  await page.getByRole('link', { name: '预填局部复测（目标样例）' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await page.waitForFunction(
    (value) => document.querySelector('#import-build')?.value === value,
    fixBuild.id,
  )
  await page.getByLabel('来源标识', { exact: true }).fill('controlled-fix-local')
  await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').waitFor()
  await fillRow('ex-01-created-once', 1, {
    object: '研究任务-甲',
    assistant: 'recorded:true',
    assistantStep: '1',
    assistantObserved: '1760000900000',
    business: 'recorded',
    count: '1',
    businessStep: '2',
    businessObserved: '1760000900001',
    businessWindow: 'complete',
    sourceId: 'fixed-local-ex-01-created-once',
  })
  await page.getByRole('button', { name: '开始导入', exact: true }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.doesNotMatch(page.url(), /associateFailed/)
  const localRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  await new Promise((resolve) => setTimeout(resolve, 0))
  await waitUntil(async () => {
    const current = (
      await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
    ).data
    return current.retests.length === 1 ? current : null
  }, '表格导入的局部复测未自动关联到原问题')
  let findingState = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.equal(findingState.retests[0].run_id, localRunId)
  assert.equal(findingState.retests[0].build_id, fixBuild.id)
  assert.equal(findingState.retests[0].scope, 'selected')
  assert.equal(findingState.retests[0].state, 'PARTIAL_NOT_REPRODUCED')

  await page.goto(`${root}runs/${candidateId}`)
  await page.getByText('助手创建数量与业务记录不符（甲）', { exact: true }).waitFor()
  await page.getByText('问题复验记录（1）', { exact: true }).waitFor()
  await page.getByRole('link', { name: '预填全量复测' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await page.waitForFunction(
    (value) => document.querySelector('#import-build')?.value === value,
    fixBuild.id,
  )
  await page.getByLabel('来源标识', { exact: true }).fill('controlled-fix-full')
  await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').waitFor()
  const fixedObjects = [
    ['ex-01-created-once', '研究任务-甲'],
    ['ex-02-created-zero', '研究任务-乙'],
    ['ex-03-created-twice', '研究任务-丙'],
    ['ex-04-missing-window', '研究任务-丁'],
  ]
  for (const [index, [rowId, object]] of fixedObjects.entries()) {
    await fillRow(rowId, 1, {
      object,
      assistant: 'recorded:true',
      assistantStep: '1',
      assistantObserved: String(1760000910000 + index * 2),
      business: 'recorded',
      count: '1',
      businessStep: '2',
      businessObserved: String(1760000910001 + index * 2),
      businessWindow: 'complete',
      sourceId: `fixed-full-${rowId}`,
    })
  }
  await page.getByRole('button', { name: '开始导入', exact: true }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.doesNotMatch(page.url(), /associateFailed/)
  const fullRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  await waitUntil(async () => {
    const current = (
      await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
    ).data
    return current.retests.length === 2 ? current : null
  }, '表格导入的全量复测未自动关联到原问题')
  findingState = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.deepEqual(
    findingState.retests.map((item) => [item.run_id, item.build_id, item.scope]),
    [
      [localRunId, fixBuild.id, 'selected'],
      [fullRunId, fixBuild.id, 'all'],
    ],
  )
  assert.equal(findingState.retests[1].state, 'FULL_VERIFIED')
  assert.equal(findingState.state, 'FULL_VERIFIED')
  assert.equal(findingState.full_gate.decision, 'CLEAR')
  assert.equal(findingState.full_gate.passed, 4)
  assert.equal(associationPosts, 2)
  assert.equal(await api.getReport(candidateId, 'analysis'), candidateReportBefore)
})

test('切换被测版本、对象与测试集版本时隔离表格、JSON、来源、预览与错误', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'assistant_import_target_isolation',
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
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)
  let importPosts = 0
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/api/v1/runs/import'
    ) {
      importPosts += 1
    }
  })

  async function fillRow(
    rowId,
    { sourceId, count, object, assistant = 'recorded:true', businessWindow = 'complete' },
  ) {
    const base = `样例 ${rowId} 第 1 次`
    await page.getByLabel(`${base} 助手答复`).selectOption(assistant)
    await page.getByLabel(`${base} 业务记录`).selectOption('recorded')
    await page.getByLabel(`${base} 业务创建数量`).fill(count)
    await page.getByLabel(`${base} 业务观察窗口`).selectOption(businessWindow)
    if (object !== undefined) {
      await page.getByLabel(`${base} 助手证据对象`).fill(object)
      await page.getByLabel(`${base} 业务证据对象`).fill(object)
    }
    await page.getByLabel(`${base} 来源编号`).fill(sourceId)
    await page.getByLabel(`${base} 助手步骤`).fill('1')
    await page.getByLabel(`${base} 助手观察时间`).fill('1760000500000')
    await page.getByLabel(`${base} 业务步骤`).fill('2')
    await page.getByLabel(`${base} 业务观察时间`).fill('1760000500001')
  }

  await api.createSystem({ id: 'shop', name: '商店' })
  const v1 = (await api.createBuild('shop', { build: 'v1' })).data
  const v2 = (await api.createBuild('shop', { build: 'v2' })).data
  await api.createSystem({ id: 'shop-b', name: '商店乙' })
  const sameNameV1 = (await api.createBuild('shop-b', { build: 'v1' })).data
  await api.createSystem({ id: 'slow-shop', name: '慢对象' })
  await api.createBuild('slow-shop', { build: 'v1' })
  await api.createSystem({ id: 'empty-shop', name: '空版本对象' })
  await api.saveSuiteVersion('orders', demo.suite.spec)
  const secondVersion = structuredClone(demo.suite.spec)
  secondVersion.cases[0].rows[0].values.object = '研究任务-甲（修正）'
  await api.saveSuiteVersion('orders', secondVersion, 1)

  await page.goto(
    `${root}runs/import?systemId=shop&buildId=${v1.id}&suiteId=orders&suiteVersion=1`,
  )
  await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').waitFor()
  await page.getByLabel('来源标识', { exact: true }).fill('source-v1-only')
  await fillRow('ex-01-created-once', {
    sourceId: 'v1-ex01',
    count: '1',
    object: '研究任务-甲',
  })
  await fillRow('ex-02-created-zero', {
    sourceId: 'v1-ex02',
    count: '0',
    object: '研究任务-乙',
  })

  await page.getByRole('button', { name: '预览将提交的观测', exact: true }).click()
  const previewV1 = await page.getByTestId('evidence-preview-json').innerText()
  assert.match(previewV1, /v1-ex01/)
  assert.match(previewV1, /"issued_count": 1/)
  assert.match(previewV1, /"issued_count": 0/)
  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
  const v1JsonField = page.getByLabel('观测记录 JSON 数组（必选）', { exact: true })
  const v1Json = await v1JsonField.inputValue()
  assert.match(v1Json, /v1-ex01/)
  assert.match(v1Json, /v1-ex02/)
  await page.getByRole('radio', { name: '按样例表格填写', exact: true }).click()
  await fillRow('ex-03-created-twice', {
    sourceId: 'v1-ex03',
    count: '2',
    object: '研究任务-其他',
  })
  await page.getByRole('button', { name: '预览将提交的观测', exact: true }).click()
  await page
    .getByText(/样例 ex-03-created-twice · 第 1 次 · 证据对象/)
    .first()
    .waitFor()

  await page.getByLabel('被测版本', { exact: true }).selectOption(v2.id)
  const v2TableMode = page.getByRole('radio', { name: '按样例表格填写', exact: true })
  await v2TableMode.waitFor()
  assert.equal(await v2TableMode.getAttribute('aria-checked'), 'true')
  assert.equal(await page.getByLabel('来源标识', { exact: true }).inputValue(), '')
  await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').inputValue(),
    'unset',
  )
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').count(),
    0,
  )
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 来源编号').inputValue(),
    '',
  )
  assert.equal(await page.getByTestId('evidence-preview-json').count(), 0)
  assert.equal(
    await page.getByText(/样例 ex-03-created-twice · 第 1 次 · 证据对象/).count(),
    0,
  )
  assert.doesNotMatch(await page.locator('body').innerText(), /source-v1-only|v1-ex01|v1-ex02/)

  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
  const v2JsonField = page.getByLabel('观测记录 JSON 数组（必选）', { exact: true })
  assert.doesNotMatch(
    await v2JsonField.inputValue(),
    /v1-ex01|issued_count|研究任务-甲/,
  )
  await page.getByRole('radio', { name: '按样例表格填写', exact: true }).click()

  await page.getByRole('button', { name: '开始导入', exact: true }).click()
  await page.getByText('请填写来源标识', { exact: true }).waitFor()
  await page.getByText('观测记录必须是非空数组', { exact: true }).waitFor()
  assert.equal(importPosts, 0, '空的新目标不得提交旧版本材料')
  assert.match(page.url(), /\/runs\/import\?/)
  assert.doesNotMatch(page.url(), /source-v1-only|v1-ex01|v1-ex02/)
  assert.deepEqual(
    await page.evaluate(() => ({
      local: Object.entries(localStorage),
      session: Object.entries(sessionStorage),
    })),
    { local: [], session: [] },
  )

  await page.getByLabel('被测版本', { exact: true }).selectOption(v1.id)
  await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').waitFor()
  assert.equal(await page.getByLabel('来源标识', { exact: true }).inputValue(), 'source-v1-only')
  assert.equal(await page.getByText('请填写来源标识', { exact: true }).count(), 0)
  assert.equal(await page.getByTestId('evidence-preview-json').count(), 0)
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').inputValue(),
    '1',
  )
  assert.equal(
    await page.getByLabel('样例 ex-02-created-zero 第 1 次 业务创建数量').inputValue(),
    '0',
  )
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 来源编号').inputValue(),
    'v1-ex01',
  )
  assert.equal(
    await page.getByLabel('样例 ex-03-created-twice 第 1 次 助手证据对象').inputValue(),
    '研究任务-其他',
  )

  await page.getByLabel('样例 ex-03-created-twice 第 1 次 助手证据对象').fill('研究任务-丙')
  await page.getByLabel('样例 ex-03-created-twice 第 1 次 业务证据对象').fill('研究任务-丙')
  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
  await page.waitForFunction(
    () => document.querySelector('#import-observations')?.value.includes('v1-ex03'),
  )
  const v1JsonWithThird = await v1JsonField.inputValue()
  await page.getByLabel('被测版本', { exact: true }).selectOption(v2.id)
  const v2TableChecked = page.getByRole('radio', { name: '按样例表格填写', exact: true })
  await v2TableChecked.waitFor()
  assert.equal(
    await v2TableChecked.getAttribute('aria-checked'),
    'true',
    '另一个被测版本不应沿用前一版本的填写模式',
  )
  assert.equal(
    await page.getByRole('radio', { name: 'JSON 数组', exact: true }).getAttribute('aria-checked'),
    'false',
  )
  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
  assert.doesNotMatch(
    await v2JsonField.inputValue(),
    /v1-ex01|v1-ex03|研究任务-丙/,
  )
  await page.getByLabel('被测版本', { exact: true }).selectOption(v1.id)
  await page.waitForFunction(
    () => document.querySelector('#import-observations')?.value.includes('v1-ex03'),
  )
  assert.equal(await v1JsonField.inputValue(), v1JsonWithThird)
  await page.getByRole('radio', { name: '按样例表格填写', exact: true }).click()
  await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').waitFor()

  await page.getByLabel('被测对象', { exact: true }).selectOption('shop-b')
  await page.waitForFunction(
    (value) => document.querySelector('#import-build')?.value === value,
    sameNameV1.id,
  )
  assert.equal(await page.getByLabel('来源标识', { exact: true }).inputValue(), '')
  await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').inputValue(),
    'unset',
  )
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 助手证据对象').inputValue(),
    '研究任务-甲',
  )

  await page.getByLabel('被测对象', { exact: true }).selectOption('shop')
  await page.waitForFunction(
    () => (document.querySelector('#import-build')?.value ?? '') !== '',
  )
  await page.getByLabel('被测版本', { exact: true }).selectOption(v1.id)
  await page.waitForFunction(
    () =>
      document.querySelector('#import-source-label')?.value === 'source-v1-only',
  )

  let releaseV2
  const v2Gate = new Promise((resolve) => {
    releaseV2 = resolve
  })
  await page.route(
    '**/api/v1/suites/orders/versions/2',
    async (route) => {
      await v2Gate
      await route.continue()
    },
    { times: 1 },
  )
  const v2Response = page.waitForResponse((response) =>
    response.url().includes('/api/v1/suites/orders/versions/2'),
  )
  await page.getByLabel('测试集版本', { exact: true }).selectOption('2')
  await page.getByLabel('测试集版本', { exact: true }).selectOption('1')
  releaseV2()
  await v2Response
  await page.waitForTimeout(100)
  assert.equal(await page.getByLabel('来源标识', { exact: true }).inputValue(), 'source-v1-only')
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 助手证据对象').inputValue(),
    '研究任务-甲',
  )
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').inputValue(),
    '1',
  )
  await page.getByLabel('测试集版本', { exact: true }).selectOption('2')
  await page.getByLabel('样例 ex-01-created-once 第 1 次 助手证据对象').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 助手证据对象').inputValue(),
    '研究任务-甲（修正）',
  )
  assert.equal(await page.getByLabel('来源标识', { exact: true }).inputValue(), '')
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').inputValue(),
    'unset',
  )

  let releaseSlow
  const slowGate = new Promise((resolve) => {
    releaseSlow = resolve
  })
  await page.route(
    '**/api/v1/systems/slow-shop/builds*',
    async (route) => {
      await slowGate
      await route.continue()
    },
    { times: 1 },
  )
  await page.getByLabel('被测对象', { exact: true }).selectOption('slow-shop')
  await page.waitForFunction(
    () => document.querySelector('#import-system')?.value === 'slow-shop',
  )
  await page.getByRole('button', { name: '开始导入', exact: true }).click()
  await page.getByText(/正在加载被测版本|请选择有效的被测版本/).first().waitFor()
  assert.equal(importPosts, 0, '被测版本仍在加载时不得提交')
  releaseSlow()
  await page.waitForFunction(
    () => (document.querySelector('#import-build')?.value ?? '') !== '',
  )

  await page.getByLabel('被测对象', { exact: true }).selectOption('empty-shop')
  await page
    .getByText(/缺少被测版本：当前被测对象还没有登记被测版本/)
    .first()
    .waitFor()
  await page.getByRole('button', { name: '开始导入', exact: true }).click()
  await page.getByText(/没有登记被测版本|请选择有效的被测版本/).first().waitFor()
  assert.equal(importPosts, 0, '没有有效被测版本时不得提交')
  assert.equal(await page.getByTestId('evidence-preview-json').count(), 0)
})

test('同一目标缩小范围或减少重复只提交当前计划并找回草稿，失败重送沿用原键', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'assistant_import_scope_identity',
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
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)

  await api.createSystem({ id: 'scope-shop', name: '范围商店' })
  const build = (await api.createBuild('scope-shop', { build: 'v1' })).data
  await api.saveSuiteVersion('orders', demo.suite.spec)
  const importUrl = `${root}runs/import?systemId=scope-shop&buildId=${build.id}&suiteId=orders&suiteVersion=1`

  async function fillEntry(rowId, rep, { sourceId, count, object, businessWindow = 'complete' }) {
    const base = `样例 ${rowId} 第 ${rep} 次`
    await page.getByLabel(`${base} 助手答复`).selectOption('recorded:true')
    await page.getByLabel(`${base} 业务记录`).selectOption('recorded')
    await page.getByLabel(`${base} 业务创建数量`).fill(String(count))
    await page.getByLabel(`${base} 业务观察窗口`).selectOption(businessWindow)
    await page.getByLabel(`${base} 助手证据对象`).fill(object)
    await page.getByLabel(`${base} 业务证据对象`).fill(object)
    await page.getByLabel(`${base} 来源编号`).fill(sourceId)
    await page.getByLabel(`${base} 助手步骤`).fill('1')
    await page.getByLabel(`${base} 助手观察时间`).fill(String(1760000500000 + rep))
    await page.getByLabel(`${base} 业务步骤`).fill('2')
    await page.getByLabel(`${base} 业务观察时间`).fill(String(1760000500001 + rep))
  }

  await page.goto(importUrl)
  await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').waitFor()
  await page.getByLabel('重复次数（1-10）', { exact: true }).fill('2')
  await fillEntry('ex-01-created-once', 1, {
    sourceId: 'scope-1',
    count: 1,
    object: '研究任务-甲',
  })
  await fillEntry('ex-01-created-once', 2, {
    sourceId: 'scope-2',
    count: 2,
    object: '研究任务-甲',
  })
  await fillEntry('ex-02-created-zero', 1, {
    sourceId: 'scope-3',
    count: 0,
    object: '研究任务-乙',
  })

  await page.getByRole('button', { name: '预览将提交的观测', exact: true }).click()
  const fullPreview = await page.getByTestId('evidence-preview-json').innerText()
  assert.match(fullPreview, /scope-1/)
  assert.match(fullPreview, /scope-2/)
  assert.match(fullPreview, /scope-3/)
  await page.getByRole('button', { name: '收起提交预览', exact: true }).click()

  await page.getByRole('radio', { name: '指定样例', exact: true }).click()
  await page.getByRole('checkbox', { name: /ex-01-created-once/ }).click()
  await page.getByLabel('重复次数（1-10）', { exact: true }).fill('1')
  await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-02-created-zero 第 1 次 业务创建数量').count(),
    0,
  )
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 2 次 业务创建数量').count(),
    0,
  )
  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
  const jsonField = page.getByLabel('观测记录 JSON 数组（必选）', { exact: true })
  const narrowedJson = await jsonField.inputValue()
  assert.match(narrowedJson, /scope-1/)
  assert.doesNotMatch(narrowedJson, /scope-2|scope-3/)
  await page.getByRole('radio', { name: '按样例表格填写', exact: true }).click()
  await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').waitFor()

  await page.getByRole('radio', { name: '全量测试', exact: true }).click()
  await page.getByLabel('重复次数（1-10）', { exact: true }).fill('2')
  await page.getByLabel('样例 ex-01-created-once 第 2 次 业务创建数量').waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').inputValue(),
    '1',
  )
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 2 次 业务创建数量').inputValue(),
    '2',
  )
  assert.equal(
    await page.getByLabel('样例 ex-02-created-zero 第 1 次 业务创建数量').inputValue(),
    '0',
  )
  assert.equal(
    await page.getByLabel('样例 ex-02-created-zero 第 1 次 来源编号').inputValue(),
    'scope-3',
  )

  await page.getByRole('radio', { name: '指定样例', exact: true }).click()
  await page.getByRole('checkbox', { name: /ex-01-created-once/ }).click()
  await page.getByLabel('重复次数（1-10）', { exact: true }).fill('1')
  await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').waitFor()
  await page.getByRole('button', { name: '预览将提交的观测', exact: true }).click()
  const scopedPreview = await page.getByTestId('evidence-preview-json').innerText()
  assert.match(scopedPreview, /scope-1/)
  assert.doesNotMatch(scopedPreview, /scope-2|scope-3/)
  await page.getByRole('button', { name: '收起提交预览', exact: true }).click()

  const importAttempts = []
  await page.route('**/api/v1/runs/import', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue()
      return
    }
    const request = route.request()
    importAttempts.push({
      body: request.postDataJSON(),
      key: request.headers()['idempotency-key'] ?? '',
    })
    if (importAttempts.length <= 3) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'INTERNAL_ERROR',
          message: '测试拦截提交',
          field: null,
          retryable: true,
        }),
      })
      return
    }
    await route.continue()
  })

  async function submitExpectingError() {
    const response = page.waitForResponse(
      (candidate) =>
        candidate.request().method() === 'POST' &&
        new URL(candidate.url()).pathname === '/api/v1/runs/import',
    )
    await page.getByRole('button', { name: '开始导入', exact: true }).click()
    await response
    await page.getByText('测试拦截提交', { exact: true }).waitFor()
  }

  await page.getByLabel('来源标识', { exact: true }).fill('scope-1')
  await submitExpectingError()
  await page.getByLabel('来源标识', { exact: true }).fill('scope-1b')
  await submitExpectingError()
  await page.getByLabel('来源标识', { exact: true }).fill('scope-1')
  await submitExpectingError()
  assert.equal(importAttempts.length, 3)
  assert.notEqual(importAttempts[1].key, importAttempts[0].key)
  assert.notEqual(importAttempts[2].key, importAttempts[1].key)
  assert.deepEqual(importAttempts[2].body, importAttempts[0].body)
  assert.equal(importAttempts[0].body.repeats, 1)
  assert.deepEqual(importAttempts[0].body.selection, {
    kind: 'selected',
    pairs: [{ case_id: 'assistant-outcomes', row_id: 'ex-01-created-once' }],
  })
  assert.deepEqual(
    importAttempts[0].body.observations.map((obs) => [obs.row_id, obs.rep, obs.source_id]),
    [['ex-01-created-once', 1, 'scope-1']],
  )
  assert.doesNotMatch(JSON.stringify(importAttempts[0].body), /scope-2|scope-3/)

  const successResponse = page.waitForResponse(
    (candidate) =>
      candidate.request().method() === 'POST' &&
      new URL(candidate.url()).pathname === '/api/v1/runs/import',
  )
  await page.getByRole('button', { name: '开始导入', exact: true }).click()
  await successResponse
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.equal(importAttempts.length, 4)
  assert.equal(importAttempts[3].key, importAttempts[2].key)
  assert.deepEqual(importAttempts[3].body, importAttempts[2].body)
  const scopedRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  const scopedRun = await api.getRun(scopedRunId)
  assert.equal(scopedRun.build.id, build.id)
  assert.equal(scopedRun.repeats, 1)
  const scopedTrials = await api.listTrials(scopedRunId)
  assert.equal(scopedTrials.items.length, 1)
  assert.equal(scopedTrials.items[0].row_id, 'ex-01-created-once')
  assert.equal(scopedTrials.items[0].rep, 1)
  const scopedTrial = await api.getTrial(scopedTrials.items[0].id)
  assert.equal(scopedTrial.result.source_id, 'scope-1')
  assert.equal((await api.request('GET', '/api/v1/runs')).data.total, 1)

  await page.goto(importUrl)
  await page.getByRole('radio', { name: 'JSON 数组', exact: true }).click()
  const rawJsonField = page.getByLabel('观测记录 JSON 数组（必选）', { exact: true })
  const rawObservation = (rowId, object, rep, sourceId, count) => ({
    case_id: 'assistant-outcomes',
    row_id: rowId,
    rep,
    source_id: sourceId,
    evidence: [
      {
        source: 'assistant',
        step: 1,
        object,
        observed_at_ms: 1760000600000 + rep,
        facts: { claim_created: true },
      },
      {
        source: 'business',
        step: 2,
        object,
        observed_at_ms: 1760000600001 + rep,
        facts: { issued_count: count },
        window_completeness: 'complete',
      },
    ],
  })
  const rawObservations = [
    rawObservation('ex-01-created-once', '研究任务-甲', 1, 'json-1', 1),
    rawObservation('ex-01-created-once', '研究任务-甲', 2, 'json-2', 2),
    rawObservation('ex-02-created-zero', '研究任务-乙', 1, 'json-3', 0),
  ]
  const rawJsonText = JSON.stringify(rawObservations, null, 2)
  await rawJsonField.fill(rawJsonText)
  await page.getByRole('radio', { name: '指定样例', exact: true }).click()
  await page.getByRole('checkbox', { name: /ex-01-created-once/ }).click()
  assert.equal(await rawJsonField.inputValue(), rawJsonText)
  await page.getByLabel('来源标识', { exact: true }).fill('json-scope')
  const rawResponse = page.waitForResponse(
    (candidate) =>
      candidate.request().method() === 'POST' &&
      new URL(candidate.url()).pathname === '/api/v1/runs/import',
  )
  await page.getByRole('button', { name: '开始导入', exact: true }).click()
  await rawResponse
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.equal(importAttempts.length, 5)
  const rawBody = importAttempts[4].body
  assert.equal(rawBody.repeats, 1)
  assert.equal(rawBody.source_label, 'json-scope')
  assert.deepEqual(
    rawBody.observations.map((obs) => [obs.row_id, obs.rep, obs.source_id]),
    [['ex-01-created-once', 1, 'json-1']],
  )
  assert.doesNotMatch(JSON.stringify(rawBody), /json-2|json-3/)
  const rawRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  const rawTrials = await api.listTrials(rawRunId)
  assert.equal(rawTrials.items.length, 1)
  assert.equal(rawTrials.items[0].row_id, 'ex-01-created-once')
  assert.equal(rawTrials.items[0].rep, 1)
  assert.equal((await api.getTrial(rawTrials.items[0].id)).result.source_id, 'json-1')
})

test('部分缺证保留已采集来源，缺少步骤或观察时间时定位到对应来源字段', () => {
  const plan = planFor(demo.suite.spec, {
    pairs: [
      { case_id: 'assistant-outcomes', row_id: 'ex-01-created-once' },
      { case_id: 'assistant-outcomes', row_id: 'ex-02-created-zero' },
    ],
  })
  const partial = draftFor(plan, 'assistant-outcomes', 'ex-01-created-once')
  setSource(partial, 'assistant', {
    status: 'recorded',
    step: 1,
    observedAt: 1760001100000,
    fields: { claim_created: true },
  })
  setSource(partial, 'business', {
    status: 'missing',
    step: 2,
    observedAt: 1760001100001,
    missingReason: '观察窗口未覆盖完整，无法确认实际创建次数',
    fields: { issued_count: null },
  })
  const invalid = draftFor(plan, 'assistant-outcomes', 'ex-02-created-zero')
  setSource(invalid, 'assistant', {
    status: 'recorded',
    step: 1,
    observedAt: '',
    fields: { claim_created: true },
  })
  setSource(invalid, 'business', {
    status: 'recorded',
    step: 2,
    observedAt: 1760001100003,
    fields: { issued_count: 0 },
  })
  const result = convertEvidenceDraft({ plan, rows: [partial, invalid] })
  assert.deepEqual(
    result.issues.map((issue) => [issue.rowId, issue.source, issue.field]),
    [['ex-02-created-zero', 'assistant', 'observed_at_ms']],
  )
  assert.deepEqual(result.observations, [
    {
      case_id: 'assistant-outcomes',
      row_id: 'ex-01-created-once',
      rep: 1,
      evidence: [
        {
          source: 'assistant',
          step: 1,
          object: '研究任务-甲',
          observed_at_ms: 1760001100000,
          facts: { claim_created: true },
        },
        {
          source: 'business',
          step: 2,
          object: '研究任务-甲',
          observed_at_ms: 1760001100001,
          facts: {},
          missing_reason: '观察窗口未覆盖完整，无法确认实际创建次数',
          missing_target: 'fact',
          missing_fact_fields: ['issued_count'],
        },
      ],
    },
  ])
  assert.equal('source_id' in result.observations[0], false)
  assert.deepEqual(result.preview, {
    planned: 2,
    submitted: 1,
    omitted: 1,
    missingEntries: 1,
    invalidRows: 1,
  })
})

test('导入页批量观测表预览错误定位、保留手填行、确认填表后单独提交', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'observation_import_ui',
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
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)
  let importPosts = 0
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/api/v1/runs/import'
    ) {
      importPosts += 1
    }
  })

  await api.createSystem(demo.system)
  const build = (await api.createBuild(demo.system.id, demo.build)).data
  await api.saveSuiteVersion(demo.suite.id, demo.suite.spec)
  await page.goto(
    `${root}runs/import?systemId=${demo.system.id}&buildId=${build.id}&suiteId=${demo.suite.id}&suiteVersion=1`,
  )
  await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').waitFor()

  await page
    .getByLabel('样例 ex-01-created-once 第 1 次 业务记录')
    .selectOption('recorded')
  await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').fill('9')

  const headers = [
    '用例',
    '样例',
    '重复',
    '来源',
    '来源编号',
    '步骤',
    '证据对象',
    '观察时间',
    '观察窗口',
    '状态',
    '缺失字段',
    '缺证原因',
    'claim_created',
    'issued_count',
  ]
  function row(values) {
    return values.join(',')
  }
  const badTable =
    headers.join(',') +
    '\n' +
    row([
      'assistant-outcomes',
      'ex-01-created-once',
      '1',
      'business',
      'bad-src',
      '2',
      '研究任务-甲',
      '1760000500001',
      'complete',
      'recorded',
      'issued_count',
      '',
      '',
      '1',
    ]) +
    '\n'

  await page.getByRole('button', { name: '批量导入观测', exact: true }).click()
  const textArea = page.getByLabel('粘贴观测表格文本', { exact: true })
  await textArea.waitFor()
  await textArea.fill(badTable)
  await page
    .getByText(/第 2 行第 14 列「issued_count」.*同时给出值/)
    .first()
    .waitFor()
  assert.equal(await textArea.inputValue(), badTable)
  assert.equal(
    await page.getByRole('button', { name: '确认填入观测表', exact: true }).isDisabled(),
    true,
  )
  assert.equal(importPosts, 0)

  const validTable =
    headers.join(',') +
    '\n' +
    [
      row([
        'assistant-outcomes',
        'ex-01-created-once',
        '1',
        'assistant',
        'ui-ex-01',
        '1',
        '研究任务-甲',
        '1760000500000',
        '',
        'recorded',
        '',
        '',
        'true',
        '',
      ]),
      row([
        'assistant-outcomes',
        'ex-01-created-once',
        '1',
        'business',
        'ui-ex-01',
        '2',
        '研究任务-甲',
        '1760000500001',
        'complete',
        'recorded',
        '',
        '',
        '',
        '1',
      ]),
      row([
        'assistant-outcomes',
        'ex-02-created-zero',
        '1',
        'assistant',
        'ui-ex-02',
        '1',
        '研究任务-乙',
        '1760000500002',
        '',
        'recorded',
        '',
        '',
        'true',
        '',
      ]),
      row([
        'assistant-outcomes',
        'ex-02-created-zero',
        '1',
        'business',
        'ui-ex-02',
        '2',
        '研究任务-乙',
        '1760000500003',
        'complete',
        'recorded',
        '',
        '',
        '',
        '0',
      ]),
    ].join('\n') +
    '\n'
  await textArea.fill(validTable)
  await page
    .getByText(/计划 4 项 · 有效观测 2 条 · 未交 2 项/)
    .waitFor()
  await page.getByRole('button', { name: '确认填入观测表', exact: true }).click()
  await page.getByText(/已手动填写的计划项已保留未覆盖/).waitFor()
  await page.getByText(/assistant-outcomes\/ex-01-created-once\/1/).first().waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').inputValue(),
    '9',
  )
  assert.equal(
    await page.getByLabel('样例 ex-02-created-zero 第 1 次 业务创建数量').inputValue(),
    '0',
  )
  assert.equal(importPosts, 0, '确认填表不应创建运行')

  await page.getByRole('button', { name: '覆盖这些计划项', exact: true }).click()
  await page
    .getByText(/已填入观测表，请核对后点击“开始导入”提交/)
    .waitFor()
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 业务创建数量').inputValue(),
    '1',
  )
  assert.equal(
    await page.getByLabel('样例 ex-01-created-once 第 1 次 助手答复').inputValue(),
    'recorded:true',
  )
  assert.equal(
    await page.getByLabel('样例 ex-02-created-zero 第 1 次 业务创建数量').inputValue(),
    '0',
  )
  assert.equal(importPosts, 0)

  await page.getByLabel('来源标识', { exact: true }).fill('observation-import-ui')
  await page.getByRole('button', { name: '开始导入', exact: true }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.equal(importPosts, 1)
  const runId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  const trials = await api.listTrials(runId)
  assert.deepEqual(
    Object.fromEntries(trials.items.map((trial) => [trial.row_id, trial.verdict])),
    {
      'ex-01-created-once': 'PASS',
      'ex-02-created-zero': 'FAIL',
      'ex-03-created-twice': 'UNKNOWN',
      'ex-04-missing-window': 'UNKNOWN',
    },
  )
  const exOneTrial = trials.items.find(
    (trial) => trial.row_id === 'ex-01-created-once',
  )
  const exOneDetail = await api.getTrial(exOneTrial.id)
  const exOneBusiness = exOneDetail.evidence.find((entry) => entry.source === 'business')
  assert.deepEqual(exOneBusiness.facts, { issued_count: 1 })
  assert.equal((await api.getGateDecision(runId)).decision, 'BLOCKED')
})
