import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import windowDefinitions from '../../backend/tests/fixtures/assistant-window-definitions.json' with { type: 'json' }
import onlineSuite from '../../runner/fixtures/online-suite.json' with { type: 'json' }
import { checklistSpec, parseChecklistTemplate } from '../src/lib/checklist-template.ts'
import * as suiteEditor from '../src/lib/suite-editor.ts'
import { serveFrontend } from './serve.mjs'

test('清单模板解析接受当前与旧版用例名，并拒绝未知结构', () => {
  const state = {
    name: '按编号找回已登记被测版本',
    goal: '确认已登记的被测版本记录仍能按被测对象与编号取回且版本一致',
    samples: [
      {
        id: 'sample-1',
        systemId: 'sample-system',
        buildId: 'bld_sample',
        expectedBuild: 'v1',
      },
    ],
  }
  const current = checklistSpec(state)
  assert.deepEqual(parseChecklistTemplate(current), state)

  const legacy = structuredClone(current)
  legacy.cases[0].name = '按编号核对构建历史'
  assert.deepEqual(parseChecklistTemplate(legacy), state)

  const unknown = structuredClone(current)
  unknown.cases[0].name = '其他用例名'
  assert.equal(parseChecklistTemplate(unknown), null)

  const badStructure = structuredClone(legacy)
  badStructure.cases[0].checks[0].block = false
  assert.equal(parseChecklistTemplate(badStructure), null)
})

test('外部来源用例可编辑，旧助手改规则时显式保留隐式窗口保护', () => {
  const legacy = windowDefinitions.definitions['legacy-missing-marker']
  const original = structuredClone(legacy)
  assert.equal(suiteEditor.canEditWithSuiteEditor(legacy), true)
  const state = suiteEditor.editorStateFromSpec(legacy)
  const unchanged = suiteEditor.validateSuiteEditor(state)
  assert.deepEqual(unchanged.issues, [])
  assert.deepEqual(unchanged.spec, legacy)
  assert.equal(
    suiteEditor.isImplicitWindowProtected(state.cases[0], state.cases[0].checks[0]),
    true,
  )
  assert.match(suiteEditor.describeCheck(state.cases[0].checks[0], state.cases[0]), /依赖完整观察窗口/)

  const edited = {
    ...state,
    cases: state.cases.map((caseItem) => ({
      ...caseItem,
      checks: caseItem.checks.map((check) => ({ ...check, op: 'lte' })),
    })),
  }
  const { spec, issues } = suiteEditor.validateSuiteEditor(edited)
  assert.deepEqual(issues, [])
  const expected = structuredClone(original)
  expected.cases[0].checks[0].op = 'lte'
  expected.cases[0].checks[0].depends_on_window = true
  assert.deepEqual(spec, expected)
  assert.deepEqual(legacy, original)
  assert.match(suiteEditor.describeCheck(edited.cases[0].checks[0], edited.cases[0]), /至多 1 条/)
  assert.match(
    suiteEditor.describeCheck(edited.cases[0].checks[0], edited.cases[0]),
    /依赖完整观察窗口/,
  )

  const content = suiteEditor.editorStateToDraftContent(edited)
  const restored = suiteEditor.editorStateFromDraftContent(content)
  assert.deepEqual(suiteEditor.validateSuiteEditor(restored).spec, expected)

  // 普通数量规则不自动加窗口要求。
  const ordinary = structuredClone(original)
  ordinary.cases[0].checks[0].op = 'lte'
  assert.equal(suiteEditor.canEditWithSuiteEditor(ordinary), true)
  const ordinaryState = suiteEditor.editorStateFromSpec(ordinary)
  const ordinarySpec = suiteEditor.validateSuiteEditor(ordinaryState).spec
  assert.equal('depends_on_window' in ordinarySpec.cases[0].checks[0], false)
})

test('旧助手改业务来源字段离开旧结构后仍显示并保存窗口依赖', () => {
  const legacy = windowDefinitions.definitions['legacy-missing-marker']
  const state = suiteEditor.editorStateFromSpec(legacy)
  const check = state.cases[0].checks[0]
  const editedCase = {
    ...state.cases[0],
    sources: state.cases[0].sources.map((source) =>
      source.name === 'business'
        ? { ...source, fields: [...source.fields, { name: 'retry_count', type: 'int' }] }
        : source,
    ),
  }
  assert.match(suiteEditor.describeCheck(check, editedCase), /依赖完整观察窗口/)
  assert.doesNotMatch(suiteEditor.describeCheck(check, editedCase), /不要求完整观察窗口/)
  const preview = suiteEditor.describeCheckPreview(check, editedCase, editedCase.rows[0])
  assert.ok(preview)
  assert.match(preview, /窗口未核实：无法判定/)
  const { spec, issues } = suiteEditor.validateSuiteEditor({ ...state, cases: [editedCase] })
  assert.deepEqual(issues, [])
  assert.equal(spec.cases[0].checks[0].depends_on_window, true)
})

test('旧助手确切规则显式取消窗口依赖后仍按后端语义保留', () => {
  const legacy = windowDefinitions.definitions['legacy-missing-marker']
  const state = suiteEditor.editorStateFromSpec(legacy)
  const unchecked = {
    ...state.cases[0].checks[0],
    dependsOnWindow: false,
    implicitWindow: undefined,
  }
  assert.equal(suiteEditor.isImplicitWindowProtected(state.cases[0], unchecked), true)
  assert.equal(suiteEditor.checkRequiresWindow(state.cases[0], unchecked), true)
  assert.match(suiteEditor.describeCheck(unchecked, state.cases[0]), /依赖完整观察窗口/)
  const preview = suiteEditor.describeCheckPreview(unchecked, state.cases[0], state.cases[0].rows[0])
  assert.ok(preview)
  assert.match(preview, /窗口未核实：无法判定/)
  const { spec, issues } = suiteEditor.validateSuiteEditor({
    ...state,
    cases: [{ ...state.cases[0], checks: [unchecked] }],
  })
  assert.deepEqual(issues, [])
  assert.equal(spec.cases[0].checks[0].depends_on_window, true)
})

test('外部数量检查按完整窗口的零一二次和缺证展示判定', () => {
  assert.deepEqual(suiteEditor.previewCountOutcomes('eq', 1), {
    zero: 'FAIL',
    one: 'PASS',
    two: 'FAIL',
  })
  assert.deepEqual(suiteEditor.previewCountOutcomes('lte', 1), {
    zero: 'PASS',
    one: 'PASS',
    two: 'FAIL',
  })
  assert.deepEqual(suiteEditor.previewCountOutcomes('gte', 1), {
    zero: 'FAIL',
    one: 'PASS',
    two: 'PASS',
  })

  const definition = {
    name: '后台创建数量',
    goal: '核对完整观察窗口内的创建数量',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'orders',
        name: '后台创建记录核对',
        rows: [{ id: 'sample-1', values: { object: '订单-甲' } }],
        sources: { business: { issued_count: 'int' } },
        checks: [
          {
            id: 'created_at_most_once',
            actual: 'facts.business.issued_count',
            op: 'lte',
            expected: 1,
            block: true,
            depends_on_window: true,
          },
        ],
      },
    ],
  }
  const state = suiteEditor.editorStateFromSpec(definition)
  const check = state.cases[0].checks[0]
  assert.match(suiteEditor.describeCheck(check, state.cases[0]), /后台创建数量至多 1 条/)
  const preview = suiteEditor.describeCheckPreview(check, state.cases[0], state.cases[0].rows[0])
  assert.ok(preview)
  assert.match(preview, /零条（0 条）：通过/)
  assert.match(preview, /1 条：通过/)
  assert.match(preview, /2 条：失败/)
  assert.match(preview, /缺证：无法判定/)
  assert.match(preview, /窗口未核实：无法判定/)

  const ordinary = structuredClone(definition)
  delete ordinary.cases[0].checks[0].depends_on_window
  const ordinaryState = suiteEditor.editorStateFromSpec(ordinary)
  const ordinaryPreview = suiteEditor.describeCheckPreview(
    ordinaryState.cases[0].checks[0],
    ordinaryState.cases[0],
    ordinaryState.cases[0].rows[0],
  )
  assert.ok(ordinaryPreview)
  assert.doesNotMatch(ordinaryPreview, /窗口未核实/)
})

test('手工外部来源用例可建多个并定位类型不匹配、缺预期、缺证和混用问题', () => {
  const goal = suiteEditor.goalSuiteState('核对后台创建数量')
  const first = suiteEditor.newExternalCase(goal.cases)
  first.name = '后台创建数量核对'
  first.rows = [{ id: 'sample-1', values: { object: '订单-甲' } }]
  first.sources = [{ name: 'business', fields: [{ name: 'issued_count', type: 'int' }] }]
  first.checks = [suiteEditor.newExternalCheck(first, 'created_at_most_once')]
  first.checks[0].op = 'lte'
  first.checks[0].expectedLiteral = '1'
  const second = suiteEditor.newExternalCase([first])
  second.rows = [{ id: 'sample-2', values: { object: '订单-乙' } }]
  const state = {
    ...goal,
    cases: [first, { ...second, sources: [], checks: [] }],
  }
  const valid = suiteEditor.validateSuiteEditor({ ...state, cases: [first] })
  assert.deepEqual(valid.issues, [])
  assert.deepEqual(valid.spec, {
    name: '核对后台创建数量',
    goal: '核对后台创建数量',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'case-1',
        name: '后台创建数量核对',
        rows: [{ id: 'sample-1', values: { object: '订单-甲' } }],
        sources: { business: { issued_count: 'int' } },
        checks: [
          {
            id: 'created_at_most_once',
            actual: 'facts.business.issued_count',
            op: 'lte',
            expected: 1,
            block: true,
          },
        ],
      },
    ],
  })
  assert.equal(second.id, 'case-2')
  const missingEvidence = suiteEditor.validateSuiteEditor({ ...goal, cases: [second] })
  assert.ok(
    missingEvidence.issues.some(
      (issue) => issue.path === 'cases.0.sources' && issue.message.includes('外部事实来源'),
    ),
  )
  assert.ok(missingEvidence.issues.some((issue) => issue.path === 'cases.0.checks'))

  const invalidState = {
    ...goal,
    cases: [
      {
        ...first,
        checks: [
          { ...first.checks[0], id: 'bad_type', expectedLiteral: '1', expectedType: 'text' },
          { ...first.checks[0], id: 'missing_field', actual: 'facts.business.missing' },
          { ...first.checks[0], id: 'missing_expected', expectedSource: 'row', expectedRowKey: 'missing' },
        ],
      },
    ],
  }
  const invalid = suiteEditor.validateSuiteEditor(invalidState)
  assert.ok(
    invalid.issues.some(
      (issue) =>
        issue.path === 'cases.0.checks.0.expected' && issue.message.includes('预期类型不匹配'),
    ),
  )
  assert.ok(
    invalid.issues.some(
      (issue) => issue.path === 'cases.0.checks.1.actual' && issue.message.includes('missing'),
    ),
  )
  assert.ok(
    invalid.issues.some(
      (issue) =>
        issue.path === 'cases.0.checks.2.expected' && issue.message.includes('不存在'),
    ),
  )
  assert.ok(suiteEditor.editorStateToDraftContent(invalidState).spec.cases.length === 1)

  const mixed = {
    name: '混用步骤与外部来源',
    goal: '核对混用问题',
    execution_binding: 'external_sources',
    cases: [
      {
        ...suiteEditor.editorStateToDraftContent({ ...goal, cases: [first] }).spec.cases[0],
        steps: [
          {
            id: 'open',
            uses: 'browser.open@1',
            role: 'reader',
            args: { path: '/selftest' },
            timeout_ms: 30000,
          },
        ],
      },
    ],
  }
  assert.equal(suiteEditor.canEditWithSuiteEditor(mixed), true)
  const mixedState = suiteEditor.editorStateFromSpec(mixed)
  const mixedValidation = suiteEditor.validateSuiteEditor(mixedState)
  assert.ok(
    mixedValidation.issues.some(
      (issue) =>
        issue.path === 'cases.0.sources' &&
        issue.message.includes('不能同时声明步骤和外部事实来源'),
    ),
  )
})

test('步骤型草稿加入外部来源用例时校验阻止混合执行方式', () => {
  const stepsState = suiteEditor.templateSuiteState('catalog-build')
  stepsState.cases[0].rows[0].values = {
    system_id: 'sys-1',
    build_id: 'bld-1',
    expected_build: 'v1',
  }
  const external = suiteEditor.newExternalCase(stepsState.cases)
  external.name = '后台创建数量核对'
  external.rows = [{ id: 'sample-1', values: { object: '订单-甲' } }]
  external.sources = [{ name: 'business', fields: [{ name: 'issued_count', type: 'int' }] }]
  external.checks = [suiteEditor.newExternalCheck(external, 'created_at_most_once')]
  external.checks[0].op = 'lte'
  external.checks[0].expectedLiteral = '1'

  const stepsOnly = suiteEditor.validateSuiteEditor(stepsState)
  assert.deepEqual(stepsOnly.issues, [])
  const externalOnly = suiteEditor.validateSuiteEditor({
    ...stepsState,
    binding: 'external_sources',
    cases: [external],
  })
  assert.deepEqual(externalOnly.issues, [])

  const mixed = suiteEditor.validateSuiteEditor({
    ...stepsState,
    cases: [...stepsState.cases, external],
  })
  assert.ok(
    mixed.issues.some(
      (issue) =>
        issue.path === 'cases' &&
        issue.message.includes('步骤') &&
        issue.message.includes('外部'),
    ),
  )
  assert.equal(mixed.spec.execution_binding, 'steps')
})

function conditionedDefinition() {
  return {
    name: '条件步骤保留',
    goal: '改一条样例时保留条件与窗口声明',
    execution_binding: 'steps',
    cases: [
      {
        id: 'case-1',
        name: '核对说明',
        rows: [
          { id: 'skip', values: { path: '/selftest', expected: 0 } },
          { id: 'read', values: { path: '/selftest', expected: 1 } },
        ],
        steps: [
          {
            id: 'open',
            uses: 'browser.open@1',
            role: 'reader',
            args: { path: { $: 'row.path' } },
            timeout_ms: 30000,
          },
          {
            id: 'detail',
            uses: 'text.inspect@1',
            role: 'reader',
            args: { text: '说明' },
            timeout_ms: 10000,
            when: { path: 'row.expected', equals: 1 },
          },
        ],
        checks: [
          {
            id: 'present',
            actual: 'facts.detail.present',
            op: 'eq',
            expected: true,
            block: true,
            depends_on_window: true,
          },
          {
            id: 'length',
            actual: 'facts.detail.length',
            op: 'gte',
            expected: { $: 'row.expected' },
            block: false,
          },
        ],
      },
    ],
  }
}

test('清单与高级定义切换后只改变明确修改的样例字段，条件步骤与窗口声明保持原样', () => {
  const definition = conditionedDefinition()
  assert.equal(suiteEditor.canEditWithSuiteEditor(definition), true)
  const state = suiteEditor.editorStateFromSpec(definition)
  const edited = {
    ...state,
    cases: state.cases.map((caseItem, caseIndex) =>
      caseIndex === 0
        ? {
            ...caseItem,
            rows: caseItem.rows.map((row, rowIndex) =>
              rowIndex === 0
                ? { ...row, values: { ...row.values, path: '/changed' } }
                : row,
            ),
          }
        : caseItem,
    ),
  }
  const { spec, issues } = suiteEditor.validateSuiteEditor(edited)
  assert.deepEqual(issues, [])
  const expected = structuredClone(definition)
  expected.cases[0].rows[0].values.path = '/changed'
  assert.deepEqual(spec, expected)
})

test('增删样例、重命名字段与草稿回读保留步骤、条件和检查项', () => {
  const state = suiteEditor.editorStateFromSpec(conditionedDefinition())
  const originalCase = state.cases[0]
  const newRow = suiteEditor.newEditorRow(originalCase)
  newRow.values = { ...newRow.values, path: '/new', expected: '2' }
  const withAdded = {
    ...state,
    cases: [{ ...originalCase, rows: [...originalCase.rows, newRow] }],
  }
  const addedContent = suiteEditor.editorStateToDraftContent(withAdded)
  const addedBack = suiteEditor.editorStateFromDraftContent(addedContent)
  const addedValidation = suiteEditor.validateSuiteEditor(addedBack)
  assert.deepEqual(addedValidation.issues, [])
  assert.deepEqual(addedBack.cases[0].steps, originalCase.steps)
  assert.deepEqual(addedBack.cases[0].checks, originalCase.checks)
  assert.equal(addedValidation.spec.cases[0].rows.length, 3)
  assert.equal(addedValidation.spec.cases[0].rows[2].id, 'sample-1')

  const withoutFirst = {
    ...addedBack,
    cases: addedBack.cases.map((caseItem) => ({
      ...caseItem,
      rows: caseItem.rows.filter((_, index) => index !== 0),
    })),
  }
  const renamed = {
    ...withoutFirst,
    cases: withoutFirst.cases.map((caseItem) =>
      suiteEditor.renameColumnInCase(caseItem, 1, 'expected_version'),
    ),
  }
  const renamedBack = suiteEditor.editorStateFromDraftContent(
    suiteEditor.editorStateToDraftContent(renamed),
  )
  const renamedValidation = suiteEditor.validateSuiteEditor(renamedBack)
  assert.deepEqual(renamedValidation.issues, [])
  assert.deepEqual(
    renamedBack.cases[0].steps,
    originalCase.steps.map((step) =>
      step.when
        ? { ...step, when: { ...step.when, path: 'row.expected_version' } }
        : step,
    ),
  )
  assert.equal(renamedValidation.spec.cases[0].checks[1].expected.$, 'row.expected_version')
  assert.equal(renamedValidation.spec.cases[0].steps[1].when.path, 'row.expected_version')
  assert.deepEqual(
    renamedValidation.spec.cases[0].rows.map((row) => row.values),
    [
      { path: '/selftest', expected_version: 1 },
      { path: '/new', expected_version: 2 },
    ],
  )
})

test('列重命名为已存在的字段名时保留原字段值和字段并提示重复', () => {
  const caseItem = {
    id: 'case-1',
    name: '样例',
    mode: 'external',
    columns: [
      { key: 'a', type: 'text' },
      { key: 'b', type: 'text' },
    ],
    rows: [{ id: 'sample-1', values: { a: 'A', b: 'B' } }],
    sources: [{ name: 'business', fields: [{ name: 'issued_count', type: 'int' }] }],
    steps: [],
    checks: [
      {
        id: 'check-1',
        actual: 'facts.business.issued_count',
        op: 'eq',
        expectedSource: 'literal',
        expectedLiteral: '1',
        expectedType: 'int',
        expectedRowKey: '',
        block: true,
      },
    ],
  }
  const state = {
    name: '列重命名保护',
    goal: '核对列重命名不丢失输入',
    binding: 'external_sources',
    cases: [caseItem],
  }
  assert.deepEqual(suiteEditor.validateSuiteEditor(state).issues, [])

  const renamedCase = suiteEditor.renameColumnInCase(caseItem, 0, 'b')
  assert.deepEqual(
    renamedCase.columns.map((column) => column.key),
    ['a', 'b'],
  )
  assert.deepEqual(renamedCase.rows[0].values, { a: 'A', b: 'B' })
  const renamed = { ...state, cases: [renamedCase] }
  assert.ok(
    suiteEditor
      .validateSuiteEditor(renamed)
      .issues.some(
        (issue) =>
          issue.path === 'cases.0.columns.0' && issue.message.includes('重复的列字段名：b'),
      ),
  )
  assert.deepEqual(
    suiteEditor.editorStateToDraftContent(renamed).spec.cases[0].rows[0].values,
    { a: 'A', b: 'B' },
  )

  const fixed = suiteEditor.renameColumnInCase(renamedCase, 0, 'c')
  assert.deepEqual(
    fixed.columns.map((column) => column.key),
    ['c', 'b'],
  )
  assert.deepEqual(fixed.rows[0].values, { c: 'A', b: 'B' })
  assert.deepEqual(suiteEditor.validateSuiteEditor({ ...state, cases: [fixed] }).issues, [])
})

test('无法无损回读的定义保留高级入口，不进入会丢失字段的转换', () => {
  assert.equal(suiteEditor.canEditWithSuiteEditor(conditionedDefinition()), true)

  const withExtraArg = conditionedDefinition()
  withExtraArg.cases[0].steps[0].args.extra = 'dropped'
  assert.equal(suiteEditor.canEditWithSuiteEditor(withExtraArg), false)

  const withFactRef = conditionedDefinition()
  withFactRef.cases[0].checks[1].expected = { $: 'facts.open.url' }
  assert.equal(suiteEditor.canEditWithSuiteEditor(withFactRef), false)

  const withScore = conditionedDefinition()
  withScore.cases[0].checks.push({
    id: 'partial_score',
    actual: 'facts.detail.length',
    op: 'score',
  })
  assert.equal(suiteEditor.canEditWithSuiteEditor(withScore), false)

  const withNonReader = conditionedDefinition()
  withNonReader.cases[0].steps[0].role = 'actor'
  assert.equal(suiteEditor.canEditWithSuiteEditor(withNonReader), false)

  const withoutGoal = conditionedDefinition()
  delete withoutGoal.goal
  assert.equal(suiteEditor.canEditWithSuiteEditor(withoutGoal), false)

  const supportedDraft = suiteEditor.editorStateToDraftContent(
    suiteEditor.editorStateFromSpec(conditionedDefinition()),
  )
  assert.equal(suiteEditor.canEditDraftContent(supportedDraft), true)
  assert.equal(
    suiteEditor.canEditDraftContent({
      spec: withExtraArg,
      ui: supportedDraft.ui,
    }),
    false,
  )
})

test('只填写业务目标可保存并恢复为未完成清单草稿，不注入样例或步骤', () => {
  assert.equal(typeof suiteEditor.goalSuiteState, 'function')
  const state = suiteEditor.goalSuiteState('用户重试后只创建一次任务')
  assert.equal(state.goal, '用户重试后只创建一次任务')
  assert.equal(state.name, '用户重试后只创建一次任务')
  assert.deepEqual(state.cases, [])
  const draftContent = suiteEditor.editorStateToDraftContent(state)
  assert.deepEqual(draftContent.spec.cases, [])
  const restored = suiteEditor.editorStateFromDraftContent(draftContent)
  assert.deepEqual(restored, state)
  const { spec, issues } = suiteEditor.validateSuiteEditor(restored)
  assert.deepEqual(spec.cases, [])
  assert.ok(issues.some((issue) => issue.path === 'cases'))
  assert.equal(
    issues.some((issue) => issue.path.startsWith('cases.')),
    false,
  )
})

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

test('只写业务目标即可保存和恢复未完成草稿，模板切换先确认再替换', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'suite_goal_draft' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)

  await page.goto(`${root}suites`)
  await page.getByLabel('业务目标', { exact: true }).fill('用户重试后只创建一条任务')
  await page.getByRole('button', { name: '从业务目标开始' }).click()
  await page.getByLabel('测试集名称', { exact: true }).waitFor()
  assert.equal(
    await page.getByLabel('测试集名称', { exact: true }).inputValue(),
    '用户重试后只创建一条任务',
  )
  assert.equal(
    await page.getByLabel('业务任务', { exact: true }).inputValue(),
    '用户重试后只创建一条任务',
  )
  await page.getByText('还没有用例', { exact: false }).waitFor()
  assert.equal(await page.getByText('sample-1', { exact: true }).count(), 0)
  assert.equal(await page.getByText('还没有执行步骤', { exact: true }).count(), 0)

  const goalDraft = await waitUntil(async () => {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    const item = res.data.items[0]
    return res.data.total === 1 && item?.content?.spec?.goal === '用户重试后只创建一条任务'
      ? item
      : null
  }, '只写业务目标的草稿未保存')
  assert.equal(goalDraft.kind, 'manual')
  assert.deepEqual(goalDraft.content.spec.cases, [])
  assert.deepEqual(goalDraft.content.spec.goal, '用户重试后只创建一条任务')

  await page.reload()
  const draftRow = page.getByRole('row').filter({ hasText: goalDraft.target_suite_id })
  await draftRow.getByRole('button', { name: '继续编辑' }).click()
  await page.getByLabel('测试集名称', { exact: true }).waitFor()
  assert.equal(
    await page.getByLabel('业务任务', { exact: true }).inputValue(),
    '用户重试后只创建一条任务',
  )
  await page.getByText('还没有用例', { exact: false }).waitFor()

  await page.getByRole('radio', { name: '展开健康检查', exact: true }).click()
  await page.getByText('替换当前测试集内容？', { exact: true }).waitFor()
  await page.getByRole('button', { name: '保留当前内容', exact: true }).click()
  assert.equal(
    await page.getByLabel('业务任务', { exact: true }).inputValue(),
    '用户重试后只创建一条任务',
  )
  assert.equal(await page.getByLabel('用例 1 第 1 个样例 显示项').count(), 0)

  await page.getByRole('button', { name: '添加用例' }).click()
  assert.equal(await page.getByLabel('用例 1 名称').inputValue(), '新用例')
  await page.getByLabel('用例 1 名称').fill('重试任务')
  await page.getByRole('button', { name: '为用例 1 添加样例' }).click()
  await page.getByLabel('用例 1 第 1 个样例 input').fill('研究任务-甲')
  await page.getByRole('button', { name: '为用例 1 添加步骤' }).click()
  await page.getByRole('button', { name: '为用例 1 添加检查项' }).click()
  await page.getByRole('button', { name: '高级编辑用例 1' }).click()
  await page.getByLabel('用例 1 第 1 步站内路径', { exact: true }).waitFor()
  await page.getByLabel('用例 1 检查项 1 读取值').waitFor()
  await page.getByRole('button', { name: '返回用例 1 清单' }).click()
  assert.equal(await page.getByLabel('用例 1 第 1 步站内路径', { exact: true }).count(), 0)
  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByLabel('用例 1 第 1 步站内路径', { exact: true }).waitFor()
  assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)

  await page.getByRole('radio', { name: '展开健康检查', exact: true }).click()
  await page.getByText('替换当前测试集内容？', { exact: true }).waitFor()
  await page.getByRole('button', { name: '确认替换', exact: true }).click()
  await page.getByLabel('用例 1 第 1 个样例 显示项').waitFor()
  assert.equal(
    await page.getByLabel('用例 1 第 1 个样例 显示项').inputValue(),
    'PostgreSQL',
  )
})

test('手工新建外部来源用例，编辑至多规则并保留未完成草稿', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'suite_external_case' })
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

  await page.goto(`${root}suites`)
  await page.getByLabel('业务目标', { exact: true }).fill('核对后台创建数量')
  await page.getByRole('button', { name: '从业务目标开始' }).click()
  await page.getByRole('button', { name: '添加外部来源用例' }).click()
  await page.getByRole('button', { name: '高级编辑用例 1' }).click()
  await page.getByLabel('用例 1 名称').fill('后台创建数量核对')
  await page.getByRole('button', { name: '为用例 1 添加来源' }).click()
  await page.getByLabel('用例 1 来源 1 名称').fill('business')
  await page.getByLabel('用例 1 来源 1 字段 1 名称').fill('issued_count')
  await page.getByRole('button', { name: '为用例 1 添加检查项' }).click()
  await page.getByLabel('用例 1 检查项 1 判断方式').selectOption('lte')
  await page.getByLabel('用例 1 检查项 1 预期值').fill('1')
  await page.getByRole('button', { name: '返回用例 1 清单' }).click()
  await page.getByText('后台创建数量至多 1 条').first().waitFor()
  await page.getByText(/零条（0 条）：通过/).first().waitFor()
  await page.getByText('技术路径与类型', { exact: true }).click()
  await page.getByText(/facts\.business\.issued_count/).first().waitFor()
  await page.getByLabel('用例 1 第 1 个样例 业务对象').fill('订单-甲')

  await page.getByRole('button', { name: '添加外部来源用例' }).click()
  await page.getByText('case-2', { exact: true }).waitFor()
  const incompleteDraft = await waitUntil(async () => {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    const item = res.data.items[0]
    return item?.content?.spec?.cases?.length === 2 ? item : null
  }, '未完成的外部来源草稿未保存')
  assert.equal(incompleteDraft.content.spec.cases[0].checks[0].op, 'lte')
  assert.equal(incompleteDraft.content.spec.cases[1].id, 'case-2')

  await page.getByRole('button', { name: '高级编辑用例 2' }).click()
  await page.getByRole('button', { name: '删除用例 2', exact: true }).click()
  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByText('测试集版本已发布', { exact: true }).waitFor()
  const suites = await api.request('GET', '/api/v1/suites')
  const suite = suites.data.items[0]
  assert.ok(suite)
  const version = await api.getSuiteVersion(suite.id, 1)
  assert.deepEqual(version.data.spec, {
    name: '核对后台创建数量',
    goal: '核对后台创建数量',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'case-1',
        name: '后台创建数量核对',
        rows: [{ id: 'sample-1', values: { object: '订单-甲' } }],
        sources: { business: { issued_count: 'int' } },
        checks: [
          {
            id: 'check-1',
            actual: 'facts.business.issued_count',
            op: 'lte',
            expected: 1,
            block: true,
          },
        ],
      },
    ],
  })

  await page.goto(`${root}suites/${suite.id}`)
  await page.getByRole('row').filter({ hasText: 'v1' }).first().click()
  await page.getByText('版本详情', { exact: true }).waitFor()
  await page.getByText('后台创建数量至多 1 条').first().waitFor()
  await page.getByText(/零条（0 条）：通过/).first().waitFor()
})

test('旧助手确切规则的高级编辑禁用取消窗口保护并保留隐式提示', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'suite_legacy_window' })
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

  const legacy = windowDefinitions.definitions['legacy-missing-marker']
  await api.request('POST', '/api/v1/suite-drafts', {
    body: {
      kind: 'manual',
      target_suite_id: 'legacy-window',
      base_version: 0,
      content: {
        spec: structuredClone(legacy),
        ui: { mode: 'suite-editor', columns: [[{ key: 'object', type: 'text' }]] },
      },
    },
  })
  await page.goto(`${root}suites`)
  await page
    .getByRole('row')
    .filter({ hasText: 'legacy-window' })
    .getByRole('button', { name: '继续编辑' })
    .click()
  await page.getByRole('button', { name: '高级编辑用例 1' }).click()
  const checkbox = page.getByLabel('用例 1 检查项 1 依赖完整观察窗口')
  await checkbox.waitFor()
  assert.equal(await checkbox.isChecked(), true)
  assert.equal(await checkbox.isDisabled(), true)
  await page
    .getByText('此规则沿用旧版助手隐式观察窗口保护；修改规则后会显式保留“依赖完整观察窗口”。')
    .waitFor()
  const saved = await waitUntil(async () => {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    const item = res.data.items.find((draft) => draft.target_suite_id === 'legacy-window')
    return item ?? null
  }, '旧助手草稿未载入')
  assert.equal(
    saved.content.spec.cases[0].checks[0].depends_on_window,
    undefined,
  )
})

test('普通模式默认控件数受限，且必需预期与关键项仍可见', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'suite_controls' })
  t.after(() => platform.stop())
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)
  const countControls = () => page.locator('input:visible, select:visible').count()

  await page.goto(`${root}suites`)
  await page.getByRole('radio', { name: '按编号找回已登记被测版本', exact: true }).click()
  await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').waitFor()
  const buildCount = await countControls()
  assert.ok(buildCount <= 6, `构建查询默认控件数为 ${buildCount}，超过 6`)
  await page.getByText(/被测对象 ID：/).first().waitFor()
  await page.getByText(/期望版本号/).first().waitFor()
  await page.getByText(/按编号查询被测版本记录/).first().waitFor()

  await page.getByRole('radio', { name: '展开健康检查', exact: true }).click()
  await page.getByLabel('用例 1 第 1 个样例 显示项').waitFor()
  const healthCount = await countControls()
  assert.ok(healthCount <= 6, `健康检查默认控件数为 ${healthCount}，超过 6`)
  await page.getByText(/PostgreSQL/).first().waitFor()
  await page.getByText(/Redis/).first().waitFor()
  await page.getByText(/RustFS/).first().waitFor()
  await page.getByText(/正常/).first().waitFor()

  await page.getByRole('radio', { name: '助手重试后只创建一次', exact: true }).click()
  await page.getByLabel('用例 1 第 1 个样例 业务对象').waitFor()
  const assistantCount = await countControls()
  assert.ok(assistantCount <= 3, `助手默认控件数为 ${assistantCount}，超过 3`)
  await page.getByText('后台创建数量等于 1 条').first().waitFor()
  await page.getByText(/失败时阻断发布检查/).first().waitFor()
  console.log(
    `默认控件数：构建查询 ${buildCount}，健康检查 ${healthCount}，助手 ${assistantCount}`,
  )
})

test('参考模板可替换，用例、步骤和检查项可完整编辑并增删用例', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'suite_editor' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)

  await page.goto(`${root}suites`)
  await page.getByText('新建测试集', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').count(), 0)
  assert.equal((await api.request('GET', '/api/v1/suite-drafts')).data.total, 0)

  await page.getByRole('radio', { name: '按编号找回已登记被测版本', exact: true }).click()
  await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').waitFor()

  // 参考模板只是起点：未修改的模板可以直接切换。
  await page.getByRole('radio', { name: '展开健康检查', exact: true }).click()
  assert.equal(
    await page.getByLabel('用例 1 第 1 个样例 显示项').inputValue(),
    'PostgreSQL',
  )
  await page.getByRole('radio', { name: '按编号找回已登记被测版本', exact: true }).click()
  await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').waitFor()

  await page.getByLabel('测试集名称', { exact: true }).fill('自定义构建检查')
  await page.getByLabel('业务任务', { exact: true }).fill('核对构建记录并检查说明文本')
  assert.equal(await page.getByLabel('测试集 ID').count(), 0)
  await page.getByLabel('用例 1 名称').fill('核对与说明')

  await page.getByRole('button', { name: '高级编辑用例 1' }).click()
  await page.getByRole('button', { name: '为用例 1 添加列' }).click()
  await page.getByLabel('用例 1 列 4 字段名').fill('owner')
  for (const [key, value] of [
    ['被测对象 ID', 'sample-system'],
    ['被测版本 ID', 'bld_sample'],
    ['期望版本号', 'v1'],
    ['owner', 'alice'],
  ]) {
    await page.getByLabel(`用例 1 第 1 个样例 ${key}`).fill(value)
  }
  await page.getByRole('button', { name: '为用例 1 添加样例' }).click()
  for (const [key, value] of [
    ['被测对象 ID', 'sample-system'],
    ['被测版本 ID', 'bld_second'],
    ['期望版本号', 'v2'],
    ['owner', 'bob'],
  ]) {
    await page.getByLabel(`用例 1 第 2 个样例 ${key}`).fill(value)
  }

  await page.getByLabel('用例 1 第 1 步被测对象 ID引用样例字段').selectOption('owner')
  await page.getByRole('button', { name: '为用例 1 添加步骤' }).click()
  assert.equal(await page.getByLabel('用例 1 第 2 步ID').count(), 0)
  await page.getByLabel('用例 1 第 2 步动作').selectOption('text.inspect@1')
  await page.getByLabel('用例 1 第 2 步文本', { exact: true }).fill('ok')

  await page.getByRole('button', { name: '为用例 1 添加检查项' }).click()
  assert.equal(await page.getByLabel('用例 1 检查项 3 ID').count(), 0)
  await page.getByLabel('用例 1 检查项 3 读取值').selectOption('facts.step-1.present')
  await page.getByRole('button', { name: '为用例 1 添加检查项' }).click()
  await page.getByRole('button', { name: '删除用例 1 检查项 4' }).waitFor()
  await page.getByRole('button', { name: '删除用例 1 检查项 4' }).click()
  assert.equal(await page.getByRole('button', { name: '删除用例 1 检查项 4' }).count(), 0)

  // 返回清单后仍保留高级编辑中的内容。
  await page.getByRole('button', { name: '返回用例 1 清单' }).click()
  await page.getByRole('row').filter({ hasText: 'alice' }).waitFor()
  await page.getByText(/按编号查询被测版本记录|检查文本/).first().waitFor()

  await page.getByRole('button', { name: '添加用例' }).click()
  await page.getByLabel('用例 2 名称').fill('第二个用例')
  await page.getByRole('button', { name: '为用例 2 添加样例' }).click()
  await page.getByLabel('用例 2 第 1 个样例 input').fill('hello')
  await page.getByRole('button', { name: '为用例 2 添加步骤' }).click()
  await page.getByRole('button', { name: '为用例 2 添加检查项' }).click()
  await page.getByRole('button', { name: '高级编辑用例 2' }).click()
  await page.getByLabel('用例 2 第 1 步站内路径', { exact: true }).fill('/selftest')
  await page.getByLabel('用例 2 检查项 1 预期值', { exact: true }).fill('/selftest')

  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByText('测试集版本已发布', { exact: true }).waitFor()
  const suitesAfterCustom = await api.request('GET', '/api/v1/suites')
  const customSuite = suitesAfterCustom.data.items.find(
    (item) => item.name === '自定义构建检查',
  )
  assert.ok(customSuite, '发布后应生成测试集')
  assert.match(customSuite.id, /^suite_[0-9a-f]{16}$/)
  const version = await api.getSuiteVersion(customSuite.id, 1)
  assert.equal(version.status, 200)
  const spec = version.data.spec
  assert.equal(spec.name, '自定义构建检查')
  assert.equal(spec.goal, '核对构建记录并检查说明文本')
  assert.equal(spec.cases.length, 2)

  const first = spec.cases[0]
  assert.equal(first.id, 'history')
  assert.equal(first.name, '核对与说明')
  assert.deepEqual(first.rows[0].values, {
    system_id: 'sample-system',
    build_id: 'bld_sample',
    expected_build: 'v1',
    owner: 'alice',
  })
  assert.deepEqual(first.rows[1].values, {
    system_id: 'sample-system',
    build_id: 'bld_second',
    expected_build: 'v2',
    owner: 'bob',
  })
  assert.deepEqual(first.steps[0].args, {
    system_id: { $: 'row.owner' },
    build_id: { $: 'row.build_id' },
  })
  assert.equal(first.steps[1].id, 'step-1')
  assert.equal(first.steps[1].uses, 'text.inspect@1')
  assert.deepEqual(first.steps[1].args, { text: 'ok' })
  assert.equal(first.checks[2].id, 'check-1')
  assert.equal(first.checks[2].actual, 'facts.step-1.present')
  assert.equal(first.checks[2].expected, true)

  const second = spec.cases[1]
  assert.equal(second.id, 'case-1')
  assert.equal(second.name, '第二个用例')
  assert.deepEqual(second.rows[0].values, { input: 'hello' })
  assert.equal(second.steps[0].id, 'step-1')
  assert.deepEqual(second.steps[0].args, { path: '/selftest' })
  assert.deepEqual(spec, {
    name: '自定义构建检查',
    goal: '核对构建记录并检查说明文本',
    execution_binding: 'steps',
    cases: [
      {
        id: 'history',
        name: '核对与说明',
        rows: [
          {
            id: 'sample-1',
            values: {
              system_id: 'sample-system',
              build_id: 'bld_sample',
              expected_build: 'v1',
              owner: 'alice',
            },
          },
          {
            id: 'sample-2',
            values: {
              system_id: 'sample-system',
              build_id: 'bld_second',
              expected_build: 'v2',
              owner: 'bob',
            },
          },
        ],
        steps: [
          {
            id: 'lookup',
            uses: 'catalog.lookup@1',
            role: 'reader',
            args: {
              system_id: { $: 'row.owner' },
              build_id: { $: 'row.build_id' },
            },
            timeout_ms: 10000,
          },
          {
            id: 'step-1',
            uses: 'text.inspect@1',
            role: 'reader',
            args: { text: 'ok' },
            timeout_ms: 10000,
          },
        ],
        checks: [
          {
            id: 'found',
            actual: 'facts.lookup.found',
            op: 'eq',
            expected: true,
            block: true,
          },
          {
            id: 'build_matches',
            actual: 'facts.lookup.build',
            op: 'eq',
            expected: { $: 'row.expected_build' },
            block: true,
          },
          {
            id: 'check-1',
            actual: 'facts.step-1.present',
            op: 'eq',
            expected: true,
            block: true,
          },
        ],
      },
      {
        id: 'case-1',
        name: '第二个用例',
        rows: [{ id: 'sample-1', values: { input: 'hello' } }],
        steps: [
          {
            id: 'step-1',
            uses: 'browser.open@1',
            role: 'reader',
            args: { path: '/selftest' },
            timeout_ms: 30000,
          },
        ],
        checks: [
          {
            id: 'check-1',
            actual: 'facts.step-1.url',
            op: 'eq',
            expected: '/selftest',
            block: true,
          },
        ],
      },
    ],
  })

  // 不修改参考模板直接发布，生成的定义与原模板保持一致。
  await page.getByRole('button', { name: '继续新建' }).click()
  await page.getByRole('radio', { name: '展开健康检查', exact: true }).click()
  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByText('测试集版本已发布', { exact: true }).waitFor()
  const suitesAfterHealth = await api.request('GET', '/api/v1/suites')
  const healthSuite = suitesAfterHealth.data.items.find(
    (item) => item.name === '展开健康检查',
  )
  assert.ok(healthSuite, '发布后应生成第二个测试集')
  assert.notEqual(healthSuite.id, customSuite.id)
  const healthVersion = await api.getSuiteVersion(healthSuite.id, 1)
  assert.equal(healthVersion.status, 200)
  assert.deepEqual(healthVersion.data.spec, onlineSuite)
})

test('粘贴表格或上传 CSV 导入样例：取消不改草稿、错误整批不写、冲突重送不重复、发布后逐行一致', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'suite_sample_import' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-sample-import-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const csvPath = path.join(tempDir, 'samples.csv')
  await writeFile(
    csvPath,
    '\uFEFF被测对象 ID,被测版本 ID,期望版本号\r\n' +
      'sample-system,bld_csv,"v3,含逗号"\r\n' +
      'sample-system,bld_csv2,"v4\r\n第二行"\r\n',
    'utf8',
  )
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)

  await page.goto(`${root}suites`)
  await page.getByRole('radio', { name: '按编号找回已登记被测版本', exact: true }).click()
  await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').waitFor()
  const panel = page.locator('section[aria-label="导入用例 1 样例"]')
  const importText = page.getByLabel('用例 1 导入表格文本')

  // 取消与错误预览都不改草稿。
  await page.getByRole('button', { name: '导入用例 1 样例' }).click()
  await importText.fill(
    '被测对象 ID\t被测版本 ID\t期望版本号\t备注\n' +
      'sample-system\t00123\tv1\t"第一行\n第二行"\n' +
      'sample-system\tbld_2\tv2\t备注二\n',
  )
  await page.getByLabel('用例 1 列映射 第 4 列').selectOption('@ignore')
  await page.getByText('将追加 2 条样例（追加后共 3 条）').waitFor()
  assert.equal(await page.getByText('00123', { exact: true }).textContent(), '00123')
  await page.getByText('未使用字段', { exact: true }).waitFor()
  const pasteUnused = panel
    .locator('li')
    .filter({ hasText: '第 4 列「备注」' })
    .first()
  assert.equal(
    await pasteUnused.textContent(),
    '第 4 列「备注」：第一行\n第二行、备注二',
  )
  await page.getByRole('button', { name: '取消导入用例 1 样例' }).click()
  assert.equal(await page.getByLabel('用例 1 导入表格文本').count(), 0)
  assert.equal((await api.request('GET', '/api/v1/suite-drafts')).data.total, 0)

  await page.getByRole('button', { name: '导入用例 1 样例' }).click()
  await importText.fill(
    '被测对象 ID\t被测版本 ID\t期望版本号\n' +
      'sample-system\tbld_1\tv1\n' +
      '\tbld_2\tv2\n',
  )
  await page.getByText('有 1 项问题，修正前不会追加任何样例').waitFor()
  await page.getByText(/第 3 行第 1 列「被测对象 ID」/).waitFor()
  assert.equal(
    await page.getByRole('button', { name: '确认追加用例 1 样例' }).isDisabled(),
    true,
  )
  assert.equal((await api.request('GET', '/api/v1/suite-drafts')).data.total, 0)
  await page.getByRole('button', { name: '取消导入用例 1 样例' }).click()

  // 粘贴表格确认后追加；等待草稿保存。
  await page.getByRole('button', { name: '导入用例 1 样例' }).click()
  await importText.fill(
    '被测对象 ID\t被测版本 ID\t期望版本号\t备注\n' +
      'sample-system\t00123\tv1\t"第一行\n第二行"\n' +
      'sample-system\tbld_2\tv2\t备注二\n',
  )
  await page.getByLabel('用例 1 列映射 第 4 列').selectOption('@ignore')
  await page.getByRole('button', { name: '确认追加用例 1 样例' }).click()
  await page.getByText('sample-3', { exact: true }).waitFor()
  await page.getByText(/草稿已保存/).waitFor()

  const savedAfterPaste = await waitUntil(async () => {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    const item = res.data.items[0]
    return item?.content?.spec?.cases?.[0]?.rows?.length === 3 ? item : null
  }, '粘贴导入后的草稿未保存')

  // 模拟另一会话更新草稿，再上传 CSV 确认，保存时应发生冲突并保留当前输入。
  const externalContent = structuredClone(savedAfterPaste.content)
  externalContent.spec.goal = '其他会话修改的目标'
  const bumped = await api.request('PUT', `/api/v1/suite-drafts/${savedAfterPaste.id}`, {
    body: {
      expected_revision: savedAfterPaste.revision,
      target_suite_id: savedAfterPaste.target_suite_id,
      base_version: savedAfterPaste.base_version,
      content: externalContent,
      source: savedAfterPaste.source ?? null,
    },
    expect: [200],
  })
  assert.equal(bumped.data.revision, savedAfterPaste.revision + 1)

  await page.getByRole('button', { name: '导入用例 1 样例' }).click()
  await page.getByLabel('用例 1 选择 CSV 文件').setInputFiles(csvPath)
  await page.getByText('将追加 2 条样例（追加后共 5 条）').waitFor()
  await page.getByText(/已读取 samples\.csv/).waitFor()
  const csvMultiline = panel.locator('tbody td').filter({ hasText: 'v4' }).first()
  assert.equal(await csvMultiline.textContent(), 'v4\n第二行')
  await page.getByRole('button', { name: '确认追加用例 1 样例' }).click()
  await page.getByText('草稿已在其他会话更新，请重新核对；当前输入已保留。').waitFor()
  await page.getByText('sample-5', { exact: true }).waitFor()

  await page.getByRole('button', { name: '重新核对并保留当前输入' }).click()
  const resolved = await waitUntil(async () => {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    const item = res.data.items[0]
    return item?.content?.spec?.cases?.[0]?.rows?.length === 5 ? item : null
  }, '冲突后重送未保存导入样例')
  assert.equal(resolved.content.spec.goal, '确认已登记的被测版本记录仍能按被测对象与编号取回且版本一致')
  assert.equal(resolved.content.spec.cases[0].rows.length, 5)

  // 刷新后继续编辑草稿，补齐模板第 1 条样例并发布，读取版本逐行对照。
  await page.reload()
  const draftRow = page.getByRole('row').filter({ hasText: resolved.target_suite_id })
  await draftRow.getByRole('button', { name: '继续编辑' }).click()
  await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').fill('sample-system')
  await page.getByLabel('用例 1 第 1 个样例 被测版本 ID').fill('bld_initial')
  await page.getByLabel('用例 1 第 1 个样例 期望版本号').fill('v0')
  await page.getByText('sample-5', { exact: true }).waitFor()

  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByText('测试集版本已发布', { exact: true }).waitFor()
  const suites = await api.request('GET', '/api/v1/suites')
  const suite = suites.data.items.find((item) => item.name === '按编号找回已登记被测版本')
  assert.ok(suite)
  const version = await api.getSuiteVersion(suite.id, 1)
  assert.equal(version.status, 200)
  assert.deepEqual(version.data.spec.cases[0].rows, [
    {
      id: 'sample-1',
      values: {
        system_id: 'sample-system',
        build_id: 'bld_initial',
        expected_build: 'v0',
      },
    },
    {
      id: 'sample-2',
      values: {
        system_id: 'sample-system',
        build_id: '00123',
        expected_build: 'v1',
      },
    },
    {
      id: 'sample-3',
      values: {
        system_id: 'sample-system',
        build_id: 'bld_2',
        expected_build: 'v2',
      },
    },
    {
      id: 'sample-4',
      values: {
        system_id: 'sample-system',
        build_id: 'bld_csv',
        expected_build: 'v3,含逗号',
      },
    },
    {
      id: 'sample-5',
      values: {
        system_id: 'sample-system',
        build_id: 'bld_csv2',
        expected_build: 'v4\n第二行',
      },
    },
  ])
  assert.deepEqual(version.data.spec.cases[0].steps, [
    {
      id: 'lookup',
      uses: 'catalog.lookup@1',
      role: 'reader',
      args: {
        system_id: { $: 'row.system_id' },
        build_id: { $: 'row.build_id' },
      },
      timeout_ms: 10000,
    },
  ])
  assert.deepEqual(version.data.spec.cases[0].checks, [
    {
      id: 'found',
      actual: 'facts.lookup.found',
      op: 'eq',
      expected: true,
      block: true,
    },
    {
      id: 'build_matches',
      actual: 'facts.lookup.build',
      op: 'eq',
      expected: { $: 'row.expected_build' },
      block: true,
    },
  ])
})

test('外部来源用例按业务字段导入独立预期，发布后读取版本逐行对照', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'suite_external_sample_import' })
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

  await page.goto(`${root}suites`)
  await page.getByLabel('业务目标', { exact: true }).fill('核对后台创建数量')
  await page.getByRole('button', { name: '从业务目标开始' }).click()
  await page.getByRole('button', { name: '添加外部来源用例' }).click()
  await page.getByRole('button', { name: '高级编辑用例 1' }).click()
  await page.getByLabel('用例 1 名称').fill('后台创建数量核对')
  await page.getByRole('button', { name: '为用例 1 添加列' }).click()
  await page.getByLabel('用例 1 列 2 字段名').fill('expected')
  await page.getByLabel('用例 1 列 2 类型').selectOption('int')
  await page.getByRole('button', { name: '为用例 1 添加来源' }).click()
  await page.getByLabel('用例 1 来源 1 名称').fill('business')
  await page.getByLabel('用例 1 来源 1 字段 1 名称').fill('issued_count')
  await page.getByRole('button', { name: '为用例 1 添加检查项' }).click()
  await page.getByLabel('用例 1 检查项 1 预期来源').selectOption('row')
  await page.getByLabel('用例 1 检查项 1 引用样例字段').selectOption('expected')
  await page.getByRole('button', { name: '返回用例 1 清单' }).click()
  await page.getByLabel('用例 1 第 1 个样例 业务对象').fill('订单-初始')
  await page.getByLabel('用例 1 第 1 个样例 期望显示').fill('1')

  await page.getByText('后台创建数量等于').first().waitFor()
  await page.getByRole('button', { name: '导入用例 1 样例' }).click()
  await page
    .getByLabel('用例 1 导入表格文本')
    .fill('业务对象\t期望显示\n订单-甲\t0\n订单-乙\t2\n')
  await page.getByText('将追加 2 条样例（追加后共 3 条）').waitFor()
  const panel = page.locator('section[aria-label="导入用例 1 样例"]')
  assert.equal(await page.getByLabel('用例 1 列映射 第 1 列').inputValue(), 'object')
  assert.equal(await page.getByLabel('用例 1 列映射 第 2 列').inputValue(), 'expected')
  await panel.locator('th').filter({ hasText: '期望显示（独立预期）' }).waitFor()
  await page.getByRole('button', { name: '确认追加用例 1 样例' }).click()
  await page.getByText('sample-3', { exact: true }).waitFor()
  await page.getByText(/草稿已保存/).waitFor()

  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByText('测试集版本已发布', { exact: true }).waitFor()
  const suites = await api.request('GET', '/api/v1/suites')
  const suite = suites.data.items[0]
  assert.ok(suite)
  const version = await api.getSuiteVersion(suite.id, 1)
  assert.equal(version.status, 200)
  assert.equal(version.data.spec.execution_binding, 'external_sources')
  assert.deepEqual(version.data.spec.cases[0].rows, [
    { id: 'sample-1', values: { object: '订单-初始', expected: 1 } },
    { id: 'sample-2', values: { object: '订单-甲', expected: 0 } },
    { id: 'sample-3', values: { object: '订单-乙', expected: 2 } },
  ])
  assert.deepEqual(version.data.spec.cases[0].sources, {
    business: { issued_count: 'int' },
  })
  assert.deepEqual(version.data.spec.cases[0].checks, [
    {
      id: 'check-1',
      actual: 'facts.business.issued_count',
      op: 'eq',
      expected: { $: 'row.expected' },
      block: true,
    },
  ])
})
