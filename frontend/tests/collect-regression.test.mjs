import assert from 'node:assert/strict'
import test from 'node:test'
import {
  RegressionCollectError,
  buildRegressionCandidate,
  previewRegressionCollection,
  readRegressionSources,
} from '../src/lib/collect-regression.ts'
import {
  editorStateFromDraftContent,
  editorStateToDraftContent,
  validateSuiteEditor,
} from '../src/lib/suite-editor.ts'

function stepSuite(version) {
  return {
    id: 'suite-regression',
    version,
    created_ms: 1_760_000_000_000 + version,
    source: null,
    spec: {
      name: '回归样例集',
      goal: '核对提交超时后重试只创建一条任务',
      execution_binding: 'steps',
      cases: [
        {
          id: 'checks',
          name: '固定样例',
          rows: [
            {
              id: 'target',
              values: { field: 'commit', min_length: version === 1 ? 3 : 9 },
            },
            {
              id: 'other',
              values: { field: 'build', min_length: 99 },
            },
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
              depends_on_window: true,
            },
            ...(version === 2
              ? [
                  {
                    id: 'latest_only',
                    actual: 'facts.inspect.length',
                    op: 'lte',
                    expected: 99,
                    block: false,
                  },
                ]
              : []),
          ],
        },
        {
          id: 'unrelated',
          name: '其他用例',
          rows: [{ id: 'other-case-row', values: { input: 'keep out' } }],
          steps: [
            {
              id: 'read',
              uses: 'build.field@1',
              role: 'reader',
              args: { field: 'commit' },
              timeout_ms: 10000,
            },
          ],
          checks: [
            {
              id: 'present',
              actual: 'facts.read.text',
              op: 'eq',
              expected: 'anything',
              block: true,
            },
          ],
        },
      ],
    },
  }
}

const origin = {
  run_id: 'run_origin',
  trial_id: 'trial_target',
  finding_id: null,
  check_id: 'length',
  case_id: 'checks',
  row_id: 'target',
  suite_id: 'suite-regression',
  suite_version: 1,
  rep: 1,
  system_id: 'retest-app',
  build_id: 'bld_origin',
  repeats: 2,
  source_kind: 'live',
}

test('原版与最新预期不同仍取原版，只保留所选输入关联的全部规则', () => {
  const v1 = stepSuite(1)
  const v2 = stepSuite(2)
  const candidate = buildRegressionCandidate({ frozen: v1, latest: v2, origin })

  assert.equal(candidate.suiteId, 'suite-regression')
  assert.equal(candidate.suiteVersion, 1)
  assert.equal(candidate.caseId, 'checks')
  assert.equal(candidate.rowId, 'target')
  assert.equal(candidate.targetCheckId, 'length')
  assert.deepEqual(
    candidate.spec.cases.map((testCase) => testCase.id),
    ['checks'],
  )
  assert.deepEqual(candidate.spec.cases[0].rows, [
    { id: 'target', values: { field: 'commit', min_length: 3 } },
  ])
  assert.deepEqual(
    candidate.spec.cases[0].checks.map((check) => check.id),
    ['present', 'length'],
  )
  const lengthCheck = candidate.spec.cases[0].checks.find((check) => check.id === 'length')
  assert.deepEqual(lengthCheck.expected, { $: 'row.min_length' })
  assert.equal(lengthCheck.depends_on_window, true)
  assert.deepEqual(candidate.spec.cases[0].steps, v1.spec.cases[0].steps)
  assert.equal(candidate.spec.execution_binding, 'steps')
  assert.deepEqual(candidate.sourceLink, {
    run_id: 'run_origin',
    trial_id: 'trial_target',
    finding_id: null,
    check_id: 'length',
    case_id: 'checks',
    row_id: 'target',
    suite_id: 'suite-regression',
    suite_version: 1,
    rep: 1,
  })
  assert.match(candidate.retestLink, /\/runs\?/)
  assert.match(candidate.retestLink, /suiteId=suite-regression/)
  assert.match(candidate.retestLink, /suiteVersion=1/)
  assert.doesNotMatch(candidate.retestLink, /suiteVersion=2/)
  assert.equal(candidate.explorationLink, null)

  assert.throws(
    () => buildRegressionCandidate({ frozen: v2, origin }),
    (error) =>
      error instanceof RegressionCollectError &&
      error.code === 'VERSION_MISMATCH' &&
      /原运行/.test(error.message),
  )
})

test('已收录不重复，修改为新样例使用稳定编号并保留引用与草稿级回链', () => {
  const candidate = buildRegressionCandidate({ frozen: stepSuite(1), origin })
  const created = previewRegressionCollection({
    candidate,
    target: { kind: 'new' },
  })
  assert.equal(created.status, 'collectable')
  assert.equal(created.canCommit, true)
  assert.deepEqual(created.nextContent.spec.cases.map((item) => item.id), ['checks'])
  assert.deepEqual(created.nextContent.spec.cases[0].rows, [
    { id: 'target', values: { field: 'commit', min_length: 3 } },
  ])
  assert.equal(created.createPayload.kind, 'manual')
  assert.equal(created.createPayload.target_suite_id, 'suite-regression')
  assert.equal(created.createPayload.base_version, 1)
  assert.equal(created.createPayload.source, null)
  assert.deepEqual(created.nextContent.ui.regressionSources, [candidate.sourceLink])

  const savedDraft = {
    id: 'draft_regression',
    revision: 1,
    target_suite_id: 'suite-regression',
    base_version: 1,
    published: null,
    content: created.nextContent,
  }
  const again = previewRegressionCollection({
    candidate,
    target: { kind: 'existing', draft: savedDraft },
  })
  assert.equal(again.status, 'duplicate')
  assert.equal(again.duplicate, true)
  assert.equal(again.canCommit, false)
  assert.equal(again.nextContent, null)
  assert.ok(again.conflicts.some((message) => message.includes('已收录')))

  const variant = previewRegressionCollection({
    candidate,
    target: { kind: 'existing', draft: savedDraft },
    variant: {
      enabled: true,
      rowId: 'target',
      values: { field: 'commit-variant', min_length: 3 },
    },
  })
  assert.equal(variant.status, 'collectable')
  assert.equal(variant.canCommit, true)
  assert.equal(variant.caseAction, 'append-row')
  assert.equal(variant.resolvedCaseId, 'checks')
  assert.equal(variant.resolvedRowId, 'target-2')
  assert.equal(variant.rowIdConflict, true)
  assert.deepEqual(
    variant.nextContent.spec.cases[0].rows.map((row) => row.id),
    ['target', 'target-2'],
  )
  assert.deepEqual(variant.nextContent.spec.cases[0].rows[1].values, {
    field: 'commit-variant',
    min_length: 3,
  })
  assert.deepEqual(
    variant.nextContent.spec.cases[0].steps,
    savedDraft.content.spec.cases[0].steps,
  )
  assert.deepEqual(
    variant.nextContent.spec.cases[0].checks,
    savedDraft.content.spec.cases[0].checks,
  )
  assert.deepEqual(variant.nextContent.ui.regressionSources, [candidate.sourceLink])
  assert.equal(variant.updatePayload.expected_revision, 1)

  const variantDraft = { ...savedDraft, revision: 2, content: variant.nextContent }
  const repeated = previewRegressionCollection({
    candidate: {
      ...candidate,
      sourceLink: { ...candidate.sourceLink, run_id: 'run_other' },
    },
    target: { kind: 'existing', draft: variantDraft },
    variant: {
      enabled: true,
      rowId: 'target-2',
      values: { field: 'commit-other', min_length: 3 },
    },
  })
  assert.equal(repeated.resolvedRowId, 'target-3')
  assert.deepEqual(
    repeated.nextContent.spec.cases[0].rows.map((row) => row.id),
    ['target', 'target-2', 'target-3'],
  )
  assert.equal(
    repeated.nextContent.ui.regressionSources.length,
    2,
    '不同来源分别保留回链',
  )
})

test('兼容已有草稿时追加样例或用稳定新用例编号，保留原规则、列与来源回链', () => {
  const candidate = buildRegressionCandidate({ frozen: stepSuite(1), origin })
  const existingLink = {
    run_id: 'run_previous',
    trial_id: 'trial_previous',
    finding_id: 'finding_previous',
    check_id: 'present',
    case_id: 'checks',
    row_id: 'existing',
    suite_id: 'suite-regression',
    suite_version: 1,
  }
  const draft = {
    id: 'draft_existing',
    revision: 4,
    target_suite_id: 'suite-regression',
    base_version: 1,
    published: null,
    content: {
      spec: {
        name: '已有回归草稿',
        goal: '保留原有内容',
        execution_binding: 'steps',
        cases: [
          {
            id: 'checks',
            name: '固定样例',
            rows: [{ id: 'existing', values: { field: 'old', min_length: 1 } }],
            steps: stepSuite(1).spec.cases[0].steps,
            checks: stepSuite(1).spec.cases[0].checks,
          },
          {
            id: 'other',
            name: '其它用例',
            rows: [{ id: 'target', values: { x: 'y' } }],
            steps: [
              {
                id: 'read',
                uses: 'build.field@1',
                role: 'reader',
                args: { field: 'commit' },
                timeout_ms: 10000,
              },
            ],
            checks: [
              {
                id: 'present',
                actual: 'facts.read.text',
                op: 'eq',
                expected: 'ok',
                block: true,
              },
            ],
          },
        ],
      },
      ui: {
        mode: 'suite-editor',
        custom: '保留',
        columns: [
          [
            { key: 'field', type: 'text' },
            { key: 'min_length', type: 'int' },
          ],
          [{ key: 'x', type: 'text' }],
        ],
        regressionSources: [existingLink],
      },
    },
  }
  const before = structuredClone(draft)
  const appended = previewRegressionCollection({
    candidate,
    target: { kind: 'existing', draft },
  })
  assert.equal(appended.status, 'collectable')
  assert.equal(appended.canCommit, true)
  assert.equal(appended.caseAction, 'append-row')
  assert.equal(appended.resolvedCaseId, 'checks')
  assert.equal(appended.resolvedRowId, 'target')
  assert.equal(appended.rowIdConflict, false)
  assert.equal(appended.caseIdConflict, false)
  assert.deepEqual(appended.nextContent.spec.cases.map((item) => item.id), ['checks', 'other'])
  assert.deepEqual(appended.nextContent.spec.cases[0].rows, [
    { id: 'existing', values: { field: 'old', min_length: 1 } },
    { id: 'target', values: { field: 'commit', min_length: 3 } },
  ])
  assert.deepEqual(
    appended.nextContent.spec.cases[0].checks,
    before.content.spec.cases[0].checks,
  )
  assert.deepEqual(
    appended.nextContent.spec.cases[1],
    before.content.spec.cases[1],
  )
  assert.equal(appended.nextContent.ui.custom, '保留')
  assert.deepEqual(appended.nextContent.ui.columns[0], before.content.ui.columns[0])
  assert.deepEqual(appended.nextContent.ui.regressionSources, [
    existingLink,
    candidate.sourceLink,
  ])
  assert.deepEqual(draft, before, '预览不修改目标草稿')
  assert.deepEqual(appended.updatePayload, {
    expected_revision: 4,
    target_suite_id: 'suite-regression',
    base_version: 1,
    content: appended.nextContent,
    source: null,
  })

  // 同编号用例规则不同：不修改原规则，新增稳定编号的用例。
  const conflictDraft = structuredClone(draft)
  conflictDraft.content.spec.cases[0].checks[1].expected = 99
  const addedCase = previewRegressionCollection({
    candidate,
    target: { kind: 'existing', draft: conflictDraft },
  })
  assert.equal(addedCase.status, 'collectable')
  assert.equal(addedCase.caseAction, 'add-case')
  assert.equal(addedCase.resolvedCaseId, 'checks-2')
  assert.equal(addedCase.caseIdConflict, true)
  assert.equal(addedCase.resolvedRowId, 'target')
  assert.deepEqual(
    addedCase.nextContent.spec.cases.map((item) => item.id),
    ['checks', 'other', 'checks-2'],
  )
  assert.deepEqual(addedCase.nextContent.spec.cases[0], conflictDraft.content.spec.cases[0])
  assert.deepEqual(addedCase.nextContent.spec.cases[1], conflictDraft.content.spec.cases[1])
  assert.deepEqual(
    addedCase.nextContent.spec.cases[2].steps,
    candidate.caseDef.steps,
  )
  assert.deepEqual(
    addedCase.nextContent.spec.cases[2].checks,
    candidate.caseDef.checks,
  )
  assert.equal(addedCase.nextContent.ui.columns.length, 3)
  assert.deepEqual(
    addedCase.nextContent.ui.columns[2],
    candidate.columns,
  )
  assert.ok(addedCase.conflicts.some((message) => message.includes('checks-2')))
})

function externalSuite(version, extra = {}) {
  return {
    id: 'suite-regression',
    version,
    created_ms: 1_760_000_000_000 + version,
    source: null,
    spec: {
      name: '外部取证回归',
      goal: '核对完整观察窗口内的创建数量',
      execution_binding: 'external_sources',
      cases: [
        {
          id: 'orders',
          name: '后台创建记录核对',
          rows: [{ id: 'target', values: { object: '订单-甲', expected: 1 } }],
          sources: { business: { count: 'int' } },
          checks: [
            {
              id: 'created_once',
              actual: 'facts.business.count',
              op: 'eq',
              expected: { $: 'row.expected' },
              block: true,
              depends_on_window: true,
            },
          ],
        },
      ],
    },
    ...extra,
  }
}

test('执行方式不兼容或来源是探索复核时不生成无法运行的组合，可另建草稿', () => {
  const externalOrigin = {
    ...origin,
    case_id: 'orders',
    row_id: 'target',
    check_id: 'created_once',
    source_kind: 'imported',
  }
  const frozen = externalSuite(1)
  const candidate = buildRegressionCandidate({ frozen, origin: externalOrigin })
  assert.equal(candidate.binding, 'external_sources')
  assert.match(candidate.retestLink, /\/runs\/import\?/)
  assert.match(candidate.retestLink, /suiteVersion=1/)

  const newDraft = previewRegressionCollection({
    candidate,
    target: { kind: 'new' },
  })
  assert.equal(newDraft.status, 'collectable')
  assert.equal(newDraft.canCommit, true)
  assert.deepEqual(newDraft.nextContent.spec.sources, undefined)
  assert.deepEqual(newDraft.nextContent.spec.cases[0].sources, {
    business: { count: 'int' },
  })
  assert.equal(newDraft.nextContent.spec.execution_binding, 'external_sources')

  const stepsDraft = {
    id: 'draft_steps',
    revision: 2,
    target_suite_id: 'suite-regression',
    base_version: 1,
    published: null,
    content: {
      spec: stepSuite(1).spec,
      ui: {
        columns: [
          [
            { key: 'field', type: 'text' },
            { key: 'min_length', type: 'int' },
          ],
          [{ key: 'input', type: 'text' }],
        ],
      },
    },
  }
  const incompatible = previewRegressionCollection({
    candidate,
    target: { kind: 'existing', draft: stepsDraft },
  })
  assert.equal(incompatible.status, 'incompatible')
  assert.equal(incompatible.canCommit, false)
  assert.equal(incompatible.nextContent, null)
  assert.equal(incompatible.createPayload, null)
  assert.equal(incompatible.updatePayload, null)
  assert.ok(incompatible.incompatibility.includes('执行方式不兼容'))
  assert.ok(incompatible.incompatibility.includes('另建草稿'))

  const explorationFrozen = {
    ...stepSuite(1),
    source: { exploration_id: 'exp_origin', review_id: 'rev_confirmed' },
  }
  const explorationCandidate = buildRegressionCandidate({
    frozen: explorationFrozen,
    origin,
  })
  assert.equal(explorationCandidate.explorationLink, '/explorations/exp_origin')
  for (const target of [{ kind: 'new' }, { kind: 'existing', draft: stepsDraft }]) {
    const blocked = previewRegressionCollection({
      candidate: explorationCandidate,
      target,
    })
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.canCommit, false)
    assert.equal(blocked.nextContent, null)
    assert.equal(blocked.explorationLink, '/explorations/exp_origin')
    assert.match(blocked.retestLink, /suiteVersion=1/)
    assert.match(blocked.blockedReason ?? '', /探索复核/)
    assert.match(blocked.blockedReason ?? '', /不能.*复制/)
  }
})

function literalRowSuite() {
  return {
    id: 'suite-literal-row',
    version: 1,
    created_ms: 1_760_000_000_000,
    source: null,
    spec: {
      name: '字面量 row 文本回归',
      goal: '核对字面量 row. 文本不新增样例列',
      execution_binding: 'steps',
      cases: [
        {
          id: 'text-case',
          name: '文本检查',
          rows: [{ id: 'target', values: { input: 'hello' } }],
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
              args: { text: 'row.attention' },
              timeout_ms: 10000,
            },
          ],
          checks: [
            { id: 'present', actual: 'facts.inspect.present', op: 'eq', expected: true, block: true },
            { id: 'read_text', actual: 'facts.read.text', op: 'eq', expected: 'row.note', block: true },
          ],
        },
      ],
    },
  }
}

test('步骤字面量中的 row. 文本不当作样例引用新增列，仅识别对象引用与 when.path', () => {
  const frozen = literalRowSuite()
  const literalOrigin = {
    ...origin,
    suite_id: 'suite-literal-row',
    case_id: 'text-case',
    row_id: 'target',
    check_id: 'present',
    suite_version: 1,
  }
  const candidate = buildRegressionCandidate({ frozen, origin: literalOrigin })
  assert.deepEqual(candidate.columns, [{ key: 'input', type: 'text' }])
  assert.deepEqual(candidate.caseDef.rows, [{ id: 'target', values: { input: 'hello' } }])
  const preview = previewRegressionCollection({ candidate, target: { kind: 'new' } })
  assert.equal(preview.status, 'collectable')
  const state = editorStateFromDraftContent(preview.nextContent)
  assert.deepEqual(validateSuiteEditor(state).issues, [])
  assert.deepEqual(editorStateToDraftContent(state).ui.columns, [[{ key: 'input', type: 'text' }]])

  const refSuite = structuredClone(frozen)
  refSuite.spec.cases[0].steps = [
    {
      id: 'read',
      uses: 'build.field@1',
      role: 'reader',
      args: { field: 'commit' },
      timeout_ms: 10000,
      when: { path: 'row.condition', equals: 'go' },
    },
    {
      id: 'inspect',
      uses: 'text.inspect@1',
      role: 'reader',
      args: { text: { $: 'row.extra' } },
      timeout_ms: 10000,
    },
  ]
  refSuite.spec.cases[0].checks = [
    { id: 'present', actual: 'facts.inspect.present', op: 'eq', expected: true, block: true },
  ]
  const refCandidate = buildRegressionCandidate({ frozen: refSuite, origin: literalOrigin })
  assert.deepEqual(
    refCandidate.columns
      .map(({ key, type }) => ({ key, type }))
      .sort((left, right) => left.key.localeCompare(right.key)),
    [
      { key: 'condition', type: 'text' },
      { key: 'extra', type: 'text' },
      { key: 'input', type: 'text' },
    ],
  )
})

test('草稿级来源回链在清单编辑往返后保留，且不写入发布定义', () => {
  const candidate = buildRegressionCandidate({ frozen: stepSuite(1), origin })
  const preview = previewRegressionCollection({
    candidate,
    target: { kind: 'new' },
  })
  const state = editorStateFromDraftContent(preview.nextContent)
  assert.deepEqual(readRegressionSources(state.uiMeta), [candidate.sourceLink])
  const edited = { ...state, name: '编辑后的回归定义' }
  const validation = validateSuiteEditor(edited)
  assert.deepEqual(validation.issues, [])
  const content = editorStateToDraftContent(edited)
  assert.equal(content.spec.name, '编辑后的回归定义')
  assert.deepEqual(content.ui.regressionSources, [candidate.sourceLink])
  assert.deepEqual(readRegressionSources(content.ui), [candidate.sourceLink])
  assert.equal('regressionSources' in content.spec, false)
})
