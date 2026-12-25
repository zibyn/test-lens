import assert from 'node:assert/strict'
import test from 'node:test'
import windowDefinitions from '../../backend/tests/fixtures/assistant-window-definitions.json' with { type: 'json' }
import { ApiError } from '../src/api/client.ts'
import {
  adoptSelectedCandidates,
  applySelectedCheckSuggestions,
  candidateNotesFromState,
  checkSuggestionApplicability,
  dedupeCandidates,
  describeSuggestedCheck,
  isSuggestionStale,
  markCandidateDuplicates,
  parseCandidateGaps,
  reuseSuggestionRequestKey,
  shouldResetSuggestionKey,
  suggestionStatusLabel,
  toEditableCandidates,
  toEditableCheckSuggestions,
  updateCandidate,
  updateCheckSuggestion,
  updateCheckSuggestionExpected,
} from '../src/lib/suite-suggestions.ts'
import {
  editorStateFromDraftContent,
  editorStateFromSpec,
  editorStateToDraftContent,
  goalSuiteState,
  validateSuiteEditor,
} from '../src/lib/suite-editor.ts'

const RAW_CANDIDATES = [
  {
    id: 'cand_1',
    scenario: '提交超时后重试',
    inputs: [
      { name: '研究任务', value: '研究任务甲' },
      { name: '重试时机', value: '提交超时后' },
    ],
    expected: '同一笔提交在完整观察窗口内恰好创建 1 条研究任务',
    evidence: '在独立业务记录中按提交编号统计实际创建条数',
    gaps: ['尚未选择取证来源字段', '尚未确认完整观察窗口'],
  },
  {
    id: 'cand_2',
    scenario: '重复提交不创建',
    inputs: [{ name: '研究任务', value: '研究任务乙' }],
    expected: '同一笔提交在完整观察窗口内恰好创建 1 条研究任务',
    evidence: '独立业务记录',
    gaps: [],
  },
  {
    id: 'cand_3',
    scenario: '  提交超时后重试 ',
    inputs: [
      { name: '重试时机', value: '提交超时后' },
      { name: '研究任务', value: '研究任务甲' },
    ],
    expected: '另一个预期',
    evidence: '另一个取证',
    gaps: [],
  },
]

test('候选用例可编辑、拒绝、去重并采纳为同一草稿中的待补外部来源用例', () => {
  const editable = toEditableCandidates(RAW_CANDIDATES)
  assert.equal(editable.length, 3)
  assert.deepEqual(
    editable.map((candidate) => [candidate.selected, candidate.duplicateOf]),
    [
      [true, null],
      [true, null],
      [false, 'cand_1'],
    ],
  )

  assert.equal(
    candidateNotesFromState(goalSuiteState('核对重试')).length,
    0,
  )
  const deduped = dedupeCandidates(editable)
  assert.deepEqual(
    deduped.map((candidate) => candidate.id),
    ['cand_1', 'cand_2'],
  )

  const edited = updateCandidate(editable, 'cand_1', {
    expected: '同一笔提交恰好创建 1 条研究任务',
    gaps: parseCandidateGaps('补取证来源\n补关键窗口\n'),
  })
  assert.equal(edited[0].expected, '同一笔提交恰好创建 1 条研究任务')
  assert.deepEqual(edited[0].gaps, ['补取证来源', '补关键窗口'])
  // 取消勾选第二条并拒绝它；取消勾选后的重复项不应被采纳。
  const selected = markCandidateDuplicates(
    edited.map((candidate) => {
      if (candidate.id === 'cand_2') {
        return { ...candidate, selected: false, rejected: true }
      }
      if (candidate.id === 'cand_3') {
        return { ...candidate, selected: true }
      }
      return candidate
    }),
  )
  assert.equal(selected[1].rejected, true)
  assert.equal(selected[2].duplicateOf, 'cand_1')

  const goalState = goalSuiteState('用户重试后只创建一条研究任务')
  const adopted = adoptSelectedCandidates(goalState, selected)
  assert.equal(adopted.adopted.length, 1)
  assert.equal(adopted.skippedDuplicate, 1)
  assert.equal(adopted.state.binding, 'external_sources')
  assert.equal(adopted.state.cases.length, 1)
  const adoptedCase = adopted.state.cases[0]
  assert.equal(adoptedCase.id, 'case')
  assert.equal(adoptedCase.name, '提交超时后重试')
  assert.equal(adoptedCase.mode, 'external')
  assert.deepEqual(adoptedCase.columns, [
    { key: 'input_1', type: 'text' },
    { key: 'input_2', type: 'text' },
  ])
  assert.deepEqual(adoptedCase.rows, [
    {
      id: 'sample-1',
      values: { input_1: '研究任务甲', input_2: '提交超时后' },
    },
  ])
  assert.deepEqual(adoptedCase.sources, [{ name: 'evidence', fields: [] }])
  assert.deepEqual(adoptedCase.steps, [])
  assert.equal(adoptedCase.checks.length, 1)
  assert.equal(adoptedCase.checks[0].actual, '')
  assert.equal(adoptedCase.checks[0].expectedLiteral, '同一笔提交恰好创建 1 条研究任务')
  assert.equal(adoptedCase.checks[0].block, true)

  const issues = validateSuiteEditor(adopted.state).issues
  assert.ok(
    issues.some(
      (issue) => issue.path === 'cases.0.sources.0' && issue.message.includes('至少声明一个字段'),
    ),
  )
  assert.ok(issues.some((issue) => issue.path === 'cases.0.checks.0.actual'))

  const notes = candidateNotesFromState(adopted.state)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].caseId, 'case')
  assert.equal(notes[0].note.evidence, '在独立业务记录中按提交编号统计实际创建条数')
  assert.deepEqual(notes[0].note.gaps, ['补取证来源', '补关键窗口'])

  // 刷新往返保留采纳后的用例、建议预期与待补内容。
  const content = editorStateToDraftContent(adopted.state)
  const restored = editorStateFromDraftContent(content)
  assert.deepEqual(restored, adopted.state)
  assert.deepEqual(candidateNotesFromState(restored), notes)
  assert.ok(validateSuiteEditor(restored).issues.length > 0)

  // 再次采纳同一候选不会重复写入。
  const again = adoptSelectedCandidates(
    restored,
    edited.map((candidate) => ({ ...candidate, selected: candidate.id === 'cand_1' })),
  )
  assert.equal(again.adopted.length, 0)
  assert.equal(again.skippedDuplicate, 1)
  assert.equal(again.state.cases.length, 1)
})

test('逐条编辑后重新判定重复覆盖，拒绝项不参与去重', () => {
  const editable = toEditableCandidates(RAW_CANDIDATES)
  const edited = updateCandidate(editable, 'cand_3', { scenario: '新的独立场景' })
  assert.equal(edited[2].duplicateOf, null)
  const rejected = updateCandidate(editable, 'cand_1', { rejected: true })
  assert.equal(rejected[2].duplicateOf, null)
  assert.deepEqual(
    candidateNotesFromState(goalSuiteState('x')),
    [],
  )
})

test('同名但输入不同的候选分别可采纳，已有同名手工用例不阻止采纳', () => {
  const editable = toEditableCandidates([
    {
      id: 'cand_a',
      scenario: '重试创建',
      inputs: [{ name: '研究任务', value: '研究任务甲' }],
      expected: '恰好创建 1 条',
      evidence: '独立业务记录',
      gaps: [],
    },
    {
      id: 'cand_b',
      scenario: '重试创建',
      inputs: [{ name: '研究任务', value: '研究任务乙' }],
      expected: '恰好创建 1 条',
      evidence: '独立业务记录',
      gaps: [],
    },
  ])
  assert.deepEqual(
    editable.map((candidate) => [candidate.selected, candidate.duplicateOf]),
    [
      [true, null],
      [true, null],
    ],
  )
  const adopted = adoptSelectedCandidates(
    goalSuiteState('用户重试后只创建一条研究任务'),
    editable,
  )
  assert.equal(adopted.adopted.length, 2)
  assert.equal(adopted.skippedDuplicate, 0)
  assert.deepEqual(
    adopted.state.cases.map((item) => item.name),
    ['重试创建', '重试创建'],
  )
  assert.deepEqual(
    adopted.state.cases.map((item) => item.rows[0].values),
    [{ input_1: '研究任务甲' }, { input_1: '研究任务乙' }],
  )

  // 已有同名手工用例不按场景名判重；同一输入重复采纳仍按去重键跳过。
  const manualState = editorStateFromSpec({
    name: '已有测试集',
    goal: '用户重试后只创建一条研究任务',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'manual-retry',
        name: '重试创建',
        rows: [{ id: 'row-1', values: { input_1: '研究任务丙' } }],
        sources: { evidence: { count: 'int' } },
        checks: [],
      },
    ],
  })
  const adoptedIntoManual = adoptSelectedCandidates(manualState, [
    { ...editable[0] },
  ])
  assert.equal(adoptedIntoManual.adopted.length, 1)
  assert.equal(adoptedIntoManual.skippedDuplicate, 0)
  assert.equal(adoptedIntoManual.state.cases.length, 2)
  assert.equal(adoptedIntoManual.state.cases[1].name, '重试创建')
  const repeated = adoptSelectedCandidates(adoptedIntoManual.state, [
    { ...editable[0] },
  ])
  assert.equal(repeated.adopted.length, 0)
  assert.equal(repeated.skippedDuplicate, 1)
})

test('草稿已变更时判定候选过期，迟到结果需要重新核对', () => {
  assert.equal(
    isSuggestionStale({
      requestGoal: '核对重试后只创建一条',
      requestRevision: 2,
      currentGoal: '核对重试后只创建一条',
      currentRevision: 2,
    }),
    false,
  )
  assert.equal(
    isSuggestionStale({
      requestGoal: '核对重试后只创建一条',
      requestRevision: 2,
      currentGoal: '核对重试后只创建两条',
      currentRevision: 2,
    }),
    true,
  )
  assert.equal(
    isSuggestionStale({
      requestGoal: '核对重试后只创建一条',
      requestRevision: 2,
      currentGoal: '核对重试后只创建一条',
      currentRevision: 3,
    }),
    true,
  )
  assert.equal(suggestionStatusLabel('QUEUED'), '排队中')
  assert.equal(suggestionStatusLabel('RUNNING'), '生成中')
  assert.equal(suggestionStatusLabel('COMPLETED'), '已完成')
  assert.equal(suggestionStatusLabel('FAILED'), '生成失败')
})

test('幂等键仅在目标、草稿与修订都未变时复用，4xx 失败后丢弃以便重新签发', () => {
  const previous = { goal: '目标', draftId: 'draft-1', revision: 3, key: 'key-1' }
  const createKey = () => 'new-key'
  const same = reuseSuggestionRequestKey(
    previous,
    { goal: '目标', draftId: 'draft-1', revision: 3 },
    createKey,
  )
  assert.equal(same.key, 'key-1')
  assert.equal(same.next, previous)

  const changedRevision = reuseSuggestionRequestKey(
    previous,
    { goal: '目标', draftId: 'draft-1', revision: 4 },
    createKey,
  )
  assert.equal(changedRevision.key, 'new-key')
  assert.deepEqual(changedRevision.next, {
    goal: '目标',
    draftId: 'draft-1',
    revision: 4,
    key: 'new-key',
  })

  assert.equal(
    reuseSuggestionRequestKey(
      previous,
      { goal: '其他目标', draftId: 'draft-1', revision: 3 },
      createKey,
    ).key,
    'new-key',
  )
  assert.equal(
    reuseSuggestionRequestKey(
      previous,
      { goal: '目标', draftId: 'draft-2', revision: 3 },
      createKey,
    ).key,
    'new-key',
  )
  assert.equal(
    reuseSuggestionRequestKey(
      null,
      { goal: '目标', draftId: 'draft-1', revision: 3 },
      () => 'first-key',
    ).key,
    'first-key',
  )

  assert.equal(
    shouldResetSuggestionKey(
      new ApiError(409, {
        code: 'IDEMPOTENCY_CONFLICT',
        message: '幂等键已被不同请求使用',
        field: 'Idempotency-Key',
        retryable: false,
      }),
    ),
    true,
  )
  assert.equal(
    shouldResetSuggestionKey(
      new ApiError(422, {
        code: 'VALIDATION_ERROR',
        message: '草稿无效',
        field: 'draft_id',
        retryable: false,
      }),
    ),
    true,
  )
  assert.equal(
    shouldResetSuggestionKey(
      new ApiError(500, {
        code: 'INTERNAL_ERROR',
        message: '服务失败',
        field: null,
        retryable: true,
      }),
    ),
    false,
  )
  assert.equal(shouldResetSuggestionKey(new TypeError('fetch failed')), false)
  assert.equal(shouldResetSuggestionKey(null), false)
})



function externalCheckState() {
  return editorStateFromDraftContent({
    spec: {
      name: '重试研究任务',
      goal: '用户重试后只创建一条研究任务',
      execution_binding: 'external_sources',
      cases: [
        {
          id: 'retry',
          name: '提交超时后重试',
          rows: [{ id: 'sample-1', values: { object: '研究任务甲' } }],
          sources: { business: { issued_count: 'int' } },
          checks: [
            {
              id: 'created_once',
              actual: 'facts.business.issued_count',
              op: 'eq',
              expected: 1,
              block: true,
            },
          ],
        },
      ],
    },
    ui: { mode: 'suite-editor', columns: [[{ key: 'object', type: 'text' }]] },
  })
}

function updateCheckSuggestionRaw(overrides = {}) {
  return {
    id: 'sugc_update',
    case_id: 'retry',
    action: 'update',
    check_id: 'created_once',
    old_value: {
      id: 'created_once',
      actual: 'facts.business.issued_count',
      op: 'eq',
      expected_source: 'literal',
      expected_literal: '1',
      expected_type: 'int',
      expected_row_key: '',
      block: true,
      depends_on_window: null,
    },
    suggested_value: {
      id: 'created_once',
      actual: 'facts.business.issued_count',
      op: 'lte',
      expected_source: 'literal',
      expected_literal: '1',
      expected_type: 'int',
      expected_row_key: '',
      block: true,
      depends_on_window: true,
    },
    evidence: {
      case_id: 'retry',
      kind: 'source',
      path: 'facts.business.issued_count',
      label: '来源 business 的字段 issued_count',
      type: 'int',
    },
    business_meaning: '同一笔提交在完整观察窗口内至多创建 1 条业务记录',
    limits: '至多一次允许零条；观察窗口未核实时无法判定。',
    zero_count: '零条（0 条）时：旧值「恰好一次（零条判失败）」，建议值「至多一次（零条判通过）」。',
    gaps: [],
    ...overrides,
  }
}

test('检查建议展示旧值新值与零条区别，逐项确认后只修改所选字段', () => {
  const state = externalCheckState()
  const [raw] = toEditableCheckSuggestions([updateCheckSuggestionRaw()])
  assert.equal(raw.action, 'update')
  assert.equal(raw.selected, true)
  assert.equal(raw.confirmed, false)
  assert.match(describeSuggestedCheck(raw.oldValue), /等于 1/)
  assert.match(describeSuggestedCheck(raw.suggestedValue), /至多 1/)
  assert.match(describeSuggestedCheck(raw.suggestedValue), /依赖完整观察窗口/)
  assert.match(raw.zeroCount, /恰好一次/)
  assert.match(raw.zeroCount, /至多一次/)

  // 未确认预期不能应用，草稿保持不变。
  const [unconfirmed] = toEditableCheckSuggestions([updateCheckSuggestionRaw()])
  const skipped = applySelectedCheckSuggestions(state, [unconfirmed])
  assert.equal(skipped.applied.length, 0)
  assert.equal(skipped.skippedUnconfirmed, 1)
  assert.equal(skipped.state, state)

  // 确认预期后只替换所选检查项，其他检查项与步骤保持原样。
  const confirmed = updateCheckSuggestion([unconfirmed], 'sugc_update', { confirmed: true })
  const applied = applySelectedCheckSuggestions(state, confirmed)
  assert.equal(applied.applied.length, 1)
  assert.equal(applied.skippedInvalid, 0)
  const updated = applied.state.cases[0].checks[0]
  assert.equal(updated.op, 'lte')
  assert.equal(updated.expectedLiteral, '1')
  assert.equal(updated.expectedType, 'int')
  assert.equal(updated.block, true)
  assert.equal(updated.dependsOnWindow, true)
  assert.deepEqual(
    editorStateToDraftContent(applied.state).spec.cases[0].checks,
    [
      {
        id: 'created_once',
        actual: 'facts.business.issued_count',
        op: 'lte',
        expected: 1,
        block: true,
        depends_on_window: true,
      },
    ],
  )

  // 拒绝项、未选项和与当前草稿不一致的引用不改草稿。
  const rejected = updateCheckSuggestion([raw], 'sugc_update', {
    confirmed: true,
    rejected: true,
    selected: false,
  })
  assert.equal(applySelectedCheckSuggestions(state, rejected).applied.length, 0)
  const missingRef = toEditableCheckSuggestions([
    updateCheckSuggestionRaw({
      id: 'sugc_missing',
      suggested_value: {
        ...updateCheckSuggestionRaw().suggested_value,
        actual: 'facts.business.missing',
      },
      evidence: { ...updateCheckSuggestionRaw().evidence, path: 'facts.business.missing' },
    }),
  ])
  const missingConfirmed = updateCheckSuggestion(missingRef, 'sugc_missing', { confirmed: true })
  assert.match(
    checkSuggestionApplicability(state, { ...missingConfirmed[0], selected: true, rejected: false }),
    /证据路径已不存在/,
  )
  const invalid = applySelectedCheckSuggestions(state, missingConfirmed)
  assert.equal(invalid.applied.length, 0)
  assert.equal(invalid.skippedInvalid, 1)
  assert.equal(invalid.state, state)

  // 当前草稿中的旧检查项已被改动时，过期建议不能覆盖它。
  const editedState = {
    ...state,
    cases: [
      {
        ...state.cases[0],
        checks: [{ ...state.cases[0].checks[0], op: 'lte' }],
      },
    ],
  }
  const stale = applySelectedCheckSuggestions(editedState, confirmed)
  assert.equal(stale.applied.length, 0)
  assert.equal(stale.skippedInvalid, 1)
  assert.equal(stale.state, editedState)
})

test('新增检查建议需填写并确认预期，引用样例字段与浏览器读取文字受当前草稿约束', () => {
  const state = editorStateFromDraftContent({
    spec: {
      name: '重试研究任务',
      goal: '用户重试后只创建一条研究任务',
      execution_binding: 'external_sources',
      cases: [
        {
          id: 'retry',
          name: '提交超时后重试',
          rows: [{ id: 'sample-1', values: { object: '研究任务甲' } }],
          sources: { business: { issued_count: 'int' } },
          checks: [],
        },
      ],
    },
    ui: {
      mode: 'suite-editor',
      columns: [[{ key: 'object', type: 'text' }]],
    },
  })
  const rawAdd = updateCheckSuggestionRaw({
    id: 'sugc_add',
    action: 'add',
    check_id: 'check-1',
    old_value: null,
    suggested_value: {
      id: 'check-1',
      actual: 'facts.business.issued_count',
      op: 'eq',
      expected_source: 'unconfirmed',
      expected_literal: '',
      expected_type: 'int',
      expected_row_key: '',
      block: true,
      depends_on_window: true,
    },
    gaps: ['预期值尚未由用户确认，发布前必须填写并核实'],
  })
  let items = toEditableCheckSuggestions([rawAdd])
  assert.match(
    checkSuggestionApplicability(state, { ...items[0], confirmed: true }),
    /预期/,
  )
  items = updateCheckSuggestionExpected(items, 'sugc_add', {
    expected_source: 'literal',
    expected_literal: '1',
  })
  assert.equal(items[0].confirmed, false)
  items = updateCheckSuggestion(items, 'sugc_add', { confirmed: true })
  const added = applySelectedCheckSuggestions(state, items)
  assert.equal(added.applied.length, 1)
  assert.equal(added.state.cases[0].checks.length, 1)
  assert.equal(added.state.cases[0].checks[0].id, 'check-1')
  assert.equal(added.state.cases[0].checks[0].expectedLiteral, '1')

  const rowMissing = toEditableCheckSuggestions([
    updateCheckSuggestionRaw({
      id: 'sugc_row',
      action: 'add',
      check_id: 'row-check',
      old_value: null,
      suggested_value: {
        ...rawAdd.suggested_value,
        expected_source: 'row',
        expected_literal: '',
        expected_row_key: 'missing',
        expected_type: 'text',
        id: 'row-check',
      },
    }),
  ])
  const rowConfirmed = updateCheckSuggestion(rowMissing, 'sugc_row', { confirmed: true })
  assert.match(
    checkSuggestionApplicability(state, { ...rowConfirmed[0], selected: true, rejected: false }),
    /样例字段不存在/,
  )

  const discovery = editorStateFromSpec({
    name: '回放健康检查',
    goal: '展开健康检查并核对 Redis 状态',
    execution_binding: 'steps',
    cases: [
      {
        id: 'health',
        name: '只读回放',
        rows: [{ id: 'sample-1', values: {} }],
        steps: [
          {
            id: 'open',
            uses: 'browser.open@1',
            role: 'reader',
            args: { path: '/selftest' },
            timeout_ms: 30000,
          },
          {
            id: 'status',
            uses: 'browser.read@1',
            role: 'reader',
            args: { testid: 'health-redis-status' },
            timeout_ms: 15000,
          },
        ],
        checks: [],
      },
    ],
  })
  const readRaw = updateCheckSuggestionRaw({
    id: 'sugc_read',
    case_id: 'health',
    action: 'add',
    check_id: 'redis_text',
    old_value: null,
    suggested_value: {
      id: 'redis_text',
      actual: 'facts.status.text',
      op: 'eq',
      expected_source: 'literal',
      expected_literal: '正常',
      expected_type: 'text',
      expected_row_key: '',
      block: true,
      depends_on_window: null,
    },
    evidence: {
      case_id: 'health',
      kind: 'step',
      path: 'facts.status.text',
      label: '读取步骤 status 的文字',
      type: 'text',
    },
  })
  const readConfirmed = updateCheckSuggestion(toEditableCheckSuggestions([readRaw]), 'sugc_read', {
    confirmed: true,
  })
  assert.equal(
    checkSuggestionApplicability(discovery, { ...readConfirmed[0], selected: true, rejected: false }, true),
    null,
  )
  const readApplied = applySelectedCheckSuggestions(discovery, readConfirmed, true)
  assert.equal(readApplied.applied.length, 1)
  assert.equal(readApplied.state.cases[0].checks[0].actual, 'facts.status.text')

  const nonRead = toEditableCheckSuggestions([
    updateCheckSuggestionRaw({
      ...readRaw,
      id: 'sugc_non_read',
      suggested_value: { ...readRaw.suggested_value, actual: 'facts.open.url' },
      evidence: { ...readRaw.evidence, path: 'facts.open.url', label: '步骤 open 的输出' },
    }),
  ])
  const nonReadConfirmed = updateCheckSuggestion(nonRead, 'sugc_non_read', { confirmed: true })
  assert.match(
    checkSuggestionApplicability(discovery, { ...nonReadConfirmed[0], selected: true, rejected: false }, true),
    /浏览器回放只能检查/,
  )
})

test('旧助手隐式窗口规则的建议可应用，不误判为检查项已被修改', () => {
  const legacy = windowDefinitions.definitions['legacy-missing-marker']
  const state = editorStateFromSpec(legacy)
  const baseSuggestion = {
    id: 'sugc_legacy',
    case_id: 'assistant-outcomes',
    action: 'update',
    check_id: 'created_once',
    evidence: {
      case_id: 'assistant-outcomes',
      kind: 'source',
      path: 'facts.business.issued_count',
      label: '来源 business 的字段 issued_count',
      type: 'int',
    },
    business_meaning: '同一笔提交在完整观察窗口内至多创建 1 条业务记录',
    limits: '至多一次允许零条；观察窗口未核实时无法判定。',
    zero_count: '零条（0 条）时：旧值「恰好一次（零条判失败）」，建议值「至多一次（零条判通过）」。',
    gaps: [],
  }

  // 未改动规则：后端返回原始空窗口标记，建议值保持显式窗口依赖。
  const unchanged = toEditableCheckSuggestions([
    {
      ...baseSuggestion,
      old_value: {
        id: 'created_once',
        actual: 'facts.business.issued_count',
        op: 'eq',
        expected_source: 'literal',
        expected_literal: '1',
        expected_type: 'int',
        expected_row_key: '',
        block: true,
        depends_on_window: null,
      },
      suggested_value: {
        id: 'created_once',
        actual: 'facts.business.issued_count',
        op: 'lte',
        expected_source: 'literal',
        expected_literal: '1',
        expected_type: 'int',
        expected_row_key: '',
        block: true,
        depends_on_window: true,
      },
    },
  ])
  unchanged[0].confirmed = true
  assert.equal(checkSuggestionApplicability(state, unchanged[0]), null)
  const appliedUnchanged = applySelectedCheckSuggestions(state, unchanged)
  assert.equal(appliedUnchanged.applied.length, 1)
  assert.equal(appliedUnchanged.state.cases[0].checks[0].dependsOnWindow, true)

  // 旧助手规则改动后保存会显式写入窗口依赖：后端 old_value 返回 true，
  // 当前编辑状态仍以隐式窗口保护表达，同样应可应用。
  const editedLegacy = {
    ...state,
    cases: state.cases.map((caseItem) => ({
      ...caseItem,
      checks: caseItem.checks.map((check) => ({ ...check, op: 'lte' })),
    })),
  }
  const edited = toEditableCheckSuggestions([
    {
      ...baseSuggestion,
      old_value: {
        id: 'created_once',
        actual: 'facts.business.issued_count',
        op: 'lte',
        expected_source: 'literal',
        expected_literal: '1',
        expected_type: 'int',
        expected_row_key: '',
        block: true,
        depends_on_window: true,
      },
      suggested_value: {
        id: 'created_once',
        actual: 'facts.business.issued_count',
        op: 'lte',
        expected_source: 'literal',
        expected_literal: '2',
        expected_type: 'int',
        expected_row_key: '',
        block: true,
        depends_on_window: true,
      },
    },
  ])
  edited[0].confirmed = true
  assert.equal(checkSuggestionApplicability(editedLegacy, edited[0]), null)
  const appliedEdited = applySelectedCheckSuggestions(editedLegacy, edited)
  assert.equal(appliedEdited.applied.length, 1)
  assert.equal(appliedEdited.state.cases[0].checks[0].expectedLiteral, '2')
  assert.equal(appliedEdited.state.cases[0].checks[0].dependsOnWindow, true)
})
