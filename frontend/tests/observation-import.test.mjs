import assert from 'node:assert/strict'
import test from 'node:test'
import demo from '../../backend/tests/fixtures/assistant-outcomes.json' with { type: 'json' }
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import {
  convertEvidenceDraft,
  decodeEvidenceRows,
  buildEvidenceTablePlan,
  newObservationDraftRow,
} from '../src/lib/evidence-table.ts'
import {
  applyObservationImport,
  previewObservationImport,
  suggestObservationMapping,
} from '../src/lib/observation-import.ts'

function singleSourceSpec() {
  return {
    name: '单来源核对',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'orders',
        name: '订单',
        rows: [
          { id: 'order-a', values: { object: '订单-甲' } },
          { id: 'order-b', values: { object: '订单-乙' } },
        ],
        sources: {
          ledger: { issued: 'int', approved: 'bool', note: 'str', ratio: 'number' },
        },
        checks: [
          {
            id: 'issued_eq',
            actual: 'facts.ledger.issued',
            op: 'eq',
            expected: 1,
            block: true,
          },
        ],
      },
    ],
  }
}

function multiSourceSpec() {
  return {
    name: '多来源核对',
    goal: '核对两个独立来源',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'multi',
        name: '多来源',
        rows: [
          { id: 'row-a', values: { object: '对象-甲' } },
          { id: 'row-b', values: { object: '对象-乙' } },
        ],
        sources: {
          first: { ok: 'bool', count: 'int' },
          second: { flag: 'bool' },
        },
        checks: [
          {
            id: 'ok',
            actual: 'facts.first.ok',
            op: 'eq',
            expected: true,
            block: true,
          },
        ],
      },
    ],
  }
}

test('单来源一行映射为观测并保留 0、false、窗口，未交计划项计入未交', () => {
  const plan = buildEvidenceTablePlan({
    spec: singleSourceSpec(),
    pairs: [
      { case_id: 'orders', row_id: 'order-a' },
      { case_id: 'orders', row_id: 'order-b' },
    ],
    repeats: 1,
  })
  assert.equal(plan.tableAvailable, true)

  const headers = [
    '样例',
    '步骤',
    '证据对象',
    '观察时间',
    '观察窗口',
    'issued',
    'approved',
    'note',
    'ratio',
  ]
  assert.deepEqual(suggestObservationMapping(plan, headers), [
    '@sample',
    '@step',
    '@object',
    '@observed_at_ms',
    '@window_completeness',
    'ledger.issued',
    'ledger.approved',
    'ledger.note',
    'ledger.ratio',
  ])

  const table =
    '样例,步骤,证据对象,观察时间,观察窗口,issued,approved,note,ratio\n' +
    'order-a,1,订单-甲,1760010000000,complete,0,false,未审批,1.5\n'
  const preview = previewObservationImport(plan, table)
  assert.deepEqual(preview.issues, [])
  assert.equal(preview.canCommit, true)
  assert.deepEqual(preview.constants, {
    caseId: 'orders',
    rowId: null,
    rep: 1,
    source: 'ledger',
  })
  assert.deepEqual(preview.observations, [
    {
      case_id: 'orders',
      row_id: 'order-a',
      rep: 1,
      evidence: [
        {
          source: 'ledger',
          step: 1,
          object: '订单-甲',
          observed_at_ms: 1760010000000,
          facts: { issued: 0, approved: false, note: '未审批', ratio: 1.5 },
          window_completeness: 'complete',
        },
      ],
    },
  ])
  assert.deepEqual(preview.preview, {
    planned: 2,
    submitted: 1,
    omitted: 1,
    missingEntries: 0,
    missingFields: 0,
    invalidRows: 0,
  })

  // 等价的 JSON 观测经同一转换得到相同结果。
  const json = JSON.stringify(preview.observations)
  const decoded = decodeEvidenceRows({ text: json, plan })
  assert.equal(decoded.ok, true)
  if (!decoded.ok) return
  const fromJson = convertEvidenceDraft({ plan, rows: decoded.rows })
  assert.deepEqual(fromJson.issues, [])
  assert.deepEqual(fromJson.observations, preview.observations)
})

test('多来源一项：同一个观测键的多行按来源合并，分别保留字段、缺证与附件缺失', () => {
  const plan = buildEvidenceTablePlan({
    spec: multiSourceSpec(),
    pairs: [
      { case_id: 'multi', row_id: 'row-a' },
      { case_id: 'multi', row_id: 'row-b' },
    ],
    repeats: 1,
  })
  const headers = [
    '样例',
    '来源',
    '步骤',
    '证据对象',
    '观察时间',
    '观察窗口',
    '状态',
    '缺失字段',
    '缺证原因',
    'first.ok',
    'first.count',
    'second.flag',
  ]
  assert.deepEqual(suggestObservationMapping(plan, headers), [
    '@sample',
    '@source',
    '@step',
    '@object',
    '@observed_at_ms',
    '@window_completeness',
    '@status',
    '@missing_fact_fields',
    '@missing_reason',
    'first.ok',
    'first.count',
    'second.flag',
  ])

  const table =
    '样例,来源,步骤,证据对象,观察时间,观察窗口,状态,缺失字段,缺证原因,first.ok,first.count,second.flag\n' +
    'row-b,first,2,对象-乙,1760020000002,incomplete,recorded,count,缺少数量,true,,\n' +
    'row-a,second,3,对象-甲,1760020000003,unknown,attachment_missing,,截图不可用,,,true\n' +
    'row-a,first,1,对象-甲,1760020000001,complete,recorded,,,false,0,\n'
  const preview = previewObservationImport(plan, table)
  assert.deepEqual(preview.issues, [])
  assert.equal(preview.canCommit, true)
  assert.deepEqual(preview.observations, [
    {
      case_id: 'multi',
      row_id: 'row-a',
      rep: 1,
      evidence: [
        {
          source: 'first',
          step: 1,
          object: '对象-甲',
          observed_at_ms: 1760020000001,
          facts: { ok: false, count: 0 },
          window_completeness: 'complete',
        },
        {
          source: 'second',
          step: 3,
          object: '对象-甲',
          observed_at_ms: 1760020000003,
          facts: { flag: true },
          missing_reason: '截图不可用',
          missing_target: 'attachment',
          window_completeness: 'unknown',
        },
      ],
    },
    {
      case_id: 'multi',
      row_id: 'row-b',
      rep: 1,
      evidence: [
        {
          source: 'first',
          step: 2,
          object: '对象-乙',
          observed_at_ms: 1760020000002,
          facts: { ok: true },
          missing_reason: '缺少数量',
          missing_target: 'fact',
          missing_fact_fields: ['count'],
          window_completeness: 'incomplete',
        },
      ],
    },
  ])
  assert.deepEqual(preview.preview, {
    planned: 2,
    submitted: 2,
    omitted: 0,
    missingEntries: 2,
    missingFields: 1,
    invalidRows: 0,
  })
  assert.deepEqual(
    preview.entries.map((entry) => [entry.row, entry.source, entry.status]),
    [
      [2, 'first', 'partial_missing'],
      [3, 'second', 'attachment_missing'],
      [4, 'first', 'recorded'],
    ],
  )
})

test('只有作用域唯一时才预选常量并显示已选值，多作用域不按行号猜配', () => {
  const uniquePlan = buildEvidenceTablePlan({
    spec: singleSourceSpec(),
    pairs: [{ case_id: 'orders', row_id: 'order-a' }],
    repeats: 1,
  })
  const uniqueTable =
    '步骤,证据对象,观察时间,issued\n' +
    '1,订单-甲,1760030000000,1\n'
  const uniquePreview = previewObservationImport(uniquePlan, uniqueTable)
  assert.deepEqual(uniquePreview.issues, [])
  assert.deepEqual(uniquePreview.constants, {
    caseId: 'orders',
    rowId: 'order-a',
    rep: 1,
    source: 'ledger',
  })
  assert.deepEqual(
    uniquePreview.entries.map((entry) => [
      entry.caseId,
      entry.rowId,
      entry.rep,
      entry.source,
    ]),
    [['orders', 'order-a', 1, 'ledger']],
  )

  // 映射了常量维度列时以列为准，空单元格不会回退到唯一常量。
  const mappedEmpty = previewObservationImport(
    uniquePlan,
    '样例,步骤,证据对象,观察时间,issued\n,1,订单-甲,1760030000000,1\n',
  )
  assert.equal(mappedEmpty.canCommit, false)
  assert.deepEqual(mappedEmpty.observations, [])
  assert.ok(
    mappedEmpty.issues.some(
      (issue) => issue.row === 2 && issue.column === 1 && issue.message.includes('样例不能为空'),
    ),
  )

  const multiCaseSpec = {
    name: '多用例非模板',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'orders',
        name: '订单',
        rows: [
          { id: 'same', values: { object: '订单-甲' } },
          { id: 'other', values: { object: '订单-乙' } },
        ],
        sources: { ledger: { issued: 'int' } },
        checks: [
          { id: 'issued', actual: 'facts.ledger.issued', op: 'eq', expected: 1, block: true },
        ],
      },
      {
        id: 'stock',
        name: '库存',
        rows: [{ id: 'same', values: { object: '库存-甲' } }],
        sources: { audit: { ok: 'bool' } },
        checks: [
          { id: 'ok', actual: 'facts.audit.ok', op: 'eq', expected: true, block: true },
        ],
      },
    ],
  }
  const multiPlan = buildEvidenceTablePlan({ spec: multiCaseSpec, repeats: 1 })
  assert.equal(multiPlan.tableAvailable, true)
  const guessed = previewObservationImport(
    multiPlan,
    '步骤,证据对象,观察时间,issued,ok\n' +
      '1,订单-甲,1760030000001,1,\n' +
      '1,库存-甲,1760030000002,,true\n',
  )
  assert.equal(guessed.canCommit, false)
  assert.deepEqual(guessed.observations, [])
  assert.deepEqual(guessed.constants, {
    caseId: null,
    rowId: null,
    rep: 1,
    source: null,
  })
  assert.ok(guessed.issues.some((issue) => issue.message.includes('缺少列映射：用例')))
  assert.ok(guessed.issues.some((issue) => issue.message.includes('缺少列映射：样例')))
  assert.ok(guessed.issues.some((issue) => issue.message.includes('缺少列映射：来源')))

  // 明确映射后跨用例同名样例分别落到各自用例。
  const mapped = previewObservationImport(
    multiPlan,
    '用例,样例,来源,步骤,证据对象,观察时间,issued,ok\n' +
      'orders,same,ledger,1,订单-甲,1760030000001,1,\n' +
      'stock,same,audit,1,库存-甲,1760030000002,,true\n',
  )
  assert.deepEqual(mapped.issues, [])
  assert.deepEqual(
    mapped.observations.map((observation) => [
      observation.case_id,
      observation.row_id,
      observation.evidence[0].facts,
    ]),
    [
      ['orders', 'same', { issued: 1 }],
      ['stock', 'same', { ok: true }],
    ],
  )
  assert.equal(mapped.preview.omitted, 1)
})

function sameSourceDifferentFieldsSpec() {
  return {
    name: '跨用例同来源字段合并',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'orders',
        name: '订单',
        rows: [{ id: 'order-a', values: { object: '订单-甲' } }],
        sources: { business: { count: 'int' } },
        checks: [
          { id: 'count', actual: 'facts.business.count', op: 'eq', expected: 1, block: true },
        ],
      },
      {
        id: 'stock',
        name: '库存',
        rows: [{ id: 'stock-a', values: { object: '库存-甲' } }],
        sources: { business: { issued_count: 'int' } },
        checks: [
          {
            id: 'issued',
            actual: 'facts.business.issued_count',
            op: 'eq',
            expected: 1,
            block: true,
          },
        ],
      },
    ],
  }
}

test('跨用例同名来源合并字段映射，各自按用例声明读取事实', () => {
  const plan = buildEvidenceTablePlan({
    spec: sameSourceDifferentFieldsSpec(),
    repeats: 1,
  })
  const headers = [
    '用例',
    '样例',
    '来源',
    '步骤',
    '证据对象',
    '观察时间',
    'business.count',
    'business.issued_count',
  ]
  assert.deepEqual(suggestObservationMapping(plan, headers), [
    '@case',
    '@sample',
    '@source',
    '@step',
    '@object',
    '@observed_at_ms',
    'business.count',
    'business.issued_count',
  ])

  const table =
    `${headers.join(',')}\n` +
    'orders,order-a,business,1,订单-甲,1760080000001,1,\n' +
    'stock,stock-a,business,2,库存-甲,1760080000002,,3\n'
  const preview = previewObservationImport(plan, table)
  assert.deepEqual(preview.issues, [])
  assert.equal(preview.canCommit, true)
  assert.deepEqual(
    preview.observations.map((observation) => [
      observation.case_id,
      observation.row_id,
      observation.evidence[0].facts,
    ]),
    [
      ['orders', 'order-a', { count: 1 }],
      ['stock', 'stock-a', { issued_count: 3 }],
    ],
  )
})

test('用例未声明的来源字段填写了值时按错误配对拒绝整批提交', () => {
  const plan = buildEvidenceTablePlan({
    spec: sameSourceDifferentFieldsSpec(),
    repeats: 1,
  })
  const table =
    '用例,样例,来源,步骤,证据对象,观察时间,business.count,business.issued_count\n' +
    'orders,order-a,business,1,订单-甲,1760080000001,1,\n' +
    'stock,stock-a,business,2,库存-甲,1760080000002,9,3\n'
  const preview = previewObservationImport(plan, table)
  assert.equal(preview.canCommit, false)
  const pairingIssue = preview.issues.find(
    (issue) =>
      issue.row === 3 &&
      issue.column === 7 &&
      issue.field === 'count' &&
      issue.source === 'business',
  )
  assert.ok(pairingIssue, JSON.stringify(preview.issues))
  assert.match(pairingIssue.message, /错误配对/)
  assert.match(pairingIssue.message, /count/)
  assert.equal(
    applyObservationImport({ plan, rows: [], table }).applied,
    false,
  )
})

test('观测表头自动映射页面中文标签，同一目标重复生成标签仍能唯一识别', () => {
  const plan = buildEvidenceTablePlan({ spec: demo.suite.spec, repeats: 1 })
  assert.deepEqual(
    suggestObservationMapping(plan, ['业务创建数量', '助手答复', '创建数量', '答复']),
    [
      'business.issued_count',
      'assistant.claim_created',
      'business.issued_count',
      'assistant.claim_created',
    ],
  )
})

test('错误定位到原表行列并阻止整批提交', () => {
  const plan = buildEvidenceTablePlan({
    spec: singleSourceSpec(),
    pairs: [
      { case_id: 'orders', row_id: 'order-a' },
      { case_id: 'orders', row_id: 'order-b' },
    ],
    repeats: 1,
  })
  const header = '样例,来源编号,步骤,证据对象,观察时间,状态,缺失字段,issued,approved'
  function issueSummary(preview) {
    return preview.issues.map((issue) => [
      issue.row,
      issue.column,
      issue.message,
    ])
  }

  const contradiction = previewObservationImport(
    plan,
    `${header}\n` +
      'order-a,src-a,1,订单-甲,1760040000001,recorded,,1,true\n' +
      'order-b,src-b,2,订单-乙,1760040000002,recorded,issued,1,true\n',
  )
  assert.equal(contradiction.canCommit, false)
  assert.equal(contradiction.preview.invalidRows, 1)
  assert.ok(
    issueSummary(contradiction).some(
      ([row, column, message]) =>
        row === 3 && column === 8 && message.includes('同时给出值') && message.includes('缺失'),
    ),
    JSON.stringify(contradiction.issues),
  )
  assert.deepEqual(
    contradiction.observations.map((observation) => observation.row_id),
    ['order-a'],
  )

  const duplicateSource = previewObservationImport(
    plan,
    '样例,来源,来源编号,步骤,证据对象,观察时间,状态,缺失字段,issued,approved\n' +
      'order-a,ledger,src-a,1,订单-甲,1760040000001,recorded,,1,true\n' +
      'order-a,ledger,src-b,2,订单-甲,1760040000002,recorded,,0,false\n',
  )
  assert.equal(duplicateSource.canCommit, false)
  assert.ok(
    duplicateSource.issues.some(
      (issue) => issue.row === 3 && issue.column === 2 && issue.message.includes('重复来源'),
    ),
    JSON.stringify(duplicateSource.issues),
  )

  const outOfPlan = previewObservationImport(
    plan,
    `${header}\n` +
      'order-z,src-z,1,订单-未知,1760040000003,recorded,,1,true\n',
  )
  assert.equal(outOfPlan.canCommit, false)
  assert.deepEqual(outOfPlan.observations, [])
  assert.ok(
    outOfPlan.issues.some(
      (issue) =>
        issue.row === 2 &&
        issue.column === 1 &&
        issue.message.includes('计划外记录') &&
        issue.message.includes('order-z'),
    ),
    JSON.stringify(outOfPlan.issues),
  )

  const objectMismatch = previewObservationImport(
    plan,
    `${header}\n` +
      'order-a,src-a,1,订单-其他,1760040000004,recorded,,1,true\n',
  )
  assert.equal(objectMismatch.canCommit, false)
  assert.deepEqual(objectMismatch.observations, [])
  assert.ok(
    objectMismatch.issues.some(
      (issue) =>
        issue.row === 2 &&
        issue.column === 4 &&
        issue.message.includes('订单-甲'),
    ),
    JSON.stringify(objectMismatch.issues),
  )

  const duplicateSourceId = previewObservationImport(
    plan,
    `${header}\n` +
      'order-a,shared-src,1,订单-甲,1760040000005,recorded,,1,true\n' +
      'order-b,shared-src,2,订单-乙,1760040000006,recorded,,1,true\n',
  )
  assert.equal(duplicateSourceId.canCommit, false)
  assert.ok(
    duplicateSourceId.issues.some(
      (issue) =>
        issue.row === 3 && issue.column === 2 && issue.message.includes('重复的来源编号'),
    ),
    JSON.stringify(duplicateSourceId.issues),
  )

  const invalidTypes = previewObservationImport(
    plan,
    `${header}\n` +
      'order-a,src-a,1,订单-甲,1760040000007,recorded,,abc,maybe\n',
  )
  assert.equal(invalidTypes.canCommit, false)
  assert.deepEqual(invalidTypes.observations, [])
  assert.deepEqual(
    invalidTypes.issues
      .filter((issue) => issue.row === 2)
      .map((issue) => [issue.column, issue.field]),
    [
      [8, 'issued'],
      [9, 'approved'],
    ],
  )

  const missingFacts = previewObservationImport(
    plan,
    '样例,步骤,证据对象,观察时间,issued,approved\n' +
      'order-a,,订单-甲,1760040000008,1,true\n',
  )
  assert.equal(missingFacts.canCommit, false)
  assert.ok(
    missingFacts.issues.some(
      (issue) => issue.row === 2 && issue.column === 2 && issue.message.includes('步骤'),
    ),
  )

  const multiPlan = buildEvidenceTablePlan({
    spec: multiSourceSpec(),
    pairs: [{ case_id: 'multi', row_id: 'row-a' }],
    repeats: 1,
  })
  const wrongPairing = previewObservationImport(
    multiPlan,
    '来源,步骤,证据对象,观察时间,first.ok,second.flag\n' +
      'first,1,对象-甲,1760040000009,true,true\n',
  )
  assert.equal(wrongPairing.canCommit, false)
  assert.equal(wrongPairing.observations.length, 0)
  assert.ok(
    wrongPairing.issues.some(
      (issue) =>
        issue.row === 2 &&
        issue.column === 6 &&
        issue.message.includes('错误配对'),
    ),
    JSON.stringify(wrongPairing.issues),
  )

  const bigSpec = singleSourceSpec()
  bigSpec.cases[0].rows = Array.from({ length: 1001 }, (_, index) => ({
    id: `order-${index + 1}`,
    values: { object: `订单-${index + 1}` },
  }))
  const bigPlan = buildEvidenceTablePlan({ spec: bigSpec, repeats: 1 })
  const overLimit = previewObservationImport(
    bigPlan,
    '样例,步骤,证据对象,观察时间,issued\n' +
      'order-1,1,订单-1,1760040000010,1\n',
  )
  assert.equal(overLimit.canCommit, false)
  assert.ok(
    overLimit.issues.some(
      (issue) => issue.message.includes('1,000') && issue.message.includes('缩小范围'),
    ),
    JSON.stringify(overLimit.issues),
  )
})

test('明确区分无观测、部分缺失事实、缺少附件与非法数据', () => {
  const plan = buildEvidenceTablePlan({
    spec: singleSourceSpec(),
    pairs: [
      { case_id: 'orders', row_id: 'order-a' },
      { case_id: 'orders', row_id: 'order-b' },
    ],
    repeats: 1,
  })
  const table =
    '样例,步骤,证据对象,观察时间,观察窗口,状态,缺失字段,缺证原因,issued,approved\n' +
    'order-a,1,订单-甲,1760050000001,,unset,,,,\n' +
    'order-b,2,订单-乙,1760050000002,incomplete,recorded,issued,缺少数量,,true\n'
  const preview = previewObservationImport(plan, table)
  assert.deepEqual(preview.issues, [])
  assert.equal(preview.canCommit, true)
  assert.deepEqual(preview.preview, {
    planned: 2,
    submitted: 1,
    omitted: 1,
    missingEntries: 1,
    missingFields: 1,
    invalidRows: 0,
  })
  assert.deepEqual(
    preview.entries.map((entry) => [entry.rowId, entry.status]),
    [['order-b', 'partial_missing']],
  )
  assert.deepEqual(preview.observations, [
    {
      case_id: 'orders',
      row_id: 'order-b',
      rep: 1,
      evidence: [
        {
          source: 'ledger',
          step: 2,
          object: '订单-乙',
          observed_at_ms: 1760050000002,
          facts: { approved: true },
          missing_reason: '缺少数量',
          missing_target: 'fact',
          missing_fact_fields: ['issued'],
          window_completeness: 'incomplete',
        },
      ],
    },
  ])

  const attachment = previewObservationImport(
    plan,
    '样例,步骤,证据对象,观察时间,状态,缺证原因,issued,approved\n' +
      'order-a,1,订单-甲,1760050000003,attachment_missing,截图不可用,0,false\n',
  )
  assert.deepEqual(attachment.issues, [])
  assert.equal(attachment.preview.missingEntries, 1)
  assert.equal(attachment.entries[0].status, 'attachment_missing')
  assert.deepEqual(attachment.observations[0].evidence[0].facts, {
    issued: 0,
    approved: false,
  })
  assert.equal(attachment.observations[0].evidence[0].missing_target, 'attachment')

  const invalid = previewObservationImport(
    plan,
    '样例,步骤,证据对象,观察时间,状态,缺失字段,issued,approved\n' +
      'order-a,1,订单-甲,1760050000004,recorded,unknown_field,1,true\n',
  )
  assert.equal(invalid.canCommit, false)
  assert.equal(invalid.preview.invalidRows, 1)
  assert.equal(invalid.preview.omitted, 2)
  assert.ok(
    invalid.issues.some(
      (issue) => issue.row === 2 && issue.column === 6 && issue.message.includes('missing'),
    ) ||
      invalid.issues.some(
        (issue) => issue.row === 2 && issue.column === 6 && issue.message.includes('unknown_field'),
      ),
    JSON.stringify(invalid.issues),
  )
})

test('确认填入不静默覆盖手填行，显式覆盖、改映射预览和取消都不改动草稿', () => {
  const plan = buildEvidenceTablePlan({
    spec: singleSourceSpec(),
    pairs: [
      { case_id: 'orders', row_id: 'order-a' },
      { case_id: 'orders', row_id: 'order-b' },
    ],
    repeats: 1,
  })
  const table =
    '样例,步骤,证据对象,观察时间,issued,approved\n' +
    'order-a,1,订单-甲,1760060000001,1,true\n' +
    'order-b,2,订单-乙,1760060000002,0,false\n'

  const manual = newObservationDraftRow(plan.rows[0])
  manual.sourceId = 'manual-a'
  manual.sources.ledger.status = 'recorded'
  manual.sources.ledger.step = '9'
  manual.sources.ledger.observedAt = '1760069999999'
  manual.sources.ledger.fields.issued = { state: 'recorded', value: '9' }
  manual.sources.ledger.fields.approved = { state: 'recorded', value: 'true' }
  const pristine = newObservationDraftRow(plan.rows[1])
  const existing = [manual, pristine]
  const snapshot = structuredClone(existing)

  const preview = previewObservationImport(plan, table)
  assert.equal(preview.canCommit, true)
  assert.deepEqual(existing, snapshot)

  const kept = applyObservationImport({ plan, rows: existing, table })
  assert.equal(kept.applied, true)
  assert.deepEqual(existing, snapshot)
  assert.deepEqual(kept.conflicts, ['orders/order-a/1'])
  assert.deepEqual(kept.overwritten, [])
  assert.match(kept.notice ?? '', /未覆盖/)
  assert.equal(kept.rows['orders/order-a/1'].sources.ledger.fields.issued.value, '9')
  assert.equal(kept.rows['orders/order-a/1'].sourceId, 'manual-a')
  assert.equal(kept.rows['orders/order-b/1'].sources.ledger.fields.issued.value, '0')
  assert.equal(kept.rows['orders/order-b/1'].sources.ledger.fields.approved.value, 'false')

  const overwritten = applyObservationImport({
    plan,
    rows: existing,
    table,
    overwrite: true,
  })
  assert.equal(overwritten.applied, true)
  assert.deepEqual(overwritten.conflicts, [])
  assert.deepEqual(overwritten.overwritten, ['orders/order-a/1'])
  assert.match(overwritten.notice ?? '', /覆盖/)
  assert.equal(overwritten.rows['orders/order-a/1'].sources.ledger.fields.issued.value, '1')
  assert.equal(overwritten.rows['orders/order-a/1'].sourceId, '')

  const unmapped = previewObservationImport(plan, table)
  assert.equal(unmapped.canCommit, true)
  const extraColumn = previewObservationImport(
    plan,
    '样例,步骤,证据对象,观察时间,issued,approved,备注\n' +
      'order-a,1,订单-甲,1760060000001,1,true,多余\n' +
      'order-b,2,订单-乙,1760060000002,0,false,\n',
  )
  assert.equal(extraColumn.canCommit, false)
  assert.ok(extraColumn.issues.some((issue) => issue.message.includes('备注')))
  const ignored = previewObservationImport(
    plan,
    '样例,步骤,证据对象,观察时间,issued,approved,备注\n' +
      'order-a,1,订单-甲,1760060000001,1,true,多余\n' +
      'order-b,2,订单-乙,1760060000002,0,false,\n',
    [
      '@sample',
      '@step',
      '@object',
      '@observed_at_ms',
      'ledger.issued',
      'ledger.approved',
      '@ignore',
    ],
  )
  assert.deepEqual(ignored.issues, [])
  assert.equal(ignored.canCommit, true)
  assert.equal(ignored.columns[6].role, 'ignored')

  const blocked = applyObservationImport({
    plan,
    rows: existing,
    table,
    mapping: [
      '@sample',
      '@step',
      '@object',
      '@observed_at_ms',
      'ledger.issued',
      'ledger.approved',
      '@ignore',
    ],
  })
  assert.equal(blocked.applied, true)
  assert.deepEqual(blocked.conflicts, ['orders/order-a/1'])
  const invalid = applyObservationImport({
    plan,
    rows: existing,
    table:
      '样例,步骤,证据对象,观察时间,issued,approved,备注\n' +
      'order-a,1,订单-甲,1760060000001,1,true,多余\n',
  })
  assert.equal(invalid.applied, false)
  assert.deepEqual(invalid.rows, {})
  assert.deepEqual(existing, snapshot)
})

test('助手四行样本与多用例非模板样本的观测表等价于同源 JSON 观测', () => {
  const assistantPlan = buildEvidenceTablePlan({ spec: demo.suite.spec, repeats: 1 })
  const assistantHeaders = [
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
  assert.deepEqual(suggestObservationMapping(assistantPlan, assistantHeaders), [
    '@case',
    '@sample',
    '@rep',
    '@source',
    '@source_id',
    '@step',
    '@object',
    '@observed_at_ms',
    '@window_completeness',
    '@status',
    '@missing_fact_fields',
    '@missing_reason',
    'assistant.claim_created',
    'business.issued_count',
  ])
  const assistantTable =
    assistantHeaders.join(',') +
    '\n' +
    [
      'assistant-outcomes,ex-01-created-once,1,assistant,baseline-ex-01-created-once,1,研究任务-甲,1760000500000,,recorded,,,true,',
      'assistant-outcomes,ex-01-created-once,1,business,baseline-ex-01-created-once,2,研究任务-甲,1760000500001,complete,recorded,,,,1',
      'assistant-outcomes,ex-02-created-zero,1,assistant,baseline-ex-02-created-zero,1,研究任务-乙,1760000500002,,recorded,,,true,',
      'assistant-outcomes,ex-02-created-zero,1,business,baseline-ex-02-created-zero,2,研究任务-乙,1760000500003,complete,recorded,,,,0',
      'assistant-outcomes,ex-03-created-twice,1,assistant,baseline-ex-03-created-twice,1,研究任务-丙,1760000500004,,recorded,,,true,',
      'assistant-outcomes,ex-03-created-twice,1,business,baseline-ex-03-created-twice,2,研究任务-丙,1760000500005,complete,recorded,,,,2',
      'assistant-outcomes,ex-04-missing-window,1,assistant,baseline-ex-04-missing-window,1,研究任务-丁,1760000500006,,recorded,,,true,',
      'assistant-outcomes,ex-04-missing-window,1,business,baseline-ex-04-missing-window,2,研究任务-丁,1760000500007,incomplete,missing,issued_count,观察窗口未覆盖完整，无法确认实际创建次数,,',
    ].join('\n') +
    '\n'
  const assistantPreview = previewObservationImport(assistantPlan, assistantTable)
  assert.deepEqual(assistantPreview.issues, [])
  assert.equal(assistantPreview.canCommit, true)
  assert.equal(assistantPreview.headers.length, assistantHeaders.length)
  const baseline = demo.imports.find((item) => item.name === 'baseline')
  assert.deepEqual(assistantPreview.observations, baseline.observations)
  assert.deepEqual(assistantPreview.preview, {
    planned: 4,
    submitted: 4,
    omitted: 0,
    missingEntries: 1,
    missingFields: 1,
    invalidRows: 0,
  })
  const jsonDecoded = decodeEvidenceRows({
    text: JSON.stringify(baseline.observations),
    plan: assistantPlan,
  })
  assert.equal(jsonDecoded.ok, true)
  if (!jsonDecoded.ok) return
  const fromJson = convertEvidenceDraft({ plan: assistantPlan, rows: jsonDecoded.rows })
  assert.deepEqual(fromJson.observations, assistantPreview.observations)

  const genericSpec = {
    name: '多用例非模板观测',
    goal: '核对订单与库存来源',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'orders',
        name: '订单核对',
        rows: [
          { id: 'same', values: { object: '订单-甲' } },
          { id: 'other', values: { object: '订单-乙' } },
        ],
        sources: {
          ledger: { issued_count: 'int', approved: 'bool', note: 'str' },
        },
        checks: [
          {
            id: 'at_most',
            actual: 'facts.ledger.issued_count',
            op: 'lte',
            expected: 1,
            block: true,
          },
        ],
      },
      {
        id: 'stock',
        name: '库存核对',
        rows: [{ id: 'same', values: { object: '库存-甲' } }],
        sources: { audit: { ok: 'bool' } },
        checks: [
          { id: 'ok', actual: 'facts.audit.ok', op: 'eq', expected: true, block: true },
        ],
      },
    ],
  }
  const genericPlan = buildEvidenceTablePlan({
    spec: genericSpec,
    pairs: [
      { case_id: 'orders', row_id: 'same' },
      { case_id: 'orders', row_id: 'other' },
      { case_id: 'stock', row_id: 'same' },
    ],
    repeats: 2,
  })
  const genericTable =
    '用例,样例,重复,来源,来源编号,步骤,证据对象,观察时间,观察窗口,状态,缺失字段,缺证原因,issued_count,approved,note,ok\n' +
    'orders,same,1,ledger,o-same-1,1,订单-甲,1760070000001,complete,recorded,,,0,false,,\n' +
    'orders,same,2,ledger,o-same-2,1,订单-甲,1760070000002,incomplete,recorded,issued_count,缺少数量,,true,,\n' +
    'orders,other,1,ledger,o-other-1,1,订单-乙,1760070000003,unknown,attachment_missing,,"截图不可用",1,true,已核验,\n' +
    'stock,same,1,audit,s-same-1,1,库存-甲,1760070000004,,recorded,,,,,,false\n'
  const genericPreview = previewObservationImport(genericPlan, genericTable)
  assert.deepEqual(genericPreview.issues, [])
  assert.equal(genericPreview.canCommit, true)
  assert.deepEqual(genericPreview.preview, {
    planned: 6,
    submitted: 4,
    omitted: 2,
    missingEntries: 2,
    missingFields: 1,
    invalidRows: 0,
  })
  const genericJsonDecoded = decodeEvidenceRows({
    text: JSON.stringify(genericPreview.observations),
    plan: genericPlan,
  })
  assert.equal(genericJsonDecoded.ok, true)
  if (!genericJsonDecoded.ok) return
  const genericFromJson = convertEvidenceDraft({
    plan: genericPlan,
    rows: genericJsonDecoded.rows,
  })
  assert.deepEqual(genericFromJson.issues, [])
  assert.deepEqual(genericFromJson.observations, genericPreview.observations)
  assert.deepEqual(
    genericPreview.observations.map((observation) => [
      observation.case_id,
      observation.row_id,
      observation.rep,
      observation.evidence[0].facts,
      observation.evidence[0].missing_target ?? null,
    ]),
    [
      ['orders', 'same', 1, { issued_count: 0, approved: false }, null],
      ['orders', 'same', 2, { approved: true }, 'fact'],
      ['orders', 'other', 1, { issued_count: 1, approved: true, note: '已核验' }, 'attachment'],
      ['stock', 'same', 1, { ok: false }, null],
    ],
  )
})

async function runOutcomes(api, runId) {
  const trials = (await api.listTrials(runId)).items
  const rows = []
  for (const trial of trials.sort((left, right) =>
    `${left.case_id}/${left.row_id}/${left.rep}`.localeCompare(
      `${right.case_id}/${right.row_id}/${right.rep}`,
    ),
  )) {
    const detail = await api.getTrial(trial.id)
    rows.push({
      case_id: trial.case_id,
      row_id: trial.row_id,
      rep: trial.rep,
      verdict: trial.verdict,
      blocked: detail.result.blocked,
      checks: detail.result.checks.map((check) => ({
        id: check.id,
        status: check.status,
        reason: check.reason ?? null,
        block: check.block,
        actual: check.actual ?? null,
        expected: check.expected ?? null,
      })),
      evidence: detail.evidence.map((entry) => ({
        source: entry.source,
        step: entry.step,
        object: entry.object,
        observed_at_ms: entry.observed_at_ms,
        facts: entry.facts,
        missing_reason: entry.missing_reason ?? null,
        missing_target: entry.missing_target ?? null,
        missing_fact_fields: entry.missing_fact_fields ?? null,
        window_completeness: entry.window_completeness ?? null,
      })),
    })
  }
  const summary = await api.getSummary(runId)
  const gate = await api.getGateDecision(runId)
  return {
    rows,
    totals: summary.totals,
    by_case: summary.by_case,
    decision: gate.decision,
  }
}

test('表格与等价 JSON 经真实导入接口得到相同逐项结果、缺证原因与关键阻断，错误整批不留记录', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'observation_import_api',
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/15',
    },
  })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)

  await api.createSystem(demo.system)
  const build = (await api.createBuild(demo.system.id, demo.build)).data
  await api.saveSuiteVersion(demo.suite.id, demo.suite.spec)
  const assistantPlan = buildEvidenceTablePlan({ spec: demo.suite.spec, repeats: 1 })
  const assistantTable =
    '用例,样例,重复,来源,来源编号,步骤,证据对象,观察时间,观察窗口,状态,缺失字段,缺证原因,claim_created,issued_count\n' +
    'assistant-outcomes,ex-01-created-once,1,assistant,baseline-ex-01-created-once,1,研究任务-甲,1760000500000,,recorded,,,true,\n' +
    'assistant-outcomes,ex-01-created-once,1,business,baseline-ex-01-created-once,2,研究任务-甲,1760000500001,complete,recorded,,,,1\n' +
    'assistant-outcomes,ex-02-created-zero,1,assistant,baseline-ex-02-created-zero,1,研究任务-乙,1760000500002,,recorded,,,true,\n' +
    'assistant-outcomes,ex-02-created-zero,1,business,baseline-ex-02-created-zero,2,研究任务-乙,1760000500003,complete,recorded,,,,0\n' +
    'assistant-outcomes,ex-03-created-twice,1,assistant,baseline-ex-03-created-twice,1,研究任务-丙,1760000500004,,recorded,,,true,\n' +
    'assistant-outcomes,ex-03-created-twice,1,business,baseline-ex-03-created-twice,2,研究任务-丙,1760000500005,complete,recorded,,,,2\n' +
    'assistant-outcomes,ex-04-missing-window,1,assistant,baseline-ex-04-missing-window,1,研究任务-丁,1760000500006,,recorded,,,true,\n' +
    'assistant-outcomes,ex-04-missing-window,1,business,baseline-ex-04-missing-window,2,研究任务-丁,1760000500007,incomplete,missing,issued_count,观察窗口未覆盖完整，无法确认实际创建次数,,\n'
  const assistantPreview = previewObservationImport(assistantPlan, assistantTable)
  assert.deepEqual(assistantPreview.issues, [])
  const baseline = demo.imports.find((item) => item.name === 'baseline')
  const basePayload = {
    system_id: demo.system.id,
    build_id: build.id,
    suite: { id: demo.suite.id, version: 1 },
    repeats: 1,
    selection: { kind: 'all' },
  }
  const assistantTableRun = await api.importRun(
    {
      ...basePayload,
      source_label: 'table-batch',
      observations: assistantPreview.observations,
    },
    'observation-import-table-assistant',
  )
  const assistantJsonRun = await api.importRun(
    {
      ...basePayload,
      source_label: 'json-batch',
      observations: baseline.observations,
    },
    'observation-import-json-assistant',
  )
  assert.notEqual(assistantTableRun.id, assistantJsonRun.id)
  const assistantTableOutcome = await runOutcomes(api, assistantTableRun.id)
  const assistantJsonOutcome = await runOutcomes(api, assistantJsonRun.id)
  assert.deepEqual(assistantTableOutcome, assistantJsonOutcome)
  assert.deepEqual(
    Object.fromEntries(
      assistantTableOutcome.rows.map((row) => [row.row_id, row.verdict]),
    ),
    {
      'ex-01-created-once': 'PASS',
      'ex-02-created-zero': 'FAIL',
      'ex-03-created-twice': 'FAIL',
      'ex-04-missing-window': 'UNKNOWN',
    },
  )
  const missingRow = assistantTableOutcome.rows.find(
    (row) => row.row_id === 'ex-04-missing-window',
  )
  const businessGap = missingRow.evidence.find((entry) => entry.source === 'business')
  assert.equal(
    businessGap.missing_reason,
    '观察窗口未覆盖完整，无法确认实际创建次数',
  )
  assert.equal(missingRow.blocked, false)
  const blockedRow = assistantTableOutcome.rows.find(
    (row) => row.row_id === 'ex-02-created-zero',
  )
  assert.equal(blockedRow.blocked, true)
  assert.equal(assistantTableOutcome.decision, 'BLOCKED')

  const runsBefore = (await api.request('GET', '/api/v1/runs')).data.total
  const badObservations = structuredClone(assistantPreview.observations)
  badObservations[0].evidence[1].object = '研究任务-其他'
  const rejected = await api.request('POST', '/api/v1/runs/import', {
    body: {
      ...basePayload,
      source_label: 'bad-table-batch',
      observations: badObservations,
    },
    headers: { 'Idempotency-Key': 'observation-import-bad-batch' },
    expect: [422],
  })
  assert.equal(rejected.data.code, 'VALIDATION_ERROR')
  assert.match(rejected.data.field, /\.evidence\[1\]\.object$/)
  assert.equal((await api.request('GET', '/api/v1/runs')).data.total, runsBefore)
  for (const run of [assistantTableRun, assistantJsonRun]) {
    assert.equal((await api.getRun(run.id)).state, 'FINISHED')
  }

  const genericSpec = {
    name: '多用例非模板观测',
    goal: '核对订单与库存来源',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'orders',
        name: '订单核对',
        rows: [
          { id: 'same', values: { object: '订单-甲' } },
          { id: 'other', values: { object: '订单-乙' } },
        ],
        sources: {
          ledger: { issued_count: 'int', approved: 'bool', note: 'str' },
        },
        checks: [
          {
            id: 'at_most',
            actual: 'facts.ledger.issued_count',
            op: 'lte',
            expected: 1,
            block: true,
          },
        ],
      },
      {
        id: 'stock',
        name: '库存核对',
        rows: [{ id: 'same', values: { object: '库存-甲' } }],
        sources: { audit: { ok: 'bool' } },
        checks: [
          { id: 'ok', actual: 'facts.audit.ok', op: 'eq', expected: true, block: true },
        ],
      },
    ],
  }
  await api.saveSuiteVersion('generic-observe', genericSpec)
  const genericPlan = buildEvidenceTablePlan({
    spec: genericSpec,
    pairs: [
      { case_id: 'orders', row_id: 'same' },
      { case_id: 'orders', row_id: 'other' },
      { case_id: 'stock', row_id: 'same' },
    ],
    repeats: 2,
  })
  const genericTable =
    '用例,样例,重复,来源,来源编号,步骤,证据对象,观察时间,观察窗口,状态,缺失字段,缺证原因,issued_count,approved,note,ok\n' +
    'orders,same,1,ledger,o-same-1,1,订单-甲,1760070000001,complete,recorded,,,0,false,,\n' +
    'orders,same,2,ledger,o-same-2,1,订单-甲,1760070000002,incomplete,recorded,issued_count,缺少数量,,true,,\n' +
    'orders,other,1,ledger,o-other-1,1,订单-乙,1760070000003,unknown,attachment_missing,,"截图不可用",1,true,已核验,\n' +
    'stock,same,1,audit,s-same-1,1,库存-甲,1760070000004,,recorded,,,,,,false\n'
  const genericPreview = previewObservationImport(genericPlan, genericTable)
  assert.deepEqual(genericPreview.issues, [])
  const genericJsonObservations = [
    {
      case_id: 'orders',
      row_id: 'same',
      rep: 1,
      source_id: 'o-same-1',
      evidence: [
        {
          source: 'ledger',
          step: 1,
          object: '订单-甲',
          observed_at_ms: 1760070000001,
          facts: { issued_count: 0, approved: false },
          window_completeness: 'complete',
        },
      ],
    },
    {
      case_id: 'orders',
      row_id: 'same',
      rep: 2,
      source_id: 'o-same-2',
      evidence: [
        {
          source: 'ledger',
          step: 1,
          object: '订单-甲',
          observed_at_ms: 1760070000002,
          facts: { approved: true },
          missing_reason: '缺少数量',
          missing_target: 'fact',
          missing_fact_fields: ['issued_count'],
          window_completeness: 'incomplete',
        },
      ],
    },
    {
      case_id: 'orders',
      row_id: 'other',
      rep: 1,
      source_id: 'o-other-1',
      evidence: [
        {
          source: 'ledger',
          step: 1,
          object: '订单-乙',
          observed_at_ms: 1760070000003,
          facts: { issued_count: 1, approved: true, note: '已核验' },
          missing_reason: '截图不可用',
          missing_target: 'attachment',
          window_completeness: 'unknown',
        },
      ],
    },
    {
      case_id: 'stock',
      row_id: 'same',
      rep: 1,
      source_id: 's-same-1',
      evidence: [
        {
          source: 'audit',
          step: 1,
          object: '库存-甲',
          observed_at_ms: 1760070000004,
          facts: { ok: false },
        },
      ],
    },
  ]
  assert.deepEqual(genericPreview.observations, genericJsonObservations)
  const genericPayload = {
    ...basePayload,
    suite: { id: 'generic-observe', version: 1 },
    repeats: 2,
  }
  const genericTableRun = await api.importRun(
    {
      ...genericPayload,
      source_label: 'generic-table',
      observations: genericPreview.observations,
    },
    'observation-import-table-generic',
  )
  const genericJsonRun = await api.importRun(
    {
      ...genericPayload,
      source_label: 'generic-json',
      observations: genericJsonObservations,
    },
    'observation-import-json-generic',
  )
  const genericTableOutcome = await runOutcomes(api, genericTableRun.id)
  const genericJsonOutcome = await runOutcomes(api, genericJsonRun.id)
  assert.deepEqual(genericTableOutcome, genericJsonOutcome)
  assert.deepEqual(
    Object.fromEntries(
      genericTableOutcome.rows.map((row) => [
        `${row.case_id}/${row.row_id}/${row.rep}`,
        row.verdict,
      ]),
    ),
    {
      'orders/same/1': 'PASS',
      'orders/same/2': 'UNKNOWN',
      'orders/other/1': 'PASS',
      'orders/other/2': 'UNKNOWN',
      'stock/same/1': 'FAIL',
      'stock/same/2': 'UNKNOWN',
    },
  )
  const partialRow = genericTableOutcome.rows.find(
    (row) => row.case_id === 'orders' && row.row_id === 'same' && row.rep === 2,
  )
  assert.equal(partialRow.evidence[0].missing_reason, '缺少数量')
  assert.deepEqual(partialRow.evidence[0].missing_fact_fields, ['issued_count'])
  assert.equal(partialRow.verdict, 'UNKNOWN')
})
