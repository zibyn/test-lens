import assert from 'node:assert/strict'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'

test('发布前单条试判：代入值、缺口、未提供观测、迟到响应与结果丢弃', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'suite_preview' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } })
  page.setDefaultTimeout(20_000)
  page.setDefaultNavigationTimeout(20_000)

  await t.test('不完整草稿仍显示缺失输入、取证、预期、下一步与尚未试判', async () => {
    await page.goto(`${root}suites`)
    await page.getByLabel('业务目标', { exact: true }).fill('核对不完整草稿的试判缺口')
    await page.getByRole('button', { name: '从业务目标开始' }).click()
    await page.getByRole('button', { name: '添加外部来源用例' }).click()
    await page.getByText('发布前试判（只检验规则）').waitFor()
    await page.getByText('业务对象（object） 未填写').waitFor()
    await page.getByText('缺失取证：还没有声明外部来源或执行步骤').waitFor()
    await page.getByText('缺失预期：还没有检查项').waitFor()
    await page.getByText('至少需要一个外部事实来源').first().waitFor()
    await page.getByText('下一步', { exact: true }).waitFor()
    await page.getByText('尚未试判：尚未提供观测，请先填写一条已有观测。').waitFor()
    await page.getByRole('button', { name: /填写已有观测 用例 1/ }).click()
    assert.ok(
      await page.getByRole('button', { name: /试判这一条 用例 1/ }).isDisabled(),
      '缺少取证与预期时不应提交试判',
    )
    assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)
    assert.equal((await api.request('GET', '/api/v1/runs')).data.total, 0)
  })

  await t.test('外部来源单条表格试判只检验规则，修改观测或样例立即丢弃结果', async () => {
    await page.goto(`${root}suites`)
    await page.getByRole('radio', { name: '助手重试后只创建一次', exact: true }).click()
    const objectInput = page.getByLabel('用例 1 第 1 个样例 业务对象')
    await objectInput.waitFor()
    await objectInput.fill('研究任务-甲')
    await page.getByText('发布前试判（只检验规则）').waitFor()
    await page.getByText(/assistant：.*助手是否声称创建/).first().waitFor()
    await page.getByText(/business：.*后台创建数量/).first().waitFor()
    await page.getByText(/facts\.business\.issued_count/).first().waitFor()
    await page.getByText(/等于 1/).first().waitFor()
    await page.getByText('尚未试判：尚未提供观测，请先填写一条已有观测。').waitFor()
    await page.getByRole('button', { name: /填写已有观测 用例 1 样例 sample-1/ }).click()

    const base = '用例 assistant-outcomes 样例 sample-1 第 1 次'
    await page.getByLabel(`${base} 助手记录`).selectOption('recorded')
    await page.getByLabel(`${base} 助手步骤`).fill('1')
    await page.getByLabel(`${base} 助手观察时间`).fill('1760000000000')
    await page.getByLabel(`${base} 助手答复`).selectOption('recorded:true')
    await page.getByLabel(`${base} 助手证据对象`).fill('研究任务-甲')
    await page.getByLabel(`${base} 业务记录`).selectOption('recorded')
    await page.getByLabel(`${base} 业务步骤`).fill('2')
    await page.getByLabel(`${base} 业务观察时间`).fill('1760000000001')
    await page.getByLabel(`${base} 业务创建数量`).fill('1')
    await page.getByLabel(`${base} 业务观察窗口`).selectOption('complete')
    await page.getByLabel(`${base} 业务证据对象`).fill('研究任务-甲')
    await page.getByLabel(`${base} 来源编号`).fill('obs-preview-1')

    await page.getByRole('button', { name: /试判这一条 用例 1 样例 sample-1/ }).click()
    const result = page.locator('section[aria-label="试判结果"]')
    await result.waitFor()
    await result.getByText('试判结论：').first().waitFor()
    assert.match(await result.innerText(), /通过/)
    const row = result.locator('tr').filter({ hasText: 'created_once' })
    const rowText = await row.innerText()
    assert.match(rowText, /1/)
    assert.match(rowText, /通过/)
    assert.match(await result.innerText(), /不产生正式版本、运行、问题、报告或发布检查/)
    assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)
    assert.equal((await api.request('GET', '/api/v1/runs')).data.total, 0)
    const drafts = (await api.request('GET', '/api/v1/suite-drafts')).data.items
    const previewDraft = drafts.find(
      (item) => item.kind === 'manual' && item.content.spec.cases[0]?.id === 'assistant-outcomes',
    )
    assert.ok(previewDraft)
    assert.equal(previewDraft.published, null)
    assert.equal(previewDraft.content.spec.cases[0].rows[0].values.object, '研究任务-甲')
    assert.equal('verdict' in previewDraft.content, false)

    // Editing the observation immediately drops the old conclusion.
    await page.getByLabel(`${base} 业务创建数量`).fill('2')
    await page.getByText('试判结果').waitFor({ state: 'detached' })
    await page.getByText('尚未试判：已有观测待试判，点击“试判这一条”查看每项判定。').waitFor()

    // A late response from an earlier request must not overwrite the new state.
    let releasePreview
    const previewGate = new Promise((resolve) => {
      releasePreview = resolve
    })
    let held = false
    const pendingHolds = []
    const holdPreview = (route) => {
      if (route.request().method() !== 'POST' || held) return route.continue()
      held = true
      const hold = (async () => {
        await previewGate
        try {
          await route.continue()
        } catch {
          // The page may already be torn down after a failed assertion.
        }
      })()
      pendingHolds.push(hold)
      return hold
    }
    const previewRoute = '**/api/v1/suite-drafts/**/preview'
    await page.route(previewRoute, holdPreview)
    try {
      await page.getByRole('button', { name: /试判这一条 用例 1 样例 sample-1/ }).click()
      await page.getByText('试判中…').first().waitFor()
      await page.getByLabel(`${base} 业务创建数量`).fill('0')
      await page.getByText('尚未试判：已有观测待试判，点击“试判这一条”查看每项判定。').waitFor()
      releasePreview()
      await Promise.allSettled(pendingHolds)
      await page.waitForTimeout(400)
      assert.equal(await page.locator('section[aria-label="试判结果"]').count(), 0)
      await page.getByText('尚未试判：已有观测待试判，点击“试判这一条”查看每项判定。').waitFor()
    } finally {
      releasePreview()
      await Promise.allSettled(pendingHolds)
      await page.unroute(previewRoute, holdPreview)
    }

    await page.getByRole('button', { name: /试判这一条 用例 1 样例 sample-1/ }).click()
    await result.waitFor()
    assert.match(await result.innerText(), /失败/)
    await result.getByText('断言不成立（ASSERTION_FAILED）').waitFor()

    // Switching samples discards the previous sample conclusion.
    await page.getByRole('button', { name: '为用例 1 添加样例' }).click()
    await page.locator('section[aria-label*="发布前试判"]').getByText(/选中样例 sample-2/).waitFor()
    assert.equal(await page.locator('section[aria-label="试判结果"]').count(), 0)
    await page.getByText('尚未试判：尚未提供观测，请先填写一条已有观测。').waitFor()
    assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)
    assert.equal((await api.request('GET', '/api/v1/runs')).data.total, 0)
  })

  await t.test('步骤来源用 source_id 与 facts 录入并按代入预期试判', async () => {
    await page.goto(`${root}suites`)
    await page.getByRole('radio', { name: '按编号找回已登记被测版本', exact: true }).click()
    await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').waitFor()
    await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').fill('sample-system')
    await page.getByLabel('用例 1 第 1 个样例 被测版本 ID').fill('bld_sample')
    await page.getByLabel('用例 1 第 1 个样例 期望版本号').fill('v1')
    await page.getByText(/v1（来自样例字段 期望版本号）/).first().waitFor()
    await page.getByText('尚未试判：尚未提供观测，请先填写一条已有观测。').waitFor()
    await page.getByRole('button', { name: /填写已有观测 用例 1 样例 sample-1/ }).click()
    const observation = page.getByLabel('试判观测 JSON')
    await observation.fill(
      '{"source_id":"collected-1","facts":{"lookup":{"found":true,"build":"v1","query":{}}}}',
    )
    await page.getByRole('button', { name: /试判这一条 用例 1 样例 sample-1/ }).click()
    const result = page.locator('section[aria-label="试判结果"]')
    await result.waitFor()
    assert.match(await result.innerText(), /通过/)
    const buildRow = result.locator('tr').filter({ hasText: 'build_matches' })
    assert.match(await buildRow.innerText(), /v1/)
    assert.match(await buildRow.innerText(), /通过/)

    // Editing the draft also drops the old conclusion immediately.
    await page.getByLabel('用例 1 第 1 个样例 期望版本号').fill('v2')
    await page.locator('section[aria-label="试判结果"]').waitFor({ state: 'detached' })
    await page.getByText('尚未试判：已有观测待试判，点击“试判这一条”查看每项判定。').waitFor()
    assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)
    assert.equal((await api.request('GET', '/api/v1/runs')).data.total, 0)
  })
})
