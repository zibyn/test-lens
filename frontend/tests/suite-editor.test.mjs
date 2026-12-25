import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import onlineSuite from '../../selftest/online-suite.json' with { type: 'json' }
import { checklistSpec, parseChecklistTemplate } from '../src/lib/checklist-template.ts'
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
  await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').waitFor()

  // 参考模板只是起点：切换模板会替换下方用例内容。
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

  await page.getByRole('button', { name: '添加用例' }).click()
  await page.getByLabel('用例 2 名称').fill('第二个用例')
  await page.getByLabel('用例 2 第 1 个样例 input').fill('hello')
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
