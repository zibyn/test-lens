import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { launchChromium } from '../../runner/lib/browser.js'
import { loadHistorySamples } from '../../runner/lib/history-samples.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'

test('探索请求和复核草稿', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'exploration_ux',
    env: {
      ...process.env,
      BROWSER_TARGETS: '[]',
      HOSTED_BROWSER_ENABLED: 'false',
      EXPLORATION_MODEL_BASE_URL: '',
      EXPLORATION_MODEL_NAME: '',
      EXPLORATION_MODEL_API_KEY: '',
      TEST_LENS_MODEL_COMMAND: '',
      TEST_LENS_WORKER_LOOP: '',
    },
  })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  async function seedExploration(spec) {
    const seeded = await loadHistorySamples({ databaseUrl: platform.databaseUrl, ...spec })
    return seeded.exploration_id
  }
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const button = name => page.getByRole('button', { name, exact: true })
  const saveRequest = button('保存探索请求')
  const download = button('下载探索请求')
  const getRequest = id =>
    api.request('GET', `/api/v1/exploration-requests/${id}`).then(r => r.data)
  async function downloadSaved() {
    const event = page.waitForEvent('download')
    await download.click()
    const downloaded = await event
    const name = downloaded.suggestedFilename()
    const file = JSON.parse(await readFile(await downloaded.path(), 'utf8'))
    return { name, file }
  }
  async function saveFromForm() {
    const responsePromise = page.waitForResponse(
      res =>
        res.request().method() === 'POST' &&
        res.url().endsWith('/api/v1/exploration-requests') &&
        res.ok(),
    )
    await saveRequest.click()
    const response = await responsePromise
    const saved = await response.json()
    await download.waitFor()
    await page.waitForURL(url => url.href.includes(`request=${saved.id}`))
    return saved
  }

  await t.test('拒绝含账号密码的网址，改目标或网址后下载、命令和状态一起失效', async () => {
    await page.goto(root + 'explorations/new')
    await page.getByText(/请勿在链接中附带访问令牌/).waitFor()
    await page.getByLabel('网址').fill('https://user:pass@example.org/systems')
    await page.getByLabel('目标').fill('凭证检查')
    await saveRequest.click()
    await page.getByText(/不能包含账号或密码/).waitFor()
    assert.equal(await page.getByText('已保存，未开始', { exact: true }).count(), 0)
    assert.equal(await download.count(), 0)

    await page.getByLabel('网址').fill(root)
    await page.getByLabel('目标').fill('初始目标')
    await saveRequest.click()
    await download.waitFor()
    assert.ok((await page.getByText('已保存，未开始', { exact: true }).count()) > 0)
    for (const [key, value] of [
      ['目标', '核对名称'],
      ['网址', 'https://example.org/systems'],
    ]) {
      await page.getByLabel(key).fill(value)
      assert.equal(await download.count(), 0)
      assert.equal(await page.getByText('项目侧执行命令').count(), 0)
      assert.equal(await page.getByText('已保存，未开始', { exact: true }).count(), 0)
      await page.getByText(/请重新保存/).waitFor()
      await saveRequest.click()
      await download.waitFor()
    }
    const saved = await downloadSaved()
    const savedId = saved.name.slice('explore-'.length, -'.json'.length)
    assert.match(savedId, /^req_/)
    assert.equal(saved.file.exploration_request_id, savedId)
    assert.equal(saved.file.url, 'https://example.org/systems')
    assert.equal(saved.file.goal, '核对名称')
    assert.deepEqual(saved.file.authorized_origins, ['https://example.org'])
    await page.waitForURL(url => url.href.includes(`request=${savedId}`))
    await page.getByText('查看请求内容').click()
    assert.deepEqual(JSON.parse(await page.locator('details pre').innerText()), saved.file)
    assert.equal((await getRequest(savedId)).result, null)

    await page.reload()
    await download.waitFor()
    await page.getByText('核对名称', { exact: true }).waitFor()
    const reopened = await downloadSaved()
    assert.equal(reopened.file.exploration_request_id, savedId)
  })

  await t.test('请求保存期间编辑也能作废旧结果', async () => {
    await page.goto(root + 'explorations/new')
    await page.getByLabel('网址').fill(root)
    await page.getByLabel('目标').fill('旧目标')
    const started = page.waitForRequest(
      req => req.method() === 'POST' && req.url().endsWith('/api/v1/exploration-requests'),
    )
    const resume = Promise.withResolvers()
    await page.route(
      '**/api/v1/exploration-requests',
      async route => {
        await resume.promise
        await route.continue()
      },
      { times: 1 },
    )
    await saveRequest.click()
    await started
    await page.getByLabel('目标').fill('新目标')
    const finished = page.waitForResponse(
      res =>
        res.request().method() === 'POST' &&
        res.url().endsWith('/api/v1/exploration-requests'),
    )
    resume.resolve()
    await (await finished).finished()
    await page.waitForTimeout(150)
    await page.getByText(/请重新保存/).waitFor()
    assert.equal(await page.getByLabel('目标').inputValue(), '新目标')
    assert.equal(await download.count(), 0)
    assert.equal(await page.getByText('已保存，未开始', { exact: true }).count(), 0)
    assert.ok(!page.url().includes('request='))
  })

  await t.test('保存失败保留输入，同次重试复用幂等键，主动重新提交生成新编号', async () => {
    await page.goto(root + 'explorations/new')
    await page.getByLabel('网址').fill(root)
    await page.getByLabel('目标').fill('保存失败重试')
    const keys = []
    const onRequest = req => {
      if (req.method() === 'POST' && req.url().endsWith('/api/v1/exploration-requests')) {
        keys.push(req.headers()['idempotency-key'])
      }
    }
    page.on('request', onRequest)
    await page.route(
      '**/api/v1/exploration-requests',
      route => {
        if (route.request().method() === 'POST') return route.abort('failed')
        return route.continue()
      },
      { times: 1 },
    )
    await saveRequest.click()
    await page.getByText(/保存探索请求失败/).waitFor()
    assert.equal(await page.getByLabel('网址').inputValue(), root)
    assert.equal(await page.getByLabel('目标').inputValue(), '保存失败重试')
    assert.equal(await page.getByText('已保存，未开始', { exact: true }).count(), 0)
    assert.equal(await download.count(), 0)

    const retryResponse = page.waitForResponse(
      res =>
        res.request().method() === 'POST' &&
        res.url().endsWith('/api/v1/exploration-requests') &&
        res.ok(),
    )
    await saveRequest.click()
    const retried = await (await retryResponse).json()
    await download.waitFor()
    assert.equal(keys.length, 2)
    assert.equal(keys[0], keys[1])

    const resubmitResponse = page.waitForResponse(
      res =>
        res.request().method() === 'POST' &&
        res.url().endsWith('/api/v1/exploration-requests') &&
        res.ok(),
    )
    await saveRequest.click()
    const resubmitted = await (await resubmitResponse).json()
    await download.waitFor()
    assert.equal(keys.length, 3)
    assert.notEqual(keys[2], keys[0])
    assert.notEqual(resubmitted.id, retried.id)
    page.off('request', onRequest)
  })

  await t.test('两个同目标请求按编号各自下载、重开和倒序关联结果', async () => {
    await page.goto(root + 'explorations/new')
    await page.getByLabel('网址').fill(root)
    await page.getByLabel('目标').fill('同一目标')
    const requestA = await saveFromForm()
    const savedA = await downloadSaved()
    assert.equal(savedA.file.exploration_request_id, requestA.id)
    assert.equal(savedA.file.goal, '同一目标')

    const requestB = await saveFromForm()
    assert.notEqual(requestB.id, requestA.id)
    const savedB = await downloadSaved()
    assert.equal(savedB.file.exploration_request_id, requestB.id)
    assert.equal(savedB.file.url, requestA.url)

    await page.reload()
    await download.waitFor()
    const reloadedB = await downloadSaved()
    assert.equal(reloadedB.file.exploration_request_id, requestB.id)
    await page.goto(root + 'explorations/new?request=' + requestA.id)
    await download.waitFor()
    const reopenedA = await downloadSaved()
    assert.equal(reopenedA.file.exploration_request_id, requestA.id)

    // 使用已知脱敏记录经公开接口交付：只验证编号关联与列表/页面展示，不证明真实浏览器执行。
    const recordB = await seedExploration({
      request_id: requestB.id,
      url: requestB.url,
      goal: requestB.goal,
      stop_reason: 'GOAL_REACHED',
      steps: [
        {
          source: 'ui',
          step: 1,
          object: 'systems',
          observed_at_ms: Date.now(),
          facts: { action: 'open', note: '第二个请求的脱敏记录' },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
      missing_evidence: [],
    })
    assert.equal((await getRequest(requestA.id)).result, null)
    assert.equal((await getRequest(requestB.id)).result.id, recordB)

    await page.goto(root + 'explorations/new?request=' + requestA.id)
    await page.getByText('已保存，未开始', { exact: true }).waitFor()
    assert.equal(await page.getByText('已收到结果', { exact: true }).count(), 0)
    await page.goto(root + 'explorations/new?request=' + requestB.id)
    await page.getByText('已收到结果', { exact: true }).first().waitFor()
    assert.equal(
      await page.getByRole('link', { name: '打开探索记录并复核' }).getAttribute('href'),
      `/explorations/${recordB}`,
    )
    await page.getByText('目标到达', { exact: true }).waitFor()
    await page.getByText('待复核', { exact: true }).waitFor()
    await page.getByText(/保存时间：/).waitFor()
    await page.getByText(/收到结果时间：/).waitFor()

    const recordA = await seedExploration({
      request_id: requestA.id,
      url: requestA.url,
      goal: requestA.goal,
      stop_reason: 'GOAL_NOT_REACHED',
      steps: [
        {
          source: 'ui',
          step: 1,
          object: 'systems',
          observed_at_ms: Date.now(),
          facts: { action: 'open', note: '第一个请求的脱敏记录' },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
      missing_evidence: [],
    })
    assert.notEqual(recordA, recordB)
    assert.equal((await getRequest(requestB.id)).result.id, recordB)
    assert.equal((await getRequest(requestA.id)).result.id, recordA)
    await page.reload()
    await page.getByText('已收到结果', { exact: true }).first().waitFor()
    assert.equal(
      await page.getByRole('link', { name: '打开探索记录并复核' }).getAttribute('href'),
      `/explorations/${recordB}`,
    )
    await page.goto(root + 'explorations/new?request=' + requestA.id)
    await page.getByText('已收到结果', { exact: true }).first().waitFor()
    assert.equal(
      await page.getByRole('link', { name: '打开探索记录并复核' }).getAttribute('href'),
      `/explorations/${recordA}`,
    )
  })

  await t.test('请求与已封存记录分组并分别计数，状态可区分', async () => {
    const requestsList = await api
      .request('GET', '/api/v1/exploration-requests?limit=100')
      .then(r => r.data)
    const explorationsList = await api
      .request('GET', '/api/v1/explorations?limit=100')
      .then(r => r.data)
    await page.goto(root + 'explorations')
    await page.getByText('已保存的探索请求', { exact: true }).waitFor()
    await page.getByText('已封存的探索记录', { exact: true }).waitFor()
    await page.getByText(`共 ${requestsList.total} 条保存请求`, { exact: false }).waitFor()
    await page
      .getByText(`共 ${explorationsList.total} 条已封存探索记录`, { exact: false })
      .waitFor()
    const requestTable = page.locator('table').first()
    assert.equal(await requestTable.getByRole('cell').filter({ hasText: '同一目标' }).count(), 2)
    assert.ok((await page.getByText('已收到结果', { exact: true }).count()) >= 2)
    assert.ok((await page.getByText('已保存，未开始', { exact: true }).count()) >= 1)
    assert.ok((await page.getByText('目标到达', { exact: true }).count()) >= 1)
    assert.ok((await page.getByText('未到达目标', { exact: true }).count()) >= 1)
    const firstSameGoalRow = requestTable.getByRole('row').filter({ hasText: '同一目标' }).first()
    await firstSameGoalRow.getByRole('link', { name: '查看请求' }).click()
    await download.waitFor()
    assert.ok(page.url().includes('request='))
  })

  const record = await seedExploration({
    url: root, goal: '核对标题', stop_reason: 'GOAL_REACHED',
    missing_evidence: ['操作录像', '操作录像', '回执'],
    steps: [{
      source: 'ui', step: 1, object: 'page', observed_at_ms: Date.now(),
      facts: { title: '见微' }, missing_reason: '未采集截图',
    }],
  })
  const detail = root + 'explorations/' + record
  await page.goto(detail)
  await page.locator('#review-reason').fill('已核对标题')
  await button('确认并生成草稿').click()
  const suiteId = page.getByLabel('测试集 ID')
  const name = page.getByLabel('任务名称')
  const expected = page.getByLabel('验收条件 1 预期值')
  const input = page.getByLabel('输入值', { exact: true })
  const initialId = await suiteId.inputValue()

  await t.test('返回、刷新均恢复编辑，查看草稿定位到编辑区，放弃不会发布', async () => {
    await suiteId.fill('saved-draft')
    await name.fill('标题检查')
    await input.fill('标题')
    await expected.fill('见微')
    await page.getByRole('link', { name: '返回探索记录' }).click()
    await page.getByRole('link', { name: '查看草稿' }).click()
    assert.equal(await suiteId.inputValue(), 'saved-draft')
    await page.waitForFunction(() => {
      const y = document.querySelector('#draft-suiteId').getBoundingClientRect().top
      return y >= 0 && y < innerHeight
    })
    await page.reload()
    assert.equal(await name.inputValue(), '标题检查')
    assert.equal(await input.inputValue(), '标题')
    assert.equal(await expected.inputValue(), '见微')
    const freshContextPage = await browser.newPage()
    await freshContextPage.goto(detail)
    await freshContextPage.getByLabel('测试集 ID').waitFor()
    assert.equal(await freshContextPage.getByLabel('测试集 ID').inputValue(), 'saved-draft')
    assert.equal(await freshContextPage.getByLabel('任务名称').inputValue(), '标题检查')
    await freshContextPage.close()
    await button('放弃修改').click()
    await button('确认放弃').click()
    await page.reload()
    assert.equal(await suiteId.inputValue(), initialId)
    assert.equal((await api.getSuite('saved-draft')).status, 404)
  })

  await t.test('复核轮次之间隔离，发布成功清除已发布草稿', async () => {
    await suiteId.fill('old-draft')
    await page.locator('#review-reason').fill('本轮重新确认')
    await button('确认并生成草稿').click()
    await page.getByRole('listitem').filter({ hasText: '本轮重新确认' }).waitFor()
    assert.equal(await suiteId.inputValue(), initialId)
    await suiteId.fill('title-check')
    await page.locator('#draft-binding').click()
    await page.getByLabel('验收条件 1 事实字段').selectOption('facts.ui.title')
    await expected.fill('见微')
    await button('发布任务版本').click()
    await page.getByText('任务版本已发布', { exact: true }).waitFor()
    await page.reload()
    assert.equal(await suiteId.inputValue(), initialId)
    assert.equal((await api.getSuite('title-check')).data.latest_version, 1)
  })

  await t.test('记录与步骤分别列出缺证，列表计数与详情去重结果一致', async () => {
    await page.getByText('3 项', { exact: true }).waitFor()
    await page.getByText('记录 2 项 · 步骤 1 项').waitFor()
    await page.goto(root + 'explorations')
    await page.getByText('1 步 · 缺证 3').waitFor()
    await page.getByText('未关联请求').first().waitFor()
  })

  await t.test('保存失败时保留输入、离开前提醒并可在重试后恢复', async () => {
    await page.goto(detail)
    await suiteId.waitFor()
    const failDraftWrites = async (route) => {
      const method = route.request().method()
      if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
        await route.abort('failed')
        return
      }
      await route.continue()
    }
    await page.route('**/api/v1/suite-drafts**', failDraftWrites)
    await suiteId.fill('retry-test')
    await page.getByText(/草稿保存失败/).waitFor()
    for (const action of ['驳回', '要求补证', '确认并生成草稿']) {
      assert.ok(await button(action).isDisabled(), action)
    }
    await page.getByRole('link', { name: '返回探索记录' }).click()
    await button('继续编辑').click()
    assert.equal(await suiteId.inputValue(), 'retry-test')
    await page.unroute('**/api/v1/suite-drafts**', failDraftWrites)
    await button('重试保存').click()
    await page.getByText(/草稿已保存/).waitFor()
    assert.ok(await button('确认并生成草稿').isEnabled())
    await page.reload()
    assert.equal(await suiteId.inputValue(), 'retry-test')
  })

  await t.test('版本冲突保留输入，显式重新核对基准后发布', async () => {
    const conflictRecord = await seedExploration({
      url: root,
      goal: '冲突恢复核对',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: 'page',
          observed_at_ms: Date.now(),
          facts: { title: '见微' },
          missing_reason: null,
        },
      ],
    })
    const listDrafts = async () =>
      (
        await api.request(
          'GET',
          `/api/v1/suite-drafts?kind=discovery&source_exploration_id=${conflictRecord}&limit=100`,
        )
      ).data.items
    const waitForDraft = async (predicate) => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const draft = (await listDrafts()).find(
          (item) => item.kind === 'discovery' && item.published === null,
        )
        if (draft && predicate(draft)) return draft
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      throw new Error('草稿未按预期保存')
    }

    await page.goto(root + 'explorations/' + conflictRecord)
    await page.locator('#review-reason').fill('核对冲突恢复')
    await button('确认并生成草稿').click()
    await suiteId.waitFor()
    await suiteId.fill('conflict-suite')
    await name.fill('冲突恢复检查')
    await input.fill('保留输入')
    await expected.fill('见微')
    await page.locator('#draft-binding').click()
    await page.getByLabel('验收条件 1 事实字段').selectOption('facts.ui.title')
    const draftBefore = await waitForDraft(
      (draft) =>
        draft.target_suite_id === 'conflict-suite' &&
        draft.content.name === '冲突恢复检查' &&
        draft.content.binding === 'external_sources' &&
        draft.content.rows[0]?.fields[0]?.value === '保留输入' &&
        draft.content.checks[0]?.expectedLiteral === '见微',
    )
    assert.equal(draftBefore.base_version, 0)

    await api.saveSuiteVersion(
      'conflict-suite',
      {
        name: '其他会话发布的任务',
        goal: '占用测试集 v1',
        execution_binding: 'external_sources',
        cases: [
          {
            id: 'case-1',
            name: '已有用例',
            rows: [{ id: 'row-1', values: { title: '既有输入' } }],
            sources: { ui: { title: 'str' } },
            checks: [
              {
                id: 'check-1',
                actual: 'facts.ui.title',
                op: 'eq',
                expected: '既有输入',
                block: true,
              },
            ],
          },
        ],
      },
      0,
    )

    await button('发布任务版本').click()
    await page.getByText(/任务版本已被更新，本次未创建版本/).waitFor()
    assert.equal(await input.inputValue(), '保留输入')
    assert.equal(await expected.inputValue(), '见微')
    assert.equal(await name.inputValue(), '冲突恢复检查')
    assert.equal((await waitForDraft((draft) => draft.base_version === 0)).base_version, 0)

    const recheck = button('重新核对基准版本')
    await recheck.waitFor()
    await recheck.click()
    await page.getByText('当前基准版本：v1', { exact: true }).waitFor()
    const adoptedDraft = await waitForDraft((draft) => draft.base_version === 1)
    assert.equal(adoptedDraft.target_suite_id, 'conflict-suite')
    assert.equal(adoptedDraft.content.name, '冲突恢复检查')
    assert.equal(adoptedDraft.content.rows[0].fields[0].key, 'title')
    assert.equal(adoptedDraft.content.rows[0].fields[0].value, '保留输入')
    assert.equal(adoptedDraft.content.checks[0].expectedLiteral, '见微')

    await button('发布任务版本').click()
    await page.getByText('任务版本已发布', { exact: true }).waitFor()
    assert.equal((await api.getSuite('conflict-suite')).data.latest_version, 2)
    const published = await api.getSuiteVersion('conflict-suite', 2)
    assert.equal(published.data.spec.name, '冲突恢复检查')
    assert.equal(published.data.spec.cases[0].rows[0].values.title, '保留输入')
    assert.equal(published.data.spec.cases[0].checks[0].expected, '见微')
  })

  await t.test('填写与按键步骤可在复核草稿中映射输入列并发布', async () => {
    const fillRecord = await seedExploration({
        url: root,
        goal: '填写标题并提交表单',
        stop_reason: 'GOAL_REACHED',
        missing_evidence: [],
        steps: [
          {
            source: 'ui',
            step: 1,
            object: '/form',
            observed_at_ms: Date.now(),
            facts: { action: 'open', path: '/form' },
            missing_reason: null,
          },
          {
            source: 'ui',
            step: 2,
            object: '/form',
            observed_at_ms: Date.now() + 1,
            facts: {
              action: 'fill',
              path: '/form',
              target: '标题',
              locator: { testid: 'form-title' },
              value: '订单 123',
            },
            missing_reason: null,
          },
          {
            source: 'ui',
            step: 3,
            object: '/form',
            observed_at_ms: Date.now() + 2,
            facts: { action: 'press', path: '/form', target: 'Enter', key: 'Enter' },
            missing_reason: null,
          },
          {
            source: 'ui',
            step: 4,
            object: '/form',
            observed_at_ms: Date.now() + 3,
            facts: {
              action: 'read',
              path: '/form',
              target: '标题结果',
              locator: { testid: 'form-title-result' },
              text: '订单 123',
            },
            missing_reason: null,
          },
        ],
    })
    await page.goto(root + 'explorations/' + fillRecord)
    await page.locator('#review-reason').fill('已核对填写与提交')
    await button('确认并生成草稿').click()
    await suiteId.waitFor()
    await page.getByText('站点与浏览器步骤', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('第 2 步动作', { exact: true }).inputValue(), 'fill')
    assert.equal(await page.getByLabel('第 2 步测试标识', { exact: true }).inputValue(), 'form-title')
    assert.equal(await page.getByLabel('第 2 步填写值', { exact: true }).inputValue(), '订单 123')
    assert.equal(await page.getByLabel('第 3 步动作', { exact: true }).inputValue(), 'press')
    assert.equal(await page.getByLabel('第 3 步按键', { exact: true }).inputValue(), 'Enter')

    await suiteId.fill('fill-publish')
    await name.fill('填写并提交')
    await page.getByRole('button', { name: '为输入行 1 添加输入字段' }).click()
    await page.locator('#draft-row-0-key-0').fill('title')
    await page.locator('#draft-row-0-value-0').fill('列订单')
    await page.getByLabel('第 2 步填写值来源', { exact: true }).selectOption('row')
    await page.getByLabel('第 2 步填写值输入列', { exact: true }).selectOption('title')
    await page.getByLabel('验收条件 1 预期值').fill('订单 123')
    await button('发布任务版本').click()
    await page.getByText('任务版本已发布', { exact: true }).waitFor()
    const version = await api.getSuiteVersion('fill-publish', 1)
    const caseSpec = version.data.spec.cases[0]
    assert.equal(caseSpec.rows[0].values.title, '列订单')
    const fillStep = caseSpec.steps.find((step) => step.id === 'fill')
    assert.equal(fillStep.uses, 'browser.fill@1')
    assert.deepEqual(fillStep.args, { testid: 'form-title', value: { $: 'row.title' } })
    const pressStep = caseSpec.steps.find((step) => step.id === 'press')
    assert.equal(pressStep.uses, 'browser.press@1')
    assert.deepEqual(pressStep.args, { key: 'Enter' })
  })

  await t.test('选择、勾选、悬停与等待步骤可在复核草稿中编辑并映射输入列后发布', async () => {
    const controlsRecord = await seedExploration({
        url: root,
        goal: '选择城市、勾选、悬停并等待异步区域',
        stop_reason: 'GOAL_REACHED',
        missing_evidence: [],
        steps: [
          {
            source: 'ui',
            step: 1,
            object: '/controls',
            observed_at_ms: Date.now(),
            facts: { action: 'open', path: '/controls' },
            missing_reason: null,
          },
          {
            source: 'ui',
            step: 2,
            object: '/controls',
            observed_at_ms: Date.now() + 1,
            facts: {
              action: 'select',
              path: '/controls',
              target: '城市',
              locator: { testid: 'city-select' },
              value: 'bj',
            },
            missing_reason: null,
          },
          {
            source: 'ui',
            step: 3,
            object: '/controls',
            observed_at_ms: Date.now() + 2,
            facts: {
              action: 'select',
              path: '/controls',
              target: '城市',
              locator: { testid: 'city-select' },
              label: '北京',
            },
            missing_reason: null,
          },
          {
            source: 'ui',
            step: 4,
            object: '/controls',
            observed_at_ms: Date.now() + 3,
            facts: {
              action: 'check',
              path: '/controls',
              target: '同意条款',
              locator: { testid: 'agree-check' },
              checked: true,
            },
            missing_reason: null,
          },
          {
            source: 'ui',
            step: 5,
            object: '/controls',
            observed_at_ms: Date.now() + 4,
            facts: {
              action: 'hover',
              path: '/controls',
              target: '悬停菜单',
              locator: { testid: 'hover-target' },
            },
            missing_reason: null,
          },
          {
            source: 'ui',
            step: 6,
            object: '/controls',
            observed_at_ms: Date.now() + 5,
            facts: {
              action: 'wait',
              path: '/controls',
              target: '/async',
              wait_path: '/async',
            },
            missing_reason: null,
          },
          {
            source: 'ui',
            step: 7,
            object: '/controls',
            observed_at_ms: Date.now() + 6,
            facts: {
              action: 'wait',
              path: '/controls',
              target: '异步区域',
              locator: { testid: 'async-region' },
            },
            missing_reason: null,
          },
          {
            source: 'ui',
            step: 8,
            object: '/controls',
            observed_at_ms: Date.now() + 7,
            facts: {
              action: 'read',
              path: '/controls',
              target: '控件状态',
              locator: { testid: 'control-state' },
              text: '状态文本',
            },
            missing_reason: null,
          },
        ],
    })
    await page.goto(root + 'explorations/' + controlsRecord)
    await page.locator('#review-reason').fill('已核对选择、勾选、悬停与等待')
    await button('确认并生成草稿').click()
    await suiteId.waitFor()
    await page.getByText('站点与浏览器步骤', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('第 2 步动作', { exact: true }).inputValue(), 'select')
    assert.equal(
      await page.getByLabel('第 2 步测试标识', { exact: true }).inputValue(),
      'city-select',
    )
    assert.equal(await page.getByLabel('第 2 步选项值', { exact: true }).inputValue(), 'bj')
    assert.equal(await page.getByLabel('第 3 步动作', { exact: true }).inputValue(), 'select')
    assert.equal(
      await page.getByLabel('第 3 步选项匹配方式', { exact: true }).inputValue(),
      'label',
    )
    assert.equal(await page.getByLabel('第 3 步选项值', { exact: true }).inputValue(), '北京')
    assert.equal(await page.getByLabel('第 4 步动作', { exact: true }).inputValue(), 'check')
    assert.equal(await page.getByLabel('第 4 步勾选状态', { exact: true }).inputValue(), 'true')
    assert.equal(await page.getByLabel('第 5 步动作', { exact: true }).inputValue(), 'hover')
    assert.equal(
      await page.getByLabel('第 5 步测试标识', { exact: true }).inputValue(),
      'hover-target',
    )
    assert.equal(await page.getByLabel('第 6 步动作', { exact: true }).inputValue(), 'wait')
    assert.equal(await page.getByLabel('第 6 步等待方式', { exact: true }).inputValue(), 'path')
    assert.equal(await page.getByLabel('第 6 步等待路径', { exact: true }).inputValue(), '/async')
    assert.equal(await page.getByLabel('第 7 步动作', { exact: true }).inputValue(), 'wait')
    assert.equal(
      await page.getByLabel('第 7 步等待方式', { exact: true }).inputValue(),
      'target',
    )
    assert.equal(
      await page.getByLabel('第 7 步测试标识', { exact: true }).inputValue(),
      'async-region',
    )

    await suiteId.fill('controls-publish')
    await name.fill('控件与等待回放')
    await page.getByRole('button', { name: '为输入行 1 添加输入字段' }).click()
    await page.locator('#draft-row-0-key-0').fill('city')
    await page.locator('#draft-row-0-value-0').fill('北京')
    await page.getByRole('button', { name: '为输入行 1 添加输入字段' }).click()
    await page.locator('#draft-row-0-key-1').fill('agree')
    await page.locator('#draft-row-0-type-1').selectOption('bool')
    await page.locator('#draft-row-0-value-1').selectOption('true')
    await page.getByLabel('第 2 步选项值来源', { exact: true }).selectOption('row')
    await page.getByLabel('第 2 步选项值输入列', { exact: true }).selectOption('city')
    await page.getByLabel('第 4 步勾选值来源', { exact: true }).selectOption('row')
    await page.getByLabel('第 4 步勾选值输入列', { exact: true }).selectOption('agree')
    await page.getByLabel('验收条件 1 预期值').fill('状态文本')
    await button('发布任务版本').click()
    await page.getByText('任务版本已发布', { exact: true }).waitFor()
    const version = await api.getSuiteVersion('controls-publish', 1)
    const caseSpec = version.data.spec.cases[0]
    assert.equal(caseSpec.rows[0].values.city, '北京')
    assert.equal(caseSpec.rows[0].values.agree, true)
    assert.deepEqual(
      caseSpec.steps.map((step) => step.uses),
      [
        'browser.open@1',
        'browser.select@1',
        'browser.select@1',
        'browser.check@1',
        'browser.hover@1',
        'browser.wait@1',
        'browser.wait@1',
        'browser.read@1',
      ],
    )
    assert.deepEqual(caseSpec.steps[1].args, {
      testid: 'city-select',
      value: { $: 'row.city' },
    })
    assert.deepEqual(caseSpec.steps[2].args, {
      testid: 'city-select',
      option_label: '北京',
    })
    assert.deepEqual(caseSpec.steps[3].args, {
      testid: 'agree-check',
      checked: { $: 'row.agree' },
    })
    assert.deepEqual(caseSpec.steps[4].args, { testid: 'hover-target' })
    assert.deepEqual(caseSpec.steps[5].args, { path: '/async' })
    assert.deepEqual(caseSpec.steps[6].args, { testid: 'async-region' })
  })

  await t.test('探索详情显示重置与清理记录及失败原因', async () => {
    const hookRecord = await seedExploration({
        url: root,
        goal: '展示托管数据钩子结果',
        stop_reason: 'EXECUTION_ERROR',
        missing_evidence: ['测试数据重置失败: HTTP 500'],
        steps: [
          {
            source: 'environment',
            step: 1,
            object: 'ds-ux-hooks-1',
            observed_at_ms: Date.now(),
            facts: {
              action: 'reset',
              target: 'ds-ux-hooks-1',
              ok: false,
              status: 500,
              duration_ms: 12,
              dataset_id: 'ds-ux-hooks-1',
              detail: '测试数据重置失败: HTTP 500',
            },
            attachment_ref: null,
            missing_reason: '测试数据重置失败: HTTP 500',
          },
          {
            source: 'environment',
            step: 2,
            object: 'ds-ux-hooks-1',
            observed_at_ms: Date.now() + 1,
            facts: {
              action: 'cleanup',
              target: 'ds-ux-hooks-1',
              ok: true,
              status: 200,
              duration_ms: 8,
              dataset_id: 'ds-ux-hooks-1',
            },
            attachment_ref: null,
            missing_reason: null,
          },
        ],
    })
    await page.goto(root + 'explorations/' + hookRecord)
    await page.getByText('测试数据重置失败: HTTP 500').first().waitFor()
    await page.getByText('清理测试数据成功').waitFor()
    assert.ok((await page.getByText('数据集 ds-ux-hooks-1').count()) > 0)
  })
})
