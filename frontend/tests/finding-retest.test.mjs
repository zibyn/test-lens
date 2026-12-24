import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'

const SYSTEM_ID = 'retest-app'
const SUITE_ID = 'retest'
const ENVIRONMENT_ID = 'sandbox'

async function waitUntil(check, message, timeoutMs = 30_000) {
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

test('从失败建立问题，完成局部与全量复验并回看旧证据', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'finding_retest',
    worker: true,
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

  await api.createSystem({ id: SYSTEM_ID, name: '复验应用' })
  const v1 = (await api.createBuild(SYSTEM_ID, { build: 'v1' })).data
  const v2 = (await api.createBuild(SYSTEM_ID, { build: 'v2', commit: 'b123456' })).data
  await api.saveSuiteVersion(SUITE_ID, {
    name: '问题复验样例',
    cases: [
      {
        id: 'checks',
        name: '固定样例',
        rows: [
          { id: 'target', values: { field: 'commit', min_length: 7 } },
          { id: 'other', values: { field: 'build', min_length: 99 } },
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
          },
        ],
      },
    ],
  })

  async function startLive({ buildId, selection, key }) {
    const res = await api.request('POST', '/api/v1/runs', {
      body: {
        system_id: SYSTEM_ID,
        build_id: buildId,
        environment_id: ENVIRONMENT_ID,
        suite: { id: SUITE_ID, version: 1 },
        repeats: 2,
        selection,
      },
      headers: { 'Idempotency-Key': key },
      expect: [202],
    })
    const run = res.data
    await waitUntil(
      async () => (await api.getRun(run.id)).state === 'FINISHED',
      '隔离 Worker 未在时限内完成运行',
    )
    return run
  }

  const origin = await startLive({ buildId: v1.id, selection: { kind: 'all' }, key: 'ui-origin-01' })
  const originRunBefore = await api.getRun(origin.id)
  const originGateBefore = await api.getGateDecision(origin.id)
  const originReportBefore = await api.getReport(origin.id, 'analysis')

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  await page.getByRole('row').filter({ hasText: 'target' }).first().click()
  await page.getByRole('button', { name: '建立测试问题' }).first().click()
  await page.getByLabel('测试问题标题', { exact: true }).fill('复验目标行长度失败')
  await page.getByLabel('复核说明', { exact: true }).fill('修复版本上复测目标行')
  await page.getByLabel('负责人（可选）', { exact: true }).fill('研发丙')
  await page.getByRole('button', { name: '保存测试问题' }).click()
  await page.getByText('复验目标行长度失败', { exact: true }).waitFor()
  await page.getByText('待复验', { exact: true }).waitFor()
  await page.getByText('原始失败证据', { exact: true }).waitFor()
  const findingCardText = await page
    .locator('div')
    .filter({ hasText: '原始失败证据' })
    .first()
    .innerText()
  assert.match(findingCardText, /checks\/target#1/)
  assert.match(findingCardText, /被测版本 v1/)
  assert.match(findingCardText, /执行方式 平台执行/)
  assert.match(findingCardText, /重复次数 2 次/)
  assert.match(findingCardText, /研发丙/)
  assert.match(findingCardText, /修复版本上复测目标行/)
  assert.match(findingCardText, /仍需完成的动作/)

  await page.getByRole('link', { name: '预填局部复测（目标样例）' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  const prefillAlertText = await page
    .getByRole('alert')
    .filter({ hasText: '从测试问题预填复测条件' })
    .innerText()
  assert.match(
    prefillAlertText,
    /已保留被测对象、测试集版本、目标样例、执行方式、重复次数与可比执行条件/,
  )
  assert.match(prefillAlertText, /可选用原被测版本或新登记被测版本，提交后自动关联到该测试问题/)
  assert.doesNotMatch(prefillAlertText, /请选择修复构建后提交/)
  await waitUntil(
    async () =>
      (await page.getByLabel('被测对象', { exact: true }).inputValue()) === SYSTEM_ID &&
      (await page.getByLabel('测试集', { exact: true }).inputValue()) === SUITE_ID &&
      (await page.getByLabel('测试集版本', { exact: true }).inputValue()) === '1' &&
      (await page.getByLabel('重复次数（1-10）', { exact: true }).inputValue()) === '2' &&
      (await page.getByRole('checkbox', { name: /target/ }).isChecked()) &&
      !(await page.getByRole('checkbox', { name: /other/ }).isChecked()),
    '局部复测预填未保留原条件与目标行',
  )
  await page.getByLabel('被测版本', { exact: true }).selectOption(v2.id)
  await page.getByRole('button', { name: '开始测试' }).click()
  await page.waitForURL(/\/runs\/run_/)
  const localRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  await waitUntil(
    async () => (await api.getRun(localRunId)).state === 'FINISHED',
    '局部复测运行未完成',
  )

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('复验目标行长度失败', { exact: true }).waitFor()
  await page.getByText('问题复验记录（1）', { exact: true }).waitFor()
  await page.getByText('局部通过，待全量').first().waitFor()
  const localCardText = await page
    .locator('section')
    .filter({ hasText: '问题复验记录（1）' })
    .innerText()
  assert.match(localCardText, /被测版本 v2/)
  assert.match(localCardText, /范围 指定样例/)
  assert.match(localCardText, /重复次数 2 次/)
  await page.getByText(/局部通过，待全量：仍需发起全量复测/).first().waitFor()

  await page.getByRole('link', { name: '预填全量复测' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('重复次数（1-10）', { exact: true }).inputValue(), '2')
  await waitUntil(
    async () => (await page.getByLabel('被测版本', { exact: true }).inputValue()) === v1.id,
    '全量复测预填被测版本未加载',
  )
  await page.getByLabel('被测版本', { exact: true }).selectOption(v2.id)
  await page.getByRole('button', { name: '开始测试' }).click()
  await page.waitForURL(/\/runs\/run_/)
  const fullRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  await waitUntil(
    async () => (await api.getRun(fullRunId)).state === 'FINISHED',
    '全量复测运行未完成',
  )

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('复验目标行长度失败', { exact: true }).waitFor()
  await page.getByText('问题复验记录（2）', { exact: true }).waitFor()
  await page.getByText('目标样例在全量中通过', { exact: true }).first().waitFor()
  await page.getByText('全量发布检查', { exact: true }).first().waitFor()
  await page
    .getByText(/通过 2 \/ 失败 2 \/ 无法判定 0 \/ 关键项阻断 2/)
    .first()
    .waitFor()
  await page.getByText(/单个测试问题解决不等于放行/).first().waitFor()
  const fullCardText = await page
    .locator('section')
    .filter({ hasText: '问题复验记录（2）' })
    .innerText()
  assert.match(fullCardText, /范围 全量测试/)
  assert.match(fullCardText, /局部通过，待全量/)
  assert.match(fullCardText, /目标样例在全量中通过/)

  const later = await startLive({
    buildId: v1.id,
    selection: { kind: 'selected', pairs: [{ case_id: 'checks', row_id: 'target' }] },
    key: 'ui-later-fail-01',
  })
  await page.getByLabel('已创建的复测运行 ID').fill(later.id)
  await page.getByRole('button', { name: '关联运行' }).click()
  await page.getByText('目标样例仍失败', { exact: true }).first().waitFor()
  const laterCardText = await page
    .locator('section')
    .filter({ hasText: '问题复验记录（3）' })
    .innerText()
  assert.match(laterCardText, /目标样例仍失败/)
  assert.match(laterCardText, /目标样例在全量中通过/)
  await page.getByText(/通过 2 \/ 失败 2 \/ 无法判定 0 \/ 关键项阻断 2/).first().waitFor()

  // 从关联的全量运行反查问题，并回看原始证据与旧运行报告不变。
  await page.goto(`${root}runs/${fullRunId}`)
  await page.getByText('测试问题与复验', { exact: true }).waitFor()
  await page.getByText('复验目标行长度失败', { exact: true }).waitFor()
  await page.getByText('原始失败证据', { exact: true }).waitFor()
  await page.getByText('目标样例在全量中通过', { exact: true }).first().waitFor()
  assert.deepEqual(await api.getRun(origin.id), originRunBefore)
  assert.deepEqual(await api.getGateDecision(origin.id), originGateBefore)
  assert.equal(await api.getReport(origin.id, 'analysis'), originReportBefore)
})

test('同一试验的两项失败检查可分别建立问题', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'finding_two_checks',
    worker: true,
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

  await api.createSystem({ id: 'two-config', name: '双失败检查' })
  const build = (await api.createBuild('two-config', { build: 'v1' })).data
  await api.saveSuiteVersion('two-checks', {
    name: '双失败检查样例',
    cases: [
      {
        id: 'sample',
        name: '固定样例',
        rows: [{ id: 'target', values: {} }],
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
            expected: 7,
            block: true,
          },
        ],
      },
    ],
  })

  const run = (
    await api.request('POST', '/api/v1/runs', {
      body: {
        system_id: 'two-config',
        build_id: build.id,
        environment_id: 'sandbox',
        suite: { id: 'two-checks', version: 1 },
        repeats: 1,
        selection: { kind: 'all' },
      },
      headers: { 'Idempotency-Key': 'two-checks-origin' },
      expect: [202],
    })
  ).data
  await waitUntil(
    async () => (await api.getRun(run.id)).state === 'FINISHED',
    '隔离 Worker 未在时限内完成运行',
  )

  await page.goto(`${root}runs/${run.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  await page.getByRole('row').filter({ hasText: 'target' }).first().click()
  const createButtons = page.getByRole('button', { name: '建立测试问题' })
  await createButtons.first().waitFor()
  assert.equal(await createButtons.count(), 2)
  const [firstCheckId, secondCheckId] = ['present', 'length']

  await createButtons.nth(0).click()
  assert.equal(
    await page.getByLabel('测试问题标题', { exact: true }).inputValue(),
    `检查项 ${firstCheckId} 失败`,
  )
  await page.getByLabel('测试问题标题', { exact: true }).fill('第一项失败')
  await page.getByRole('button', { name: '保存测试问题' }).click()
  await page.getByText('第一项失败', { exact: true }).waitFor()

  await createButtons.nth(1).click()
  assert.equal(
    await page.getByLabel('测试问题标题', { exact: true }).inputValue(),
    `检查项 ${secondCheckId} 失败`,
  )
  await page.getByLabel('测试问题标题', { exact: true }).fill('第二项失败')
  await page.getByRole('button', { name: '保存测试问题' }).click()
  await page.getByText('第二项失败', { exact: true }).waitFor()

  const findings = await api.request('GET', `/api/v1/findings?run_id=${run.id}`, {
    expect: [200],
  })
  const checkIds = findings.data.items.map((finding) => finding.origin.check.id).sort()
  assert.deepEqual(checkIds, [firstCheckId, secondCheckId].sort())
})

test('自动关联失败时保留已创建运行并可从原问题手动关联', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'finding_associate_fail',
    worker: true,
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

  await api.createSystem({ id: 'retest-assoc-fail', name: '关联失败应用' })
  const v1 = (await api.createBuild('retest-assoc-fail', { build: 'v1' })).data
  const v2 = (await api.createBuild('retest-assoc-fail', { build: 'v2', commit: 'b123456' })).data
  await api.saveSuiteVersion('retest-assoc-fail', {
    name: '自动关联失败样例',
    cases: [
      {
        id: 'checks',
        name: '固定样例',
        rows: [{ id: 'target', values: { field: 'commit', min_length: 7 } }],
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
          },
        ],
      },
    ],
  })

  const origin = (
    await api.request('POST', '/api/v1/runs', {
      body: {
        system_id: 'retest-assoc-fail',
        build_id: v1.id,
        environment_id: 'sandbox',
        suite: { id: 'retest-assoc-fail', version: 1 },
        repeats: 1,
        selection: { kind: 'all' },
      },
      headers: { 'Idempotency-Key': 'assoc-fail-origin' },
      expect: [202],
    })
  ).data
  await waitUntil(
    async () => (await api.getRun(origin.id)).state === 'FINISHED',
    '隔离 Worker 未在时限内完成运行',
  )

  await page.goto(`${root}runs/${origin.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  await page.getByRole('row').filter({ hasText: 'target' }).first().click()
  await page.getByRole('button', { name: '建立测试问题' }).first().click()
  await page.getByLabel('测试问题标题', { exact: true }).fill('关联失败目标行')
  await page.getByRole('button', { name: '保存测试问题' }).click()
  await page.getByText('关联失败目标行', { exact: true }).waitFor()
  const finding = (
    await api.request('GET', `/api/v1/findings?run_id=${origin.id}`, { expect: [200] })
  ).data.items[0]
  const runsBefore = (
    await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })
  ).data.total

  const retestsPattern = '**/api/v1/findings/*/retests'
  let failedOnce = false
  await page.route(retestsPattern, async (route) => {
    if (route.request().method() === 'POST' && !failedOnce) {
      failedOnce = true
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'INTERNAL_ERROR',
          message: '自动关联暂时失败',
          field: null,
          retryable: true,
        }),
      })
      return
    }
    await route.continue()
  })

  await page.getByRole('link', { name: '预填局部复测（目标样例）' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  await waitUntil(
    async () => (await page.getByLabel('被测版本', { exact: true }).inputValue()) === v1.id,
    '局部复测预填构建未加载',
  )
  await page.getByLabel('被测版本', { exact: true }).selectOption(v2.id)
  await page.getByRole('button', { name: '开始测试' }).click()
  await page.waitForURL(/\/runs\/run_/)
  const retestRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  assert.notEqual(retestRunId, origin.id)

  await page.getByText(/新运行已创建，但自动关联到测试问题失败/).waitFor()
  await page.getByText(retestRunId, { exact: true }).first().waitFor()
  const manualLink = page.getByRole('link', { name: '返回原运行手动关联' })
  await manualLink.waitFor()
  assert.match(await manualLink.getAttribute('href'), new RegExp(`/runs/${origin.id}`))

  const unassociated = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.equal(unassociated.retests.length, 0)
  const runsAfter = (
    await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })
  ).data.total
  assert.equal(runsAfter, runsBefore + 1)
  await waitUntil(
    async () => (await api.getRun(retestRunId)).state === 'FINISHED',
    '关联失败后保留的复测运行未完成',
  )

  await page.unroute(retestsPattern)
  await manualLink.click()
  await page.waitForURL(new RegExp(`/runs/${origin.id}(?:$|[?#])`))
  await page.getByText('关联失败目标行', { exact: true }).waitFor()
  await page.getByLabel('已创建的复测运行 ID').fill(retestRunId)
  await page.getByRole('button', { name: '关联运行' }).click()
  await page.getByText('问题复验记录（1）', { exact: true }).waitFor()
  await page.getByText('局部通过，待全量').first().waitFor()
})
