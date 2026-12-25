import assert from 'node:assert/strict'
import test from 'node:test'
import windowDefinitions from '../../backend/tests/fixtures/assistant-window-definitions.json' with { type: 'json' }
import { checklistSpec, parseChecklistTemplate } from '../src/lib/checklist-template.ts'
import * as suiteEditor from '../src/lib/suite-editor.ts'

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
