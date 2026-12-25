import assert from 'node:assert/strict'
import test from 'node:test'
import { parseAssistantOutcomeTemplate } from '../src/lib/assistant-outcome-template.ts'
import {
  buildEvidenceTablePlan,
  convertEvidenceDraft,
  decodeEvidenceRows,
  newObservationDraftRow,
} from '../src/lib/evidence-table.ts'


function setDraftSource(row, sourceName, input) {
  const source = row.sources[sourceName]
  source.status = input.status
  source.step = String(input.step)
  source.observedAt = String(input.observedAt)
  source.windowCompleteness = input.windowCompleteness ?? ''
  source.missingReason = input.missingReason ?? ''
  if (input.object !== undefined) source.object = input.object
  for (const [name, value] of Object.entries(input.fields ?? {})) {
    if (value === null) source.fields[name] = { state: 'missing', value: '' }
    else if (value === undefined) source.fields[name] = { state: 'unset', value: '' }
    else source.fields[name] = { state: 'recorded', value: String(value) }
  }
  return row
}

function genericSpec() {
  return {
    name: '订单提交核对',
    goal: '重试后至多创建一条订单并核对审批状态',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'orders',
        name: '订单与审批记录核对',
        rows: [
          { id: 'order-a', values: { object: '订单-甲' } },
          { id: 'order-b', values: { object: '订单-乙' } },
        ],
        sources: {
          ledger: { issued: 'int', approved: 'bool', note: 'str', ratio: 'number' },
          audit: { ok: 'bool' },
        },
        checks: [
          {
            id: 'at_most_once',
            actual: 'facts.ledger.issued',
            op: 'lte',
            expected: 1,
            block: true,
            depends_on_window: true,
          },
          {
            id: 'approved',
            actual: 'facts.ledger.approved',
            op: 'eq',
            expected: true,
            block: false,
          },
        ],
      },
    ],
  }
}

test('至多一次可表格导入：非模板名称、多条检查项与其他来源字段类型均可填表并转为观测', () => {
  const spec = genericSpec()
  assert.equal(parseAssistantOutcomeTemplate(spec), null, '该定义不是助手模板')

  const plan = buildEvidenceTablePlan({
    spec,
    pairs: [{ case_id: 'orders', row_id: 'order-a' }],
    repeats: 1,
  })
  assert.equal(plan.tableAvailable, true)
  assert.equal(plan.reason, null)
  assert.deepEqual(
    plan.rows.map((row) => [row.caseId, row.rowId, row.rep]),
    [['orders', 'order-a', 1]],
  )

  const row = newObservationDraftRow(plan.rows[0])
  row.sourceId = 'batch-order-a'
  row.sources.audit.status = 'recorded'
  row.sources.audit.step = '2'
  row.sources.audit.observedAt = '1760002000001'
  row.sources.audit.fields.ok = { state: 'recorded', value: 'false' }
  row.sources.ledger.status = 'recorded'
  row.sources.ledger.step = '1'
  row.sources.ledger.observedAt = '1760002000000'
  row.sources.ledger.fields.issued = { state: 'recorded', value: '0' }
  row.sources.ledger.fields.approved = { state: 'recorded', value: 'false' }
  row.sources.ledger.fields.note = { state: 'recorded', value: '未审批' }
  row.sources.ledger.fields.ratio = { state: 'recorded', value: '1.5' }
  row.sources.ledger.windowCompleteness = 'unknown'

  const result = convertEvidenceDraft({ plan, rows: [row] })
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.observations, [
    {
      case_id: 'orders',
      row_id: 'order-a',
      rep: 1,
      source_id: 'batch-order-a',
      evidence: [
        {
          source: 'ledger',
          step: 1,
          object: '订单-甲',
          observed_at_ms: 1760002000000,
          facts: { issued: 0, approved: false, note: '未审批', ratio: 1.5 },
          window_completeness: 'unknown',
        },
        {
          source: 'audit',
          step: 2,
          object: '订单-甲',
          observed_at_ms: 1760002000001,
          facts: { ok: false },
        },
      ],
    },
  ])
  assert.deepEqual(result.preview, {
    planned: 1,
    submitted: 1,
    omitted: 0,
    missingEntries: 0,
    invalidRows: 0,
  })
})

test('跨用例同名样例各重复两次：按用例、样例和重复序号生成行并各自独立转换', () => {
  const spec = {
    name: '跨用例同名校验',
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
          { id: 'at_most', actual: 'facts.ledger.issued', op: 'lte', expected: 1, block: true },
        ],
      },
      {
        id: 'stock',
        name: '库存',
        rows: [{ id: 'same', values: { object: '库存-甲' } }],
        sources: { audit: { ok: 'bool' } },
        checks: [{ id: 'ok', actual: 'facts.audit.ok', op: 'eq', expected: true, block: true }],
      },
    ],
  }
  const plan = buildEvidenceTablePlan({
    spec,
    pairs: [
      { case_id: 'orders', row_id: 'same' },
      { case_id: 'stock', row_id: 'same' },
    ],
    repeats: 2,
  })
  assert.equal(plan.tableAvailable, true)
  assert.deepEqual(
    plan.rows.map((row) => [row.caseId, row.rowId, row.rep]),
    [
      ['orders', 'same', 1],
      ['orders', 'same', 2],
      ['stock', 'same', 1],
      ['stock', 'same', 2],
    ],
  )
  const rows = plan.rows.map((planRow, index) => {
    const draft = newObservationDraftRow(planRow)
    draft.sourceId = `source-${index + 1}`
    for (const source of planRow.sources) {
      const state = draft.sources[source.name]
      state.status = 'recorded'
      state.step = String(index + 1)
      state.observedAt = String(1760003000000 + index)
      for (const field of source.fields) {
        state.fields[field.name] = {
          state: 'recorded',
          value: field.type === 'bool' ? (index % 2 === 0 ? 'false' : 'true') : String(index),
        }
      }
    }
    return draft
  })
  const result = convertEvidenceDraft({ plan, rows })
  assert.deepEqual(result.issues, [])
  assert.deepEqual(
    result.observations.map((observation) => [
      observation.case_id,
      observation.row_id,
      observation.rep,
      observation.source_id,
      observation.evidence.map((entry) => [entry.object, entry.step, entry.observed_at_ms, entry.facts]),
    ]),
    [
      ['orders', 'same', 1, 'source-1', [['订单-甲', 1, 1760003000000, { issued: 0 }]]],
      ['orders', 'same', 2, 'source-2', [['订单-甲', 2, 1760003000001, { issued: 1 }]]],
      ['stock', 'same', 1, 'source-3', [['库存-甲', 3, 1760003000002, { ok: false }]]],
      ['stock', 'same', 2, 'source-4', [['库存-甲', 4, 1760003000003, { ok: true }]]],
    ],
  )
  assert.deepEqual(result.preview, {
    planned: 4,
    submitted: 4,
    omitted: 0,
    missingEntries: 0,
    invalidRows: 0,
  })
})

test('缺证附件与冗余字段无损保护：可表示内容往返一致，不能表示的保留原 JSON 并说明原因', () => {
  const spec = {
    name: '附件与冗余字段核对',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'audit',
        name: '核对业务记录',
        rows: [
          { id: 'order-a', values: { object: '订单-甲' } },
          { id: 'order-b', values: { object: '订单-乙' } },
        ],
        sources: { business: { count: 'int', note: 'str', ratio: 'number', ok: 'bool' } },
        checks: [
          { id: 'count_zero', actual: 'facts.business.count', op: 'eq', expected: 0, block: true },
        ],
      },
    ],
  }
  const plan = buildEvidenceTablePlan({ spec, repeats: 1 })
  const original = [
    {
      case_id: 'audit',
      row_id: 'order-a',
      rep: 1,
      source_id: 'attachment-missing',
      evidence: [
        {
          source: 'business',
          step: 2,
          object: '订单-甲',
          observed_at_ms: 1760004000002,
          facts: { count: 0, note: '', ratio: 0.5, ok: false },
          missing_target: 'attachment',
          missing_reason: '截图不可用',
          window_completeness: 'unknown',
        },
      ],
    },
    {
      case_id: 'audit',
      row_id: 'order-b',
      rep: 1,
      evidence: [
        {
          source: 'business',
          step: 1,
          object: '订单-乙',
          observed_at_ms: 1760004000001,
          facts: { note: '已核验' },
          missing_target: 'fact',
          missing_fact_fields: ['count'],
          missing_reason: '业务记录未返回数量',
          window_completeness: 'incomplete',
        },
      ],
    },
  ]
  const decoded = decodeEvidenceRows({ text: JSON.stringify(original), plan })
  assert.equal(decoded.ok, true)
  if (!decoded.ok) return
  assert.equal(decoded.rows[1].sources.business.fields.ratio.state, 'unset')
  const converted = convertEvidenceDraft({ plan, rows: decoded.rows })
  assert.deepEqual(converted.issues, [])
  assert.deepEqual(converted.observations, original)

  const unsupportedCases = [
    {
      name: '附件引用',
      mutate: (items) => {
        items[0].evidence[0].attachment_ref = 'shot-1'
      },
      reason: /attachment_ref/,
      preserved: (items) => items[0].evidence[0].attachment_ref === 'shot-1',
    },
    {
      name: '未声明事实字段',
      mutate: (items) => {
        items[0].evidence[0].facts.extra = 1
      },
      reason: /extra/,
      preserved: (items) => items[0].evidence[0].facts.extra === 1,
    },
    {
      name: '未声明证据字段',
      mutate: (items) => {
        items[0].evidence[0].verdict = 'PASS'
      },
      reason: /verdict/,
      preserved: (items) => items[0].evidence[0].verdict === 'PASS',
    },
    {
      name: '未声明观测字段',
      mutate: (items) => {
        items[0].caller_verdict = 'PASS'
      },
      reason: /caller_verdict/,
      preserved: (items) => items[0].caller_verdict === 'PASS',
    },
  ]
  for (const item of unsupportedCases) {
    const data = structuredClone(original)
    item.mutate(data)
    const refused = decodeEvidenceRows({ text: JSON.stringify(data), plan })
    assert.equal(refused.ok, false, item.name)
    if (refused.ok) continue
    assert.match(refused.reason, item.reason, item.name)
    assert.equal(item.preserved(data), true, item.name)
  }
})

test('区分零、假、未采集、缺证、附件缺失与部分字段缺失，不提交空观测', () => {
  const spec = {
    name: '缺口区分',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'gaps',
        name: '缺口',
        rows: [
          { id: 'zero', values: { object: '对象-零' } },
          { id: 'partial', values: { object: '对象-部分' } },
          { id: 'missing', values: { object: '对象-缺证' } },
          { id: 'unset', values: { object: '对象-未采集' } },
        ],
        sources: { business: { count: 'int', ok: 'bool', note: 'str' } },
        checks: [
          { id: 'count', actual: 'facts.business.count', op: 'eq', expected: 0, block: true },
        ],
      },
    ],
  }
  const plan = buildEvidenceTablePlan({ spec, repeats: 1 })
  const rows = plan.rows.map((planRow) => {
    const row = newObservationDraftRow(planRow)
    const source = row.sources.business
    if (planRow.rowId === 'zero') {
      row.sourceId = 'zero'
      source.status = 'recorded'
      source.step = '1'
      source.observedAt = '1760005000001'
      source.fields.count = { state: 'recorded', value: '0' }
      source.fields.ok = { state: 'recorded', value: 'false' }
      source.fields.note = { state: 'recorded', value: '' }
    } else if (planRow.rowId === 'partial') {
      row.sourceId = 'partial'
      source.status = 'recorded'
      source.step = '2'
      source.observedAt = '1760005000002'
      source.missingReason = '业务记录未返回数量'
      source.windowCompleteness = 'incomplete'
      source.fields.count = { state: 'missing', value: '' }
      source.fields.ok = { state: 'recorded', value: 'true' }
      source.fields.note = { state: 'unset', value: '' }
    } else if (planRow.rowId === 'missing') {
      row.sourceId = 'missing'
      source.status = 'attachment_missing'
      source.step = '3'
      source.observedAt = '1760005000003'
      source.missingReason = '截图不可用'
      source.fields.count = { state: 'recorded', value: '1' }
    } else {
      row.sourceId = 'not-submitted'
      row.sources.business.object = '对象-未采集（草稿）'
    }
    return row
  })
  const result = convertEvidenceDraft({ plan, rows })
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.observations, [
    {
      case_id: 'gaps',
      row_id: 'zero',
      rep: 1,
      source_id: 'zero',
      evidence: [
        {
          source: 'business',
          step: 1,
          object: '对象-零',
          observed_at_ms: 1760005000001,
          facts: { count: 0, ok: false, note: '' },
        },
      ],
    },
    {
      case_id: 'gaps',
      row_id: 'partial',
      rep: 1,
      source_id: 'partial',
      evidence: [
        {
          source: 'business',
          step: 2,
          object: '对象-部分',
          observed_at_ms: 1760005000002,
          facts: { ok: true },
          missing_reason: '业务记录未返回数量',
          missing_target: 'fact',
          missing_fact_fields: ['count'],
          window_completeness: 'incomplete',
        },
      ],
    },
    {
      case_id: 'gaps',
      row_id: 'missing',
      rep: 1,
      source_id: 'missing',
      evidence: [
        {
          source: 'business',
          step: 3,
          object: '对象-缺证',
          observed_at_ms: 1760005000003,
          facts: { count: 1 },
          missing_reason: '截图不可用',
          missing_target: 'attachment',
        },
      ],
    },
  ])
  assert.deepEqual(result.preview, {
    planned: 4,
    submitted: 3,
    omitted: 1,
    missingEntries: 2,
    invalidRows: 0,
  })
  assert.equal(
    result.observations.some((item) => item.row_id === 'unset'),
    false,
  )
})

test('复杂结构或步骤用例回退 JSON 并说明原因，表格错误定位到用例、样例、重复、来源与字段', () => {
  const stepsSpec = {
    name: '步骤用例',
    execution_binding: 'steps',
    cases: [
      {
        id: 'steps',
        name: '步骤',
        rows: [{ id: 'row', values: { field: 'build' } }],
        steps: [
          {
            id: 'read',
            uses: 'browser.read@1',
            role: 'reader',
            args: { testid: 'status' },
            timeout_ms: 1000,
          },
        ],
        checks: [{ id: 'text', actual: 'facts.read.text', op: 'eq', expected: 'ok', block: true }],
      },
    ],
  }
  const stepsPlan = buildEvidenceTablePlan({ spec: stepsSpec, repeats: 1 })
  assert.equal(stepsPlan.tableAvailable, false)
  assert.match(stepsPlan.reason, /步骤/)
  assert.match(stepsPlan.reason, /JSON/)

  const complexSpec = {
    name: '复杂字段',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'complex',
        name: '复杂',
        rows: [{ id: 'row', values: { object: '对象' } }],
        sources: { audit: { count: 'int', payload: 'json' } },
        checks: [{ id: 'count', actual: 'facts.audit.count', op: 'eq', expected: 1, block: true }],
      },
    ],
  }
  const complexPlan = buildEvidenceTablePlan({ spec: complexSpec, repeats: 1 })
  assert.equal(complexPlan.tableAvailable, false)
  assert.match(complexPlan.reason, /audit\.payload/)
  assert.match(complexPlan.reason, /json/)

  const spec = {
    name: '定位错误',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'locate',
        name: '定位',
        rows: [{ id: 'row-a', values: { object: '对象-甲' } }],
        sources: {
          first: { count: 'int', ok: 'bool', ratio: 'number', note: 'str' },
          second: { ok: 'bool' },
        },
        checks: [
          { id: 'count', actual: 'facts.first.count', op: 'eq', expected: 0, block: true },
        ],
      },
    ],
  }
  const plan = buildEvidenceTablePlan({ spec, repeats: 1 })
  const row = newObservationDraftRow(plan.rows[0])
  row.sources.first.status = 'recorded'
  row.sources.first.step = ''
  row.sources.first.observedAt = '1760006000000'
  row.sources.first.object = '错误对象'
  row.sources.first.fields.count = { state: 'recorded', value: '1.5' }
  row.sources.first.fields.ok = { state: 'recorded', value: 'maybe' }
  row.sources.first.fields.ratio = { state: 'recorded', value: 'Infinity' }
  row.sources.second.status = 'recorded'
  row.sources.second.step = '2'
  row.sources.second.observedAt = ''
  row.sources.second.object = '对象-甲'
  row.sources.second.fields.ok = { state: 'unset', value: '' }

  const result = convertEvidenceDraft({ plan, rows: [row] })
  assert.deepEqual(result.observations, [])
  assert.deepEqual(
    result.issues.map((issue) => [issue.caseId, issue.rowId, issue.rep, issue.source, issue.field]),
    [
      ['locate', 'row-a', 1, 'first', 'step'],
      ['locate', 'row-a', 1, 'first', 'object'],
      ['locate', 'row-a', 1, 'first', 'count'],
      ['locate', 'row-a', 1, 'first', 'ok'],
      ['locate', 'row-a', 1, 'first', 'ratio'],
      ['locate', 'row-a', 1, 'second', 'observed_at_ms'],
      ['locate', 'row-a', 1, 'second', 'ok'],
    ],
  )
  assert.match(
    result.issues.find((issue) => issue.source === 'first' && issue.field === 'object').message,
    /对象-甲/,
  )
  assert.deepEqual(result.preview, {
    planned: 1,
    submitted: 0,
    omitted: 1,
    missingEntries: 0,
    invalidRows: 1,
  })

  const emptyRecorded = newObservationDraftRow(plan.rows[0])
  emptyRecorded.sources.first.status = 'recorded'
  emptyRecorded.sources.first.step = '1'
  emptyRecorded.sources.first.observedAt = '1760006000000'
  const emptyResult = convertEvidenceDraft({ plan, rows: [emptyRecorded] })
  assert.deepEqual(
    emptyResult.issues.map((issue) => [issue.source, issue.field]),
    [['first', 'count']],
  )
  assert.deepEqual(emptyResult.observations, [])
})

test('不同来源分别保留步骤、业务对象、观察时间、窗口与缺证说明', () => {
  const spec = {
    name: '多来源独立字段',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'multi',
        name: '多来源',
        rows: [{ id: 'row', values: { object: '对象-甲' } }],
        sources: { first: { ok: 'bool' }, second: { count: 'int' } },
        checks: [
          { id: 'one', actual: 'facts.first.ok', op: 'eq', expected: true, block: true },
          { id: 'two', actual: 'facts.second.count', op: 'eq', expected: 0, block: false },
        ],
      },
    ],
  }
  const plan = buildEvidenceTablePlan({ spec, repeats: 1 })
  const row = newObservationDraftRow(plan.rows[0])
  setDraftSource(row, 'first', {
    status: 'recorded',
    step: 1,
    observedAt: 1760007100001,
    windowCompleteness: 'complete',
    object: '对象-甲',
    fields: { ok: true },
  })
  setDraftSource(row, 'second', {
    status: 'missing',
    step: 4,
    observedAt: 1760007100004,
    missingReason: '业务记录缺失',
    windowCompleteness: 'incomplete',
    object: '对象-甲',
    fields: { count: null },
  })
  const result = convertEvidenceDraft({ plan, rows: [row] })
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.observations[0].evidence, [
    {
      source: 'first',
      step: 1,
      object: '对象-甲',
      observed_at_ms: 1760007100001,
      facts: { ok: true },
      window_completeness: 'complete',
    },
    {
      source: 'second',
      step: 4,
      object: '对象-甲',
      observed_at_ms: 1760007100004,
      facts: {},
      missing_reason: '业务记录缺失',
      missing_target: 'fact',
      missing_fact_fields: ['count'],
      window_completeness: 'incomplete',
    },
  ])
})

test('JSON 转入表格拒绝重复来源、未声明来源、未声明字段与类型不符，且不裁剪原数据', () => {
  const spec = {
    name: '严格转入',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'strict',
        name: '严格',
        rows: [{ id: 'row', values: { object: '对象-甲' } }],
        sources: { business: { count: 'int', ok: 'bool', ratio: 'number', note: 'str' } },
        checks: [{ id: 'zero', actual: 'facts.business.count', op: 'eq', expected: 0, block: true }],
      },
    ],
  }
  const plan = buildEvidenceTablePlan({ spec, repeats: 1 })
  const base = {
    case_id: 'strict',
    row_id: 'row',
    rep: 1,
    evidence: [
      {
        source: 'business',
        step: 1,
        object: '对象-甲',
        observed_at_ms: 1760007200000,
        facts: { count: 0, ok: false, ratio: 0.25, note: 'ok' },
      },
    ],
  }
  const cases = [
    {
      name: '重复来源',
      data: [{ ...base, evidence: [...base.evidence, { ...base.evidence[0], step: 2 }] }],
      reason: /重复/,
    },
    {
      name: '未声明来源',
      data: [{ ...base, evidence: [{ ...base.evidence[0], source: 'other' }] }],
      reason: /声明的来源/,
    },
    {
      name: '未声明缺失字段',
      data: [
        {
          ...base,
          evidence: [
            {
              ...base.evidence[0],
              facts: {},
              missing_target: 'fact',
              missing_fact_fields: ['extra'],
              missing_reason: '缺失',
            },
          ],
        },
      ],
      reason: /未声明字段/,
    },
    {
      name: '整数类型不符',
      data: [{ ...base, evidence: [{ ...base.evidence[0], facts: { count: '0' } }] }],
      reason: /不是整数/,
    },
    {
      name: '布尔类型不符',
      data: [{ ...base, evidence: [{ ...base.evidence[0], facts: { ok: 1 } }] }],
      reason: /布尔/,
    },
    {
      name: '数值类型不符',
      data: [{ ...base, evidence: [{ ...base.evidence[0], facts: { ratio: '0.5' } }] }],
      reason: /有限数值/,
    },
  ]
  for (const item of cases) {
    const text = JSON.stringify(item.data)
    const result = decodeEvidenceRows({ text, plan })
    assert.equal(result.ok, false, item.name)
    if (result.ok) continue
    assert.match(result.reason, item.reason, item.name)
  }
})
