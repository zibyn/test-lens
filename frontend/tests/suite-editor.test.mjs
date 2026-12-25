import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import onlineSuite from '../../selftest/online-suite.json' with { type: 'json' }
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
  await page.getByLabel('样例 1 业务对象').waitFor()
  const assistantCount = await countControls()
  assert.ok(assistantCount <= 3, `助手默认控件数为 ${assistantCount}，超过 3`)
  await page.getByText('恰好 1 条').first().waitFor()
  await page.getByText('失败时阻断发布检查').first().waitFor()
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
            expected: '',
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
