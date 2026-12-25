import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { loadHistorySamples } from '../../runner/lib/history-samples.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { normalizeDraft, validateDiscoveryDraft } from '../src/lib/discovery-draft.ts'
import { serveFrontend } from './serve.mjs'

test('探索外部检查清单校验来源字段类型与逐行期望列', () => {
  const draft = normalizeDraft({
    suiteId: 'suite_external_validation',
    name: '外部检查校验',
    goal: '核对来源字段类型与逐行期望',
    caseId: 'case-1',
    caseName: '外部用例',
    binding: 'external_sources',
    rows: [
      {
        id: 'row-1',
        fields: [
          { key: 'object', type: 'text', value: '订单-甲' },
          { key: 'expected', type: 'int', value: '1' },
          { key: 'label', type: 'text', value: '' },
        ],
      },
      {
        id: 'row-2',
        fields: [
          { key: 'object', type: 'text', value: '订单-乙' },
          { key: 'expected', type: 'int', value: '2' },
        ],
      },
      {
        id: 'row-3',
        fields: [
          { key: 'object', type: 'text', value: '订单-丙' },
          { key: 'expected', type: 'bool', value: 'true' },
          { key: 'label', type: 'text', value: '丙' },
        ],
      },
    ],
    sources: [
      {
        name: 'business',
        fields: [
          { name: 'issued_count', type: 'int' },
          { name: 'title', type: 'str' },
        ],
      },
    ],
    steps: [],
    checks: [
      {
        id: 'literal_type',
        actual: 'facts.business.issued_count',
        op: 'eq',
        expectedMode: 'literal',
        expectedLiteral: '1',
        expectedType: 'text',
        expectedRowKey: '',
        block: true,
      },
      {
        id: 'row_type',
        actual: 'facts.business.issued_count',
        op: 'eq',
        expectedMode: 'row',
        expectedLiteral: '',
        expectedType: 'int',
        expectedRowKey: 'expected',
        block: true,
      },
      {
        id: 'row_text',
        actual: 'facts.business.title',
        op: 'eq',
        expectedMode: 'row',
        expectedLiteral: '',
        expectedType: 'text',
        expectedRowKey: 'label',
        block: true,
      },
      {
        id: 'row_compare',
        actual: 'facts.business.title',
        op: 'gte',
        expectedMode: 'literal',
        expectedLiteral: '1',
        expectedType: 'int',
        expectedRowKey: '',
        block: true,
      },
    ],
  })
  const issues = validateDiscoveryDraft(draft)
  const has = (path, text) =>
    assert.ok(
      issues.some((issue) => issue.path === path && issue.message.includes(text)),
      `缺少 ${path} 上的 ${text}，实际：${JSON.stringify(issues)}`,
    )
  has('cases.0.checks.0.expected', '预期类型不匹配')
  has('cases.0.rows.2.values.expected', '类型不匹配')
  has('cases.0.rows.1.values.label', '缺少期望列')
  has('cases.0.rows.0.values.label', '缺少独立期望值')
  has('cases.0.checks.3.actual', '大小比较只支持整数来源字段')
  has('cases.0.checks.3.expected', '预期类型不匹配')
})

test('探索复核确认资格与保留操作', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'exploration_confirmation' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  async function seedExploration(spec) {
    return await loadHistorySamples({ databaseUrl: platform.databaseUrl, ...spec })
  }
  const listDrafts = async (explorationId) =>
    (await api.request('GET', `/api/v1/suite-drafts?source_exploration_id=${explorationId}`))
      .data
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(15_000)
  const button = (name) => page.getByRole('button', { name, exact: true })

  await t.test('零观测记录说明阻止原因并禁用确认，驳回、要求补证和查看原任务仍可用', async () => {
    const zero = await seedExploration({
      url: root,
      goal: '核对健康检查状态',
      stop_reason: 'MODEL_UNAVAILABLE',
      missing_evidence: ['停止原因: 模型未配置'],
      steps: [],
      create_request: true,
      request_id: 'req_confirm_zero_ux',
    })
    const zeroId = zero.exploration_id
    await page.goto(root + 'explorations/' + zeroId)
    await page.getByText('人工复核', { exact: true }).waitFor()

    await page.getByText(/没有可核对的页面观测/).waitFor()
    assert.ok(await button('确认并生成草稿').isDisabled())
    assert.ok(await button('驳回').isEnabled())
    assert.ok(await button('要求补证').isEnabled())
    assert.equal(
      await page
        .locator('a[href="/explorations/tasks/req_confirm_zero_ux"]')
        .isVisible(),
      true,
    )
    assert.equal(
      await page.getByLabel('复核理由（必填）').getAttribute('aria-invalid'),
      null,
    )

    await button('驳回').click()
    await page.getByText('请填写复核理由后再提交').waitFor()
    assert.equal((await api.getExploration(zeroId)).reviews.length, 0)

    await page.locator('#review-reason').fill('页面没有观测')
    await button('驳回').click()
    await page.getByRole('listitem').filter({ hasText: '页面没有观测' }).waitFor()
    assert.deepEqual(
      (await api.getExploration(zeroId)).reviews.map((item) => item.decision),
      ['REJECTED'],
    )

    await page.locator('#review-reason').fill('请补充页面证据')
    await button('要求补证').click()
    await page.getByRole('listitem').filter({ hasText: '请补充页面证据' }).waitFor()
    assert.deepEqual(
      (await api.getExploration(zeroId)).reviews.map((item) => item.decision),
      ['REJECTED', 'NEEDS_EVIDENCE'],
    )
    assert.ok(await button('确认并生成草稿').isDisabled())
    assert.equal((await listDrafts(zeroId)).total, 0)
  })

  await t.test('确认后首次展示即取到最新确认的动作与独立预期缺口', async () => {
    const seeded = await seedExploration({
      url: root,
      goal: '核对确认后直接取得回放动作',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/selftest',
          observed_at_ms: Date.now(),
          facts: { action: 'open', path: '/selftest' },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'ui',
          step: 2,
          object: '/selftest',
          observed_at_ms: Date.now() + 1,
          facts: {
            action: 'read',
            path: '/selftest',
            target: 'Redis',
            locator: { testid: 'health-redis-status' },
            text: '正常',
          },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
    })
    const seededId = seeded.exploration_id
    await page.goto(root + 'explorations/' + seededId)
    await page.getByText('人工复核', { exact: true }).waitFor()

    let releaseDetail
    const detailGate = new Promise((resolve) => {
      releaseDetail = resolve
    })
    let held = false
    const holdDetail = async (route) => {
      if (route.request().method() !== 'GET' || held) {
        await route.continue()
        return
      }
      held = true
      await detailGate
      await route.continue()
    }
    await page.route(`**/api/v1/explorations/${seededId}`, holdDetail)
    try {
      await page.locator('#review-reason').fill('已核对打开与读取')
      await button('确认并生成草稿').click()
      await page.getByText('读取确认后的可回放动作与草稿…').waitFor()
      assert.equal(await page.getByLabel('测试集名称').count(), 0)
      assert.equal((await listDrafts(seededId)).total, 0)

      releaseDetail()
      await page.getByLabel('测试集名称').waitFor()
      await page.getByText(/open：打开站内路径/).first().waitFor()
      await page.getByText('读取到的实际文字（仅供参考）', { exact: true }).waitFor()
      assert.equal(await page.getByTestId('observed-0').innerText(), '正常')
      await page.getByText(/缺少独立期望值/).first().waitFor()

      await page.getByLabel('测试集名称').fill('回放动作草稿')
      const confirmed = (await api.getExploration(seededId)).reviews.at(-1)
      let draft = null
      for (let attempt = 0; attempt < 50 && !draft; attempt += 1) {
        const result = await listDrafts(seededId)
        draft =
          result.items.find(
            (item) =>
              item.source?.review_id === confirmed.id && item.content.name === '回放动作草稿',
          ) ?? null
        if (!draft) await new Promise((resolve) => setTimeout(resolve, 100))
      }
      assert.ok(draft, '草稿应使用最新确认记录的动作保存')
      assert.equal(draft.source.exploration_id, seededId)
      assert.equal(draft.source.review_id, confirmed.id)
      assert.deepEqual(
        draft.content.steps.map((step) => step.action),
        ['open', 'read'],
      )
      assert.deepEqual(
        draft.content.steps.map((step) => step.id),
        ['open', 'read'],
      )
      assert.equal(draft.content.steps[1].observedText, '正常')
      assert.equal(draft.content.checks[0].actual, 'facts.read.text')
      assert.equal(draft.content.checks[0].expectedLiteral, '')
    } finally {
      releaseDetail()
      await page.unroute(`**/api/v1/explorations/${seededId}`, holdDetail)
    }
  })

  await t.test('可核对页面观测可确认，离开并刷新后决定保留且不自动发布', async () => {
    const allowed = await seedExploration({
      url: root,
      goal: '核对页面标题',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: ['未采集截图'],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: 'page',
          observed_at_ms: Date.now(),
          facts: { title: '见微' },
          attachment_ref: null,
          missing_reason: '未采集截图',
        },
      ],
    })
    const allowedId = allowed.exploration_id
    await page.goto(root + 'explorations/' + allowedId)
    await page.getByText('人工复核', { exact: true }).waitFor()
    assert.ok(await button('确认并生成草稿').isEnabled())
    assert.equal(await page.getByText('暂不能确认发现').count(), 0)

    await page.locator('#review-reason').fill('已核对页面标题')
    await button('确认并生成草稿').click()
    await page.getByLabel('测试集名称').waitFor()
    assert.ok(await page.getByText('已确认发现').first().isVisible())
    assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)

    await page.getByRole('link', { name: '返回探索记录' }).click()
    await page.waitForURL((url) => url.pathname === '/explorations')
    await page.goto(root + 'explorations/' + allowedId)
    await page.getByText('人工复核', { exact: true }).waitFor()
    await page.reload()
    await page.getByText('人工复核', { exact: true }).waitFor()
    const confirmed = await api.getExploration(allowedId)
    assert.deepEqual(
      confirmed.reviews.map((item) => item.decision),
      ['CONFIRMED'],
    )
    await page.getByRole('listitem').filter({ hasText: '已核对页面标题' }).waitFor()
    await page.getByLabel('测试集名称').waitFor()
    assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)
  })

  await t.test('改复核后旧草稿不能发布，过期来源由服务端拒绝', async () => {
    const seeded = await seedExploration({
      url: root,
      goal: '核对改复核后旧草稿拒绝发布',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/selftest',
          observed_at_ms: Date.now(),
          facts: { action: 'open', path: '/selftest' },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'ui',
          step: 2,
          object: '/selftest',
          observed_at_ms: Date.now() + 1,
          facts: {
            action: 'read',
            path: '/selftest',
            target: 'Redis',
            locator: { testid: 'health-redis-status' },
            text: '正常',
          },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
    })
    const seededId = seeded.exploration_id
    await page.goto(root + 'explorations/' + seededId)
    await page.getByText('人工复核', { exact: true }).waitFor()
    await page.locator('#review-reason').fill('确认旧草稿来源')
    await button('确认并生成草稿').click()
    await page.getByLabel('测试集名称').waitFor()
    await page.getByRole('button', { name: '编辑检查项 1', exact: true }).click()
    await page.getByLabel('用例 1 检查项 1 预期值').fill('正常')
    await page.getByLabel('测试集名称').fill('旧来源草稿')
    await page.getByText(/草稿已保存/).waitFor()
    const confirmed = (await api.getExploration(seededId)).reviews.at(-1)
    let draft = null
    for (let attempt = 0; attempt < 50 && !draft; attempt += 1) {
      const result = await listDrafts(seededId)
      draft =
        result.items.find(
          (item) => item.source?.review_id === confirmed.id && item.published === null,
        ) ?? null
      if (!draft) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.ok(draft, '旧来源草稿应已保存')

    const revised = await api.request(
      'POST',
      `/api/v1/explorations/${seededId}/reviews`,
      {
        body: { decision: 'NEEDS_EVIDENCE', reason: '需要重新补充证据' },
        headers: { 'Idempotency-Key': 'exploration-confirmation-stale-review-01' },
        expect: [201],
      },
    )
    assert.equal(revised.data.decision, 'NEEDS_EVIDENCE')
    await page.getByRole('button', { name: '发布测试集版本', exact: true }).click()
    await page.getByText(/只有最新的确认复核/).first().waitFor()
    assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)
    const after = (await api.request('GET', `/api/v1/suite-drafts/${draft.id}`)).data
    assert.equal(after.published, null)
    assert.equal(after.source.review_id, confirmed.id)
  })

  await t.test('从已确认切到要求补证时立即移除旧确认入口，刷新失败也不残留', async () => {
    const seeded = await seedExploration({
      url: root,
      goal: '核对切换补证后的旧入口',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/selftest',
          observed_at_ms: Date.now(),
          facts: { action: 'read', target: 'Redis', text: '正常' },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
      reviews: [{ decision: 'CONFIRMED', reason: '先前确认' }],
    })
    const seededId = seeded.exploration_id
    await page.goto(root + 'explorations/' + seededId)
    await page.getByLabel('测试集名称').waitFor()

    let notifyDetailRequested
    const detailRequested = new Promise((resolve) => {
      notifyDetailRequested = resolve
    })
    let releaseDetail
    const detailGate = new Promise((resolve) => {
      releaseDetail = resolve
    })
    let holdDetails = true
    const pendingHolds = []
    const holdDetail = (route) => {
      if (route.request().method() !== 'GET' || !holdDetails) {
        return route.continue()
      }
      notifyDetailRequested()
      const held = (async () => {
        await detailGate
        try {
          await route.abort('failed')
        } catch {
          // The page or route may already be torn down after a failed assertion.
        }
      })()
      pendingHolds.push(held)
      return held
    }
    await page.route(`**/api/v1/explorations/${seededId}`, holdDetail)
    try {
      await page.locator('#review-reason').fill('请补充截图')
      await button('要求补证').click()
      await detailRequested
      await page.waitForFunction(
        () => document.querySelector('#review-reason')?.value === '',
      )
      assert.equal(await page.getByText('测试集草稿已折叠', { exact: true }).count(), 0)
      assert.equal(await button('继续编辑草稿').count(), 0)
      assert.equal(
        await page
          .locator('span[data-review-status]')
          .filter({ hasText: '当前：已确认发现' })
          .count(),
        0,
      )
      await page
        .locator('span[data-review-status="NEEDS_EVIDENCE"]')
        .filter({ hasText: '当前：需补证' })
        .waitFor()
      releaseDetail()
      await page.getByText(/加载失败/).waitFor()
      assert.equal(await page.getByText('测试集草稿已折叠', { exact: true }).count(), 0)
      assert.equal(await button('继续编辑草稿').count(), 0)
      assert.deepEqual(
        (await api.getExploration(seededId)).reviews.map((item) => item.decision),
        ['CONFIRMED', 'NEEDS_EVIDENCE'],
      )
    } finally {
      holdDetails = false
      releaseDetail()
      await Promise.allSettled(pendingHolds)
      await page.unroute(`**/api/v1/explorations/${seededId}`, holdDetail)
    }
  })

  await t.test('旧响应缺字段仍可提交；遭拒时保留输入且不打开新草稿', async () => {
    const race = await seedExploration({
      url: root,
      goal: '核对提交被拒',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/selftest',
          observed_at_ms: Date.now(),
          facts: { action: 'open', path: '/selftest' },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
    })
    const raceId = race.exploration_id
    const detailRoute = `**/api/v1/explorations/${raceId}`
    const reviewRoute = `**/api/v1/explorations/${raceId}/reviews`
    let failOnce = true
    const stripBlockReason = async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue()
        return
      }
      const response = await route.fetch()
      const body = await response.json()
      delete body.report.confirmation_block_reason
      await route.fulfill({ response, json: body })
    }
    const rejectOnce = async (route) => {
      if (failOnce) {
        failOnce = false
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'REVIEW_EVIDENCE_REQUIRED',
            message: '本次记录没有可核对的页面观测，不能确认为发现；仍可驳回或要求补证。',
            field: null,
            retryable: false,
          }),
        })
        return
      }
      await route.continue()
    }
    await page.route(detailRoute, stripBlockReason)
    await page.route(reviewRoute, rejectOnce)
    try {
      await page.goto(root + 'explorations/' + raceId)
      await page.getByText('人工复核', { exact: true }).waitFor()
      assert.ok(await button('确认并生成草稿').isEnabled())

      await page.locator('#review-reason').fill('核对后确认')
      await button('确认并生成草稿').click()
      await page.getByText(/保存复核失败：本次记录没有可核对的页面观测/).waitFor()
      assert.equal(await page.locator('#review-reason').inputValue(), '核对后确认')
      assert.equal(await page.getByLabel('测试集名称').count(), 0)
      assert.equal((await listDrafts(raceId)).total, 0)

      await page.unroute(reviewRoute, rejectOnce)
      await button('确认并生成草稿').click()
      await page.getByLabel('测试集名称').waitFor()
      assert.deepEqual(
        (await api.getExploration(raceId)).reviews.map((item) => item.decision),
        ['CONFIRMED'],
      )
    } finally {
      await page.unroute(detailRoute, stripBlockReason)
      await page.unroute(reviewRoute, rejectOnce)
    }
  })
})
