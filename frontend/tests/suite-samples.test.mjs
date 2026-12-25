import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applySampleImport,
  parseSampleTable,
  previewSampleImport,
  sampleColumnRole,
  suggestSampleMapping,
} from '../src/lib/suite-samples.ts'
import {
  editorStateToDraftContent,
  templateSuiteState,
  validateSuiteEditor,
} from '../src/lib/suite-editor.ts'

test('解析带 BOM 的 CSV 与制表符粘贴：引号、换行、逗号、转义、空单元格和列数不齐不拆行', () => {
  const csv =
    '\uFEFF名称,编号,启用量,备注\r\n' +
    '"任务,甲",00123,0,"第一行\r\n第二行 ""引用"""\r\n' +
    '任务乙,0,false,\r\n' +
    '短行,7\r\n' +
    '多列,8,true,说明,多余\r\n'
  const parsed = parseSampleTable(csv)
  assert.equal(parsed.delimiter, 'comma')
  assert.deepEqual(parsed.headers, ['名称', '编号', '启用量', '备注'])
  assert.deepEqual(parsed.rows, [
    { row: 2, cells: ['任务,甲', '00123', '0', '第一行\n第二行 "引用"'] },
    { row: 3, cells: ['任务乙', '0', 'false', ''] },
    { row: 4, cells: ['短行', '7'] },
    { row: 5, cells: ['多列', '8', 'true', '说明', '多余'] },
  ])
  assert.deepEqual(parsed.issues, [])

  const tsv = parseSampleTable('名称\t编号\t启用量\n"含\t制表""引号"\t00123\tfalse\n')
  assert.equal(tsv.delimiter, 'tab')
  assert.deepEqual(tsv.headers, ['名称', '编号', '启用量'])
  assert.deepEqual(tsv.rows, [
    { row: 2, cells: ['含\t制表"引号', '00123', 'false'] },
  ])
})

function stepsCaseState() {
  return {
    name: '构建查询核对',
    goal: '核对构建记录',
    binding: 'steps',
    cases: [
      {
        id: 'history',
        name: '按编号核对构建历史',
        mode: 'steps',
        columns: [
          { key: 'system_id', type: 'text' },
          { key: 'build_id', type: 'text' },
          { key: 'expected_build', type: 'text' },
        ],
        rows: [
          {
            id: 'sample-1',
            values: { system_id: 's1', build_id: 'b1', expected_build: 'v1' },
          },
        ],
        sources: [],
        steps: [],
        checks: [
          {
            id: 'build_matches',
            actual: 'facts.lookup.build',
            op: 'eq',
            expectedSource: 'row',
            expectedLiteral: '',
            expectedType: 'text',
            expectedRowKey: 'expected_build',
            block: true,
          },
        ],
      },
    ],
  }
}

test('按已有列名和唯一中文标签自动映射，区分输入与独立预期，不把实际输出默认映射为预期', () => {
  const state = stepsCaseState()
  const caseItem = state.cases[0]
  assert.equal(sampleColumnRole(caseItem, 'system_id'), 'input')
  assert.equal(sampleColumnRole(caseItem, 'expected_build'), 'expectation')
  assert.deepEqual(
    suggestSampleMapping(caseItem, [
      'system_id',
      '被测版本 ID',
      '期望版本号',
      '实际版本号',
      '未知列',
      '样例编号',
    ]),
    ['system_id', 'build_id', 'expected_build', '', '', '@id'],
  )
})

test('预览列出将追加的样例与未使用字段且不改草稿，确认后只追加新样例并保留原行、步骤、来源和引用', () => {
  const state = templateSuiteState('catalog-build')
  state.cases[0].rows[0].values = {
    system_id: 's1',
    build_id: 'b1',
    expected_build: 'v1',
  }
  const original = structuredClone(state)
  const text =
    '被测对象 ID,被测版本 ID,期望版本号,备注\n' +
    's2,b2,v2,"含,逗号"\n' +
    's3,b3,v3,"含\t制表"\n'
  const preview = previewSampleImport(state, 0, text, [
    'system_id',
    'build_id',
    'expected_build',
    '@ignore',
  ])
  assert.deepEqual(preview.issues, [])
  assert.equal(preview.canCommit, true)
  assert.deepEqual(
    preview.samples.map((sample) => ({ id: sample.id, values: sample.values })),
    [
      {
        id: 'sample-2',
        values: { system_id: 's2', build_id: 'b2', expected_build: 'v2' },
      },
      {
        id: 'sample-3',
        values: { system_id: 's3', build_id: 'b3', expected_build: 'v3' },
      },
    ],
  )
  assert.deepEqual(preview.unused, [
    { column: 4, header: '备注', values: ['含,逗号', '含\t制表'] },
  ])
  assert.deepEqual(
    preview.columns.map((column) => [column.column, column.header, column.role]),
    [
      [1, '被测对象 ID', 'input'],
      [2, '被测版本 ID', 'input'],
      [3, '期望版本号', 'expectation'],
      [4, '备注', 'ignored'],
    ],
  )
  assert.deepEqual(state, original)

  const result = applySampleImport(state, 0, text, [
    'system_id',
    'build_id',
    'expected_build',
    '@ignore',
  ])
  assert.equal(result.applied, true)
  assert.deepEqual(state, original)
  assert.deepEqual(result.state.cases[0].rows[0], original.cases[0].rows[0])
  assert.deepEqual(result.state.cases[0].rows.slice(1), [
    {
      id: 'sample-2',
      values: { system_id: 's2', build_id: 'b2', expected_build: 'v2' },
    },
    {
      id: 'sample-3',
      values: { system_id: 's3', build_id: 'b3', expected_build: 'v3' },
    },
  ])
  assert.deepEqual(result.state.cases[0].steps, original.cases[0].steps)
  assert.deepEqual(result.state.cases[0].checks, original.cases[0].checks)
  assert.deepEqual(result.state.cases[0].sources, original.cases[0].sources)
  assert.deepEqual(result.state.cases[0].columns, original.cases[0].columns)
  assert.equal(result.state.cases[0].rows.length, 3)
  assert.deepEqual(result.state.name, original.name)
})

function typedCaseState() {
  return {
    name: '带类型的样例',
    goal: '核对类型与整批提交',
    binding: 'steps',
    cases: [
      {
        id: 'case-1',
        name: '类型用例',
        mode: 'steps',
        columns: [
          { key: 'system_id', type: 'text' },
          { key: 'build_id', type: 'text' },
          { key: 'expected_build', type: 'text' },
          { key: 'count', type: 'int' },
          { key: 'enabled', type: 'bool' },
        ],
        rows: [
          {
            id: 'sample-1',
            values: {
              system_id: 's1',
              build_id: 'b1',
              expected_build: 'v1',
              count: '1',
              enabled: 'true',
            },
          },
        ],
        sources: [],
        steps: [],
        checks: [],
      },
    ],
  }
}

test('类型不符与空单元格定位到原行原列，错误整批不写', () => {
  const state = typedCaseState()
  const original = structuredClone(state)
  const text =
    '被测对象 ID,被测版本 ID,期望版本号,count,enabled\n' +
    's2,b2,v2,02,false\n' +
    's3,b3,v3,abc,yes\n' +
    's4,,v4,3,true\n'
  const preview = previewSampleImport(state, 0, text)
  assert.equal(preview.canCommit, false)
  assert.ok(
    preview.issues.some(
      (issue) =>
        issue.row === 3 &&
        issue.column === 4 &&
        issue.header === 'count' &&
        issue.message.includes('整数'),
    ),
  )
  assert.ok(
    preview.issues.some(
      (issue) =>
        issue.row === 3 &&
        issue.column === 5 &&
        issue.header === 'enabled' &&
        issue.message.includes('true 或 false'),
    ),
  )
  assert.ok(
    preview.issues.some(
      (issue) =>
        issue.row === 4 &&
        issue.column === 2 &&
        issue.header === '被测版本 ID' &&
        issue.message.includes('不能为空'),
    ),
  )
  const result = applySampleImport(state, 0, text)
  assert.equal(result.applied, false)
  assert.deepEqual(result.state, original)
  assert.equal(result.state.cases[0].rows.length, 1)
  assert.equal(result.preview.issues.length, preview.issues.length)
  assert.deepEqual(state, original)
})

test('未知列、缺列与重复映射定位并阻止提交，重新映射或忽略后可追加', () => {
  const state = stepsCaseState()
  const original = structuredClone(state)
  const text = '被测对象 ID,被测版本 ID,期望,备注\ns2,b2,v2,说明\n'
  const auto = previewSampleImport(state, 0, text)
  assert.equal(auto.canCommit, false)
  assert.ok(
    auto.issues.some(
      (issue) =>
        issue.column === 3 && issue.header === '期望' && issue.message.includes('未匹配'),
    ),
  )
  assert.ok(
    auto.issues.some(
      (issue) => issue.column === 4 && issue.header === '备注' && issue.message.includes('未匹配'),
    ),
  )
  assert.ok(
    auto.issues.some(
      (issue) => issue.message.includes('缺少列映射') && issue.message.includes('期望版本号'),
    ),
  )
  const blocked = applySampleImport(state, 0, text)
  assert.equal(blocked.applied, false)
  assert.deepEqual(blocked.state, original)

  const mapping = ['system_id', 'build_id', 'expected_build', '@ignore']
  const remapped = previewSampleImport(state, 0, text, mapping)
  assert.deepEqual(remapped.issues, [])
  assert.equal(remapped.canCommit, true)
  assert.deepEqual(remapped.unused, [
    { column: 4, header: '备注', values: ['说明'] },
  ])
  const applied = applySampleImport(state, 0, text, mapping)
  assert.equal(applied.applied, true)
  assert.equal(applied.state.cases[0].rows[1].values.expected_build, 'v2')

  const ambiguous = previewSampleImport(
    state,
    0,
    '被测对象 ID,被测版本 ID,期望版本号,期望版本号\ns2,b2,v2,v2b\n',
  )
  assert.equal(ambiguous.canCommit, false)
  assert.ok(
    ambiguous.issues.some(
      (issue) => issue.column === 3 && issue.message.includes('都映射到'),
    ),
  )
  assert.ok(
    ambiguous.issues.some(
      (issue) => issue.column === 4 && issue.message.includes('都映射到'),
    ),
  )
})

test('重复或非法样例编号定位到行和列并阻止提交；无编号时稳定分配，显式编号保留且不重排旧编号', () => {
  const state = stepsCaseState()
  const duplicateText =
    '样例编号,被测对象 ID,被测版本 ID,期望版本号\n' +
    'sample-1,s2,b2,v2\n' +
    'sample-2,s3,b3,v3\n' +
    'sample-2,s4,b4,v4\n' +
    '9bad,s5,b5,v5\n'
  const duplicate = previewSampleImport(state, 0, duplicateText)
  assert.equal(duplicate.canCommit, false)
  assert.ok(
    duplicate.issues.some(
      (issue) => issue.row === 2 && issue.column === 1 && issue.message.includes('重复'),
    ),
  )
  assert.ok(
    duplicate.issues.some(
      (issue) => issue.row === 4 && issue.column === 1 && issue.message.includes('重复'),
    ),
  )
  assert.ok(
    duplicate.issues.some(
      (issue) =>
        issue.row === 5 && issue.column === 1 && issue.message.includes('格式无效'),
    ),
  )
  assert.equal(applySampleImport(state, 0, duplicateText).applied, false)

  const sparse = structuredClone(state)
  const extra = structuredClone(state.cases[0].rows[0])
  extra.id = 'sample-3'
  extra.values = { system_id: 's3', build_id: 'b3', expected_build: 'v3' }
  sparse.cases[0].rows.push(extra)
  const autoText = '被测对象 ID,被测版本 ID,期望版本号\ns4,b4,v4\ns5,b5,v5\n'
  const auto = applySampleImport(sparse, 0, autoText)
  assert.equal(auto.applied, true)
  assert.deepEqual(
    auto.state.cases[0].rows.map((row) => row.id),
    ['sample-1', 'sample-3', 'sample-2', 'sample-4'],
  )

  const explicitText =
    '样例编号,被测对象 ID,被测版本 ID,期望版本号\n' +
    'custom-a,s6,b6,v6\n' +
    'custom-b,s7,b7,v7\n'
  const explicit = applySampleImport(state, 0, explicitText)
  assert.equal(explicit.applied, true)
  assert.deepEqual(
    explicit.state.cases[0].rows.map((row) => row.id),
    ['sample-1', 'custom-a', 'custom-b'],
  )
  assert.deepEqual(explicit.state.cases[0].rows[1].values, {
    system_id: 's6',
    build_id: 'b6',
    expected_build: 'v6',
  })
})

test('列数不齐定位到原行原列并阻止整批提交', () => {
  const state = stepsCaseState()
  const original = structuredClone(state)
  const shortText = '被测对象 ID,被测版本 ID,期望版本号\ns2,b2\n'
  const short = previewSampleImport(state, 0, shortText)
  assert.equal(short.canCommit, false)
  assert.ok(
    short.issues.some(
      (issue) =>
        issue.row === 2 &&
        issue.column === 3 &&
        issue.message.includes('少于表头'),
    ),
  )
  assert.equal(applySampleImport(state, 0, shortText).applied, false)

  const longText = '被测对象 ID,被测版本 ID,期望版本号\ns2,b2,v2,多余\n'
  const long = previewSampleImport(state, 0, longText)
  assert.equal(long.canCommit, false)
  assert.ok(
    long.issues.some(
      (issue) =>
        issue.row === 2 &&
        issue.column === 4 &&
        issue.message.includes('多于表头'),
    ),
  )
  const blocked = applySampleImport(state, 0, longText)
  assert.equal(blocked.applied, false)
  assert.deepEqual(blocked.state, original)
})

test('超过每个用例 1,000 条样例或草稿 100,000 个 UTF-8 字节上限时整批不写', () => {
  const state = stepsCaseState()
  const many = structuredClone(state)
  many.cases[0].rows = Array.from({ length: 999 }, (_, index) => ({
    id: `sample-${index + 1}`,
    values: { system_id: 's', build_id: 'b', expected_build: 'v' },
  }))
  const one = '被测对象 ID,被测版本 ID,期望版本号\ns2,b2,v2\n'
  assert.equal(previewSampleImport(many, 0, one).canCommit, true)

  const two = '被测对象 ID,被测版本 ID,期望版本号\ns2,b2,v2\ns3,b3,v3\n'
  const exceeded = previewSampleImport(many, 0, two)
  assert.equal(exceeded.canCommit, false)
  assert.ok(
    exceeded.issues.some((issue) => issue.message.includes('1,000')),
  )
  const blocked = applySampleImport(many, 0, two)
  assert.equal(blocked.applied, false)
  assert.equal(blocked.state.cases[0].rows.length, 999)
  assert.deepEqual(blocked.state.cases[0].rows, many.cases[0].rows)

  const largeText =
    '被测对象 ID,被测版本 ID,期望版本号\n' +
    `s2,b2,${'中'.repeat(40000)}\n`
  const oversized = previewSampleImport(state, 0, largeText)
  assert.equal(oversized.canCommit, false)
  assert.ok(
    oversized.issues.some(
      (issue) => issue.message.includes('100,000') && issue.message.includes('UTF-8'),
    ),
  )
  const oversizedBlocked = applySampleImport(state, 0, largeText)
  assert.equal(oversizedBlocked.applied, false)
  assert.equal(oversizedBlocked.state.cases[0].rows.length, 1)
})

test('保留前导零、0 和 false 的原始文本并按列类型写入草稿', () => {
  const state = typedCaseState()
  const text =
    '被测对象 ID,被测版本 ID,期望版本号,count,enabled\n' +
    '00123,0,false,007,false\n'
  const preview = previewSampleImport(state, 0, text)
  assert.deepEqual(preview.issues, [])
  const applied = applySampleImport(state, 0, text)
  assert.equal(applied.applied, true)
  assert.deepEqual(applied.state.cases[0].rows[1].values, {
    system_id: '00123',
    build_id: '0',
    expected_build: 'false',
    count: '007',
    enabled: 'false',
  })
  const draft = editorStateToDraftContent(applied.state)
  assert.deepEqual(draft.spec.cases[0].rows[1].values, {
    system_id: '00123',
    build_id: '0',
    expected_build: 'false',
    count: 7,
    enabled: false,
  })
})

function externalCaseState() {
  return {
    name: '后台创建数量',
    goal: '核对完整观察窗口内的创建数量',
    binding: 'external_sources',
    cases: [
      {
        id: 'orders',
        name: '后台创建记录核对',
        mode: 'external',
        columns: [
          { key: 'object', type: 'text' },
          { key: 'actual', type: 'int' },
        ],
        rows: [
          {
            id: 'sample-1',
            values: { object: '订单-零', actual: '1' },
          },
        ],
        sources: [{ name: 'business', fields: [{ name: 'issued_count', type: 'int' }] }],
        steps: [],
        checks: [
          {
            id: 'created_at_most_once',
            actual: 'facts.business.issued_count',
            op: 'lte',
            expectedSource: 'row',
            expectedLiteral: '',
            expectedType: 'int',
            expectedRowKey: 'actual',
            block: true,
          },
        ],
      },
    ],
  }
}

test('外部来源用例按业务字段导入独立预期并保留 0；实际输出列不默认映射为预期', () => {
  const state = externalCaseState()
  const text = '业务对象,actual\n订单-甲,0\n订单-乙,2\n'
  const auto = previewSampleImport(state, 0, text)
  assert.equal(auto.canCommit, false)
  assert.deepEqual(
    auto.columns.map((column) => column.role),
    ['input', 'unmapped'],
  )
  assert.ok(
    auto.issues.some(
      (issue) => issue.column === 2 && issue.message.includes('未匹配'),
    ),
  )

  const mapping = ['object', 'actual']
  const preview = previewSampleImport(state, 0, text, mapping)
  assert.deepEqual(preview.issues, [])
  assert.deepEqual(
    preview.columns.map((column) => column.role),
    ['input', 'expectation'],
  )
  const applied = applySampleImport(state, 0, text, mapping)
  assert.equal(applied.applied, true)
  assert.deepEqual(
    applied.state.cases[0].rows.slice(1).map((row) => row.values),
    [
      { object: '订单-甲', actual: '0' },
      { object: '订单-乙', actual: '2' },
    ],
  )
  assert.deepEqual(applied.state.cases[0].sources, state.cases[0].sources)
  assert.deepEqual(applied.state.cases[0].checks, state.cases[0].checks)
  const validation = validateSuiteEditor(applied.state)
  assert.deepEqual(validation.issues, [])
  assert.equal(validation.spec.cases[0].checks[0].expected.$, 'row.actual')
  assert.deepEqual(validation.spec.cases[0].rows[1].values, {
    object: '订单-甲',
    actual: 0,
  })
})
