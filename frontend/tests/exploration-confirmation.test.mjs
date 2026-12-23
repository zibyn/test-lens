import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { loadHistorySamples } from '../../runner/lib/history-samples.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'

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
  page.setDefaultTimeout(5000)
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
    await page.getByText('人工复核').waitFor()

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
    await page.getByText('人工复核').waitFor()
    assert.ok(await button('确认并生成草稿').isEnabled())
    assert.equal(await page.getByText('暂不能确认发现').count(), 0)

    await page.locator('#review-reason').fill('已核对页面标题')
    await button('确认并生成草稿').click()
    await page.getByLabel('测试集 ID').waitFor()
    assert.ok(await page.getByText('已确认').first().isVisible())
    assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)

    await page.getByRole('link', { name: '返回探索记录' }).click()
    await page.waitForURL((url) => url.pathname === '/explorations')
    await page.goto(root + 'explorations/' + allowedId)
    await page.getByText('人工复核').waitFor()
    await page.reload()
    await page.getByText('人工复核').waitFor()
    const confirmed = await api.getExploration(allowedId)
    assert.deepEqual(
      confirmed.reviews.map((item) => item.decision),
      ['CONFIRMED'],
    )
    await page.getByRole('listitem').filter({ hasText: '已核对页面标题' }).waitFor()
    await page.getByLabel('测试集 ID').waitFor()
    assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)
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
      await page.getByText('人工复核').waitFor()
      assert.ok(await button('确认并生成草稿').isEnabled())

      await page.locator('#review-reason').fill('核对后确认')
      await button('确认并生成草稿').click()
      await page.getByText(/保存复核失败：本次记录没有可核对的页面观测/).waitFor()
      assert.equal(await page.locator('#review-reason').inputValue(), '核对后确认')
      assert.equal(await page.getByLabel('测试集 ID').count(), 0)
      assert.equal((await listDrafts(raceId)).total, 0)

      await page.unroute(reviewRoute, rejectOnce)
      await button('确认并生成草稿').click()
      await page.getByLabel('测试集 ID').waitFor()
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
