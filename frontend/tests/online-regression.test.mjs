import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'

const execFileAsync = promisify(execFile)
const DEPLOY_SYSTEM = 'deploy-app'
const DEPLOY_BUILD_ID = 'bld_deploy_v1'

async function startCatalogServer() {
  const state = {
    systems: new Map(),
    builds: [],
    next: 1,
    clock: 1_760_000_000_000,
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const send = (status, payload) => {
      const body = JSON.stringify(payload)
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
      res.end(body)
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    if (req.method === 'POST' && url.pathname === '/api/v1/systems') {
      if (typeof body.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(body.id)) {
        return send(422, { code: 'VALIDATION_ERROR', message: 'invalid id' })
      }
      if (state.systems.has(body.id)) return send(409, { code: 'SYSTEM_EXISTS', message: 'exists' })
      const item = {
        id: body.id,
        name: body.name ?? body.id,
        description: body.description ?? '',
        created_ms: state.clock++,
      }
      state.systems.set(item.id, item)
      return send(201, item)
    }
    const buildMatch = url.pathname.match(/^\/api\/v1\/systems\/([A-Za-z][A-Za-z0-9_-]{0,63})\/builds$/)
    if (buildMatch) {
      const systemId = buildMatch[1]
      if (!state.systems.has(systemId)) return send(404, { code: 'NOT_FOUND', message: 'system not found' })
      if (req.method === 'POST') {
        if (typeof body.build !== 'string' || !body.build) {
          return send(422, { code: 'VALIDATION_ERROR', message: 'invalid build' })
        }
        const item = {
          id: `bld_${String(state.next++).padStart(6, '0')}`,
          system_id: systemId,
          build: body.build,
          commit: body.commit ?? null,
          created_ms: state.clock++,
        }
        state.builds.push(item)
        return send(201, item)
      }
      if (req.method === 'GET') {
        const offset = Number(url.searchParams.get('offset') ?? '0')
        const limit = Number(url.searchParams.get('limit') ?? '50')
        const ordered = state.builds
          .filter((item) => item.system_id === systemId)
          .sort((a, b) => b.created_ms - a.created_ms || a.id.localeCompare(b.id))
        return send(200, {
          items: ordered.slice(offset, offset + limit).map((item) => ({ ...item })),
          total: ordered.length,
        })
      }
    }
    return send(404, { code: 'NOT_FOUND', message: 'not found' })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  const baseUrl = `http://127.0.0.1:${address.port}`
  async function post(pathname, body) {
    const response = await fetch(baseUrl + pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (response.status !== 201) assert.fail(await response.text())
    return response.json()
  }
  return {
    baseUrl,
    async registerSystem(id) {
      return post('/api/v1/systems', { id, name: '样例系统', description: '' })
    },
    async registerBuild(systemId, build, commit = null) {
      return post(`/api/v1/systems/${systemId}/builds`, { build, commit })
    },
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function seedDeployment(databaseUrl, catalogTargets) {
  const python = path.resolve(import.meta.dirname, '../../backend/.venv/bin/python')
  const script = `import asyncio, json, os
import asyncpg

async def main():
    url = os.environ["DB_URL"].replace("postgresql+asyncpg://", "postgresql://", 1)
    targets = json.loads(os.environ["CATALOG_SEED"])
    conn = await asyncpg.connect(url)
    try:
        await conn.execute(
            "INSERT INTO systems (id, name, description, created_ms) VALUES ($1, $2, $3, $4)",
            "deploy-app", "被测部署", "", 1,
        )
        await conn.execute(
            "INSERT INTO builds (id, system_id, build, commit, created_ms) VALUES ($1, $2, $3, $4, $5)",
            "bld_deploy_v1", "deploy-app", "deploy-v1", None, 2,
        )
        for index, (build_id, entry) in enumerate(targets.items()):
            await conn.execute(
                "INSERT INTO catalog_targets (build_id, base_url, systems, created_ms, updated_ms) VALUES ($1, $2, $3::jsonb, $4, $5)",
                build_id, entry["base_url"], json.dumps(entry["systems"]), 10 + index, 10 + index,
            )
    finally:
        await conn.close()

asyncio.run(main())
`
  await execFileAsync(python, ['-c', script], {
    env: { ...process.env, DB_URL: databaseUrl, CATALOG_SEED: JSON.stringify(catalogTargets) },
  })
}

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

test('中文验收清单从空列表发布、编辑版本、运行并回看错版与旧版证据', async (t) => {
  const catalog = await startCatalogServer()
  t.after(() => catalog.close())
  await catalog.registerSystem('sample-system')
  const good = await catalog.registerBuild('sample-system', 'v-target', 'commit-good')
  const wrong = await catalog.registerBuild('sample-system', 'v-beta')

  const platform = await startIsolatedPlatform({
    label: 'online_regression',
    worker: true,
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/15',
    },
    prepare: ({ databaseUrl }) =>
      seedDeployment(databaseUrl, {
        [DEPLOY_BUILD_ID]: {
          base_url: catalog.baseUrl,
          systems: ['sample-system'],
        },
      }),
  })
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
  await page.getByText('还没有测试集', { exact: true }).waitFor()
  await page.getByText('参考模板', { exact: true }).waitFor()
  await page.getByRole('radio', { name: '按编号找回已登记被测版本', exact: true }).click()
  await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').waitFor()

  const sampleDeleteButtons = page.getByRole('button', { name: /^删除用例 1 第 \d+ 个样例$/ })
  assert.equal(await sampleDeleteButtons.count(), 1)
  assert.equal(await page.getByText('sample-1', { exact: true }).count() > 0, true)

  await page.getByRole('button', { name: '为用例 1 添加样例' }).click()
  assert.equal(await sampleDeleteButtons.count(), 2)
  assert.equal(await page.getByText('sample-2', { exact: true }).count() > 0, true)
  await page.getByRole('button', { name: '删除用例 1 第 2 个样例' }).click()
  assert.equal(await sampleDeleteButtons.count(), 1)

  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByText(/被测对象 ID：请填写样例字段值/).first().waitFor()
  assert.equal(await page.getByLabel('测试集 ID').count(), 0)

  await page.getByRole('button', { name: '删除用例 1 第 1 个样例' }).click()
  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByText('至少需要一个样例输入', { exact: true }).first().waitFor()

  await page.getByRole('button', { name: '为用例 1 添加样例' }).click()
  await page.getByRole('button', { name: '为用例 1 添加样例' }).click()
  assert.equal(await page.getByText('sample-2', { exact: true }).count() > 0, true)
  const checklist = page.locator('table').filter({ hasText: '核对依据' }).first()
  await page.getByRole('button', { name: '编辑用例 1 第 1 个样例' }).click()
  await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').fill('sample-system')
  await page.getByLabel('用例 1 第 1 个样例 被测版本 ID').fill(good.id)
  await page.getByLabel('用例 1 第 1 个样例 期望版本号').fill('v-target')
  await page.getByRole('button', { name: '编辑用例 1 第 2 个样例' }).click()
  await page.getByLabel('用例 1 第 2 个样例 被测对象 ID').fill('sample-system')
  await page.getByLabel('用例 1 第 2 个样例 被测版本 ID').fill(wrong.id)
  await page.getByLabel('用例 1 第 2 个样例 期望版本号').fill('v-expected')
  await checklist.getByText('v-target').first().waitFor()
  await checklist.getByText('v-expected').first().waitFor()
  await checklist.getByText(/按编号查询被测版本记录/).first().waitFor()
  await page.getByLabel('用例 1 第 2 个样例 期望版本号').fill('v-preview')
  await checklist.getByText('v-preview').first().waitFor()
  assert.equal(await checklist.getByText('v-expected').count(), 0)
  await page.getByLabel('用例 1 第 2 个样例 期望版本号').fill('v-expected')

  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByText('测试集版本已发布', { exact: true }).waitFor()
  const fixture = JSON.parse(
    await readFile(
      path.resolve(import.meta.dirname, '../../backend/tests/fixtures/catalog-lookup.json'),
      'utf8',
    ),
  )
  fixture.cases[0].rows = [
    {
      id: 'sample-1',
      values: { system_id: 'sample-system', build_id: good.id, expected_build: 'v-target' },
    },
    {
      id: 'sample-2',
      values: { system_id: 'sample-system', build_id: wrong.id, expected_build: 'v-expected' },
    },
  ]
  const suitesAfterPublish = await api.request('GET', '/api/v1/suites')
  const createdSuite = suitesAfterPublish.data.items.find(
    (item) => item.name === '按编号找回已登记被测版本',
  )
  assert.ok(createdSuite, '发布后应生成测试集')
  const suiteId = createdSuite.id
  assert.match(suiteId, /^suite_[0-9a-f]{16}$/)
  const published = await api.getSuiteVersion(suiteId, 1)
  assert.equal(published.status, 200)
  assert.deepEqual(published.data.spec, fixture)

  await page.getByRole('link', { name: '运行此版本' }).click()
  await page.waitForURL(/\/runs\?/)
  assert.equal(await page.getByLabel('测试集', { exact: true }).inputValue(), suiteId)
  assert.equal(await page.getByLabel('测试集版本', { exact: true }).inputValue(), '1')

  await page.getByLabel('被测对象').selectOption(DEPLOY_SYSTEM)
  await page.getByLabel('被测版本').selectOption(DEPLOY_BUILD_ID)
  const templatePanel = page.getByRole('alert').filter({ hasText: '模板：按编号找回已登记被测版本' })
  await templatePanel.getByText('样例记录（清单内核对，不取自本次被测对象）').waitFor()
  await templatePanel.getByText('本次运行选择（被测对象与被测版本）').waitFor()
  await templatePanel.getByText(DEPLOY_SYSTEM).waitFor()
  await templatePanel.getByText('deploy-v1').waitFor()
  await templatePanel.getByText(good.id).waitFor()
  await templatePanel.getByText('v-expected').waitFor()

  await page.getByRole('button', { name: '开始测试' }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  const runId = page.url().split('/').pop()
  await waitUntil(
    async () => (await api.getRun(runId)).state === 'FINISHED',
    '隔离 Worker 未在时限内完成运行',
    30_000,
  )
  const trials = await api.listTrials(runId)
  const byRow = Object.fromEntries(trials.items.map((trial) => [trial.row_id, trial]))
  assert.equal(byRow['sample-1'].verdict, 'PASS')
  assert.equal(byRow['sample-2'].verdict, 'FAIL')
  const wrongDetail = await api.getTrial(byRow['sample-2'].id)
  const wrongCheck = wrongDetail.result.checks.find((check) => check.id === 'build_matches')
  assert.equal(wrongCheck.status, 'FAIL')
  assert.equal(wrongCheck.actual, 'v-beta')
  assert.equal(wrongCheck.expected, 'v-expected')
  const traceArtifact = wrongDetail.artifacts.find((artifact) => artifact.step_id === 'trace')
  assert.ok(traceArtifact, '缺少 trace 附件')
  const traceResponse = await api.request('GET', `/api/v1/artifacts/${traceArtifact.id}`)
  const trace = traceResponse.data
  assert.equal(trace.steps[0].step_id, 'lookup')
  assert.equal(trace.steps[0].diagnostics.sample.build_id, wrong.id)
  assert.equal(trace.steps[0].diagnostics.query.complete, true)

  await page.reload()
  await page.getByText('单次结论', { exact: true }).first().waitFor()
  assert.ok(page.url().endsWith(`/runs/${runId}`))
  await page.getByText(runId).first().waitFor()
  await page.getByRole('row').filter({ hasText: 'sample-2' }).first().click()
  await page.getByRole('cell', { name: 'build_matches', exact: true }).waitFor()
  const wrongRow = page.getByRole('row', { name: /^build_matches/ })
  await wrongRow.waitFor()
  assert.match(await wrongRow.innerText(), /失败/)
  assert.match(await wrongRow.innerText(), /v-beta/)
  assert.match(await wrongRow.innerText(), /v-expected/)
  await page.getByText('原始事实（facts）').click()
  await page.getByText('"complete": true').waitFor()
  await page.getByRole('cell', { name: 'trace', exact: true }).waitFor()

  await page.goto(`${root}suites/${suiteId}`)
  const v1Row = page.getByRole('row').filter({ hasText: 'v1' }).first()
  await v1Row.click()
  const versionDetail = page.getByRole('row').filter({ hasText: '版本详情' })
  await versionDetail.getByText('中文清单', { exact: true }).waitFor()
  await versionDetail.getByText('完整定义（JSON）').waitFor()
  await versionDetail.getByText('完整定义（JSON）').click()
  assert.match(await versionDetail.innerText(), new RegExp(good.id))
  assert.match(await versionDetail.innerText(), /v-expected/)

  const oldExpectedInput = await page.getByLabel('用例 1 第 1 个样例 期望版本号').elementHandle()
  const reloadV1 = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      response.url().endsWith(`/api/v1/suites/${suiteId}/versions/1`) &&
      response.status() === 200,
  )
  await v1Row.getByRole('button', { name: '用于新版本' }).click()
  await reloadV1
  await page.waitForFunction((element) => !element.isConnected, oldExpectedInput)
  await page.getByRole('button', { name: '发布测试集版本 v2' }).waitFor()
  await page.getByRole('button', { name: '编辑用例 1 第 2 个样例' }).click()
  await page.getByLabel('用例 1 第 2 个样例 期望版本号').fill('v-expected-2')
  await page.getByRole('button', { name: '发布测试集版本 v2' }).click()
  await page.getByRole('row').filter({ hasText: 'v2' }).waitFor()
  const v2 = await api.getSuiteVersion(suiteId, 2)
  assert.equal(v2.status, 200)
  assert.equal(v2.data.spec.cases[0].rows[1].values.expected_build, 'v-expected-2')
  const v1After = await api.getSuiteVersion(suiteId, 1)
  assert.equal(v1After.data.spec.cases[0].rows[1].values.expected_build, 'v-expected')

  const v2Row = page.getByRole('row').filter({ hasText: 'v2' }).first()
  await v2Row.click()
  const v2Detail = page.getByRole('row').filter({ hasText: '版本详情' })
  await v2Detail.getByText('中文清单', { exact: true }).waitFor()
  await v2Detail.getByText('v-expected-2', { exact: true }).waitFor()
  await v1Row.click()
  const oldDetail = page.getByRole('row').filter({ hasText: '版本详情' })
  await oldDetail.getByText('中文清单', { exact: true }).waitFor()
  await oldDetail.getByText('v-expected', { exact: true }).waitFor()
  await v2Row.getByRole('button', { name: '用于新版本' }).click()
  await page.getByRole('button', { name: '发布测试集版本 v3' }).waitFor()
  await page.getByRole('button', { name: '编辑用例 1 第 2 个样例' }).click()
  await page.getByLabel('用例 1 第 2 个样例 期望版本号').fill('v-expected-stale')
  const staleBase = await api.getSuiteVersion(suiteId, 2)
  await api.saveSuiteVersion(suiteId, staleBase.data.spec, 2)
  await page.getByRole('button', { name: '发布测试集版本 v3' }).click()
  await page.getByText(/测试集版本已被更新，本次未创建版本/).waitFor()
  assert.equal(await page.getByLabel('用例 1 第 2 个样例 期望版本号').inputValue(), 'v-expected-stale')
  assert.equal((await api.getSuiteVersion(suiteId, 4)).status, 404)

  const v3Row = page.getByRole('row').filter({ hasText: 'v3' }).first()
  await v3Row.waitFor()
  await v3Row.getByRole('button', { name: '用于新版本' }).click()
  await page.getByRole('button', { name: '发布测试集版本 v4' }).waitFor()
  await page.getByRole('button', { name: '编辑用例 1 第 2 个样例' }).click()
  await page.getByLabel('用例 1 第 2 个样例 期望版本号').fill('v-expected-4')
  const versionPostKeys = []
  const recordVersionPost = (request) => {
    if (request.method() === 'POST' && /\/api\/v1\/suite-drafts\/draft_[0-9a-f]+\/publish$/.test(request.url())) {
      versionPostKeys.push(request.headers()['idempotency-key'])
    }
  }
  page.on('request', recordVersionPost)
  await page.route('**/api/v1/suite-drafts/*/publish', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    await route.fetch()
    await route.abort('failed')
  }, { times: 1 })
  await page.getByRole('button', { name: '发布测试集版本 v4' }).click()
  await waitUntil(
    async () => (await api.getSuiteVersion(suiteId, 4)).status === 200,
    '首次提交未创建 v4',
  )
  await page.getByRole('alert').filter({ hasText: /fetch|failed|失败|网络/i }).waitFor()
  assert.equal(await page.getByLabel('用例 1 第 2 个样例 期望版本号').inputValue(), 'v-expected-4')
  await page.getByRole('button', { name: '发布测试集版本 v4' }).click()
  await page.getByRole('alert').filter({ hasText: /已发布/ }).waitFor()
  page.off('request', recordVersionPost)
  const replayPosts = versionPostKeys.filter(Boolean)
  assert.equal(replayPosts.length, 2)
  assert.equal(replayPosts[0], replayPosts[1])
  const suiteDetail = await api.getSuite(suiteId)
  assert.deepEqual(
    suiteDetail.data.versions.map((version) => version.version),
    [4, 3, 2, 1],
  )

  const buildSuite = JSON.parse(
    await readFile(path.resolve(import.meta.dirname, '../../backend/tests/fixtures/build-suite.json'), 'utf8'),
  )
  await api.saveSuiteVersion('advanced-suite', buildSuite)
  await page.goto(`${root}suites/advanced-suite`)
  const advancedRow = page.getByRole('row').filter({ hasText: 'v1' }).first()
  await advancedRow.click()
  await page.getByText(/无法无损还原为中文清单/).waitFor()
  await page.getByRole('button', { name: '用于新版本' }).first().click()
  await page.getByText('此版本包含评分项、复杂嵌套值或不在可视化编辑器范围内的步骤，只能编辑完整 JSON 定义。').waitFor()
  await page.getByLabel('定义 JSON').waitFor()

  // 已发布的步骤版本从清单选择具体样例进入单条执行；提交前不执行，提交后仅计划一条并标明局部范围。
  const sampleCase = buildSuite.cases[0]
  await page.goto(`${root}suites`)
  const advancedPicker = page
    .locator('section[aria-label="测这一条或导入这一条"]')
    .filter({ hasText: 'advanced-suite' })
  await advancedPicker.getByText('步骤', { exact: true }).first().waitFor()
  const buildRow = advancedPicker.getByRole('row').filter({ hasText: 'field=build' }).first()
  const runLink = buildRow.getByRole('link', { name: '运行这一条' })
  const importLink = buildRow.getByRole('link', { name: '导入这一条' })
  const runHref = await runLink.getAttribute('href')
  const importHref = await importLink.getAttribute('href')
  for (const href of [runHref, importHref]) {
    assert.match(href, /suiteId=advanced-suite/)
    assert.match(href, /suiteVersion=1/)
    assert.match(href, /selectionKind=selected/)
    assert.match(href, new RegExp(`caseId=${sampleCase.id}`))
    assert.match(href, /rowId=build/)
    assert.match(href, /repeats=1/)
  }
  assert.match(runHref, /^\/runs\?/)
  assert.match(importHref, /^\/runs\/import\?/)

  const runsBeforeSingle = (
    await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })
  ).data.total
  await runLink.click()
  await page.waitForURL(/\/runs\?/)
  const singleRunUrl = new URL(page.url())
  assert.equal(singleRunUrl.searchParams.get('suiteId'), 'advanced-suite')
  assert.equal(singleRunUrl.searchParams.get('suiteVersion'), '1')
  assert.equal(singleRunUrl.searchParams.get('selectionKind'), 'selected')
  assert.equal(singleRunUrl.searchParams.get('caseId'), sampleCase.id)
  assert.equal(singleRunUrl.searchParams.get('rowId'), 'build')
  assert.equal(singleRunUrl.searchParams.get('repeats'), '1')
  await page.getByText('单条样例预填（局部范围）', { exact: true }).waitFor()
  assert.equal(
    (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })).data.total,
    runsBeforeSingle,
  )
  await page.getByLabel('被测对象', { exact: true }).selectOption(DEPLOY_SYSTEM)
  await page.getByLabel('被测版本', { exact: true }).selectOption(DEPLOY_BUILD_ID)
  const singlePreview = page.locator('section[aria-label="提交前核对"]')
  await singlePreview.filter({ hasText: '指定样例（局部范围' }).waitFor()
  const singlePreviewText = await singlePreview.innerText()
  assert.match(singlePreviewText, /样例数\s*1 个样例/)
  assert.match(singlePreviewText, /计划次数\s*1 次/)
  assert.match(singlePreviewText, /选中样例/)
  assert.match(singlePreviewText, /写操作/)
  assert.match(singlePreviewText, /检查登记信息/)
  assert.equal(
    (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })).data.total,
    runsBeforeSingle,
  )
  await page.getByRole('button', { name: '开始测试', exact: true }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  const singleRunId = page.url().split('/').pop()
  const singleRun = await api.getRun(singleRunId)
  assert.deepEqual(singleRun.selection, {
    kind: 'selected',
    pairs: [{ case_id: sampleCase.id, row_id: 'build' }],
  })
  assert.equal(singleRun.repeats, 1)
  assert.equal(singleRun.expected, 1)
  await waitUntil(
    async () => (await api.getRun(singleRunId)).state === 'FINISHED',
    '单条样例运行未在时限内完成',
    30_000,
  )
  const singleTrials = await api.listTrials(singleRunId)
  assert.deepEqual(
    singleTrials.items.map((trial) => [trial.row_id, trial.verdict]),
    [['build', 'PASS']],
  )
  await page.getByText(/指定样例属于局部范围/).waitFor()

  // 参数缺失、失效或目标版本无效时阻止意外全量提交，并提示重新选择。
  await page.goto(
    `${root}runs?suiteId=advanced-suite&suiteVersion=1&caseId=${sampleCase.id}&rowId=build`,
  )
  await page.getByText(/样例参数无效或无法定位/).first().waitFor()
  await page.getByLabel('被测对象', { exact: true }).selectOption(DEPLOY_SYSTEM)
  await page.getByLabel('被测版本', { exact: true }).selectOption(DEPLOY_BUILD_ID)
  await page.getByRole('button', { name: '开始测试', exact: true }).click()
  await page.getByText(/样例参数无效或无法定位/).first().waitFor()
  await page.waitForTimeout(300)
  assert.equal(
    (await api.request('GET', '/api/v1/runs?limit=100', { expect: [200] })).data.total,
    runsBeforeSingle + 1,
  )
  await page.goto(
    `${root}runs?suiteId=advanced-suite&suiteVersion=1&selectionKind=selected&caseId=${sampleCase.id}&rowId=missing-row`,
  )
  await page.getByText(/预填的样例引用已失效/).first().waitFor()
  await page.goto(
    `${root}runs/import?suiteId=bad!&suiteVersion=1&selectionKind=selected&caseId=${sampleCase.id}&rowId=build`,
  )
  await page.getByText(/链接中的测试集或测试集版本无效/).first().waitFor()
  assert.equal(await page.getByLabel('测试集', { exact: true }).inputValue(), '')
  await page.goto(
    `${root}runs/import?suiteId=advanced-suite&suiteVersion=99&selectionKind=selected&caseId=${sampleCase.id}&rowId=build`,
  )
  await page.getByText(/所选测试集版本已失效/).first().waitFor()
  assert.equal(await page.getByLabel('测试集版本', { exact: true }).inputValue(), '')
})

test('新浏览器上下文恢复清单草稿、撤销、冲突与保存顺序', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'online_regression_drafts' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())

  const openPage = async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    page.setDefaultTimeout(15_000)
    page.setDefaultNavigationTimeout(15_000)
    return page
  }
  const manualSpec = JSON.parse(
    await readFile(
      path.resolve(import.meta.dirname, '../../backend/tests/fixtures/catalog-lookup.json'),
      'utf8',
    ),
  )
  const manualDraftContent = (name) => ({
    spec: { ...structuredClone(manualSpec), name },
  })

  const pageA = await openPage()
  await pageA.goto(`${root}suites`)
  assert.equal(await pageA.getByLabel('测试集 ID').count(), 0)
  await pageA.getByRole('radio', { name: '按编号找回已登记被测版本', exact: true }).click()
  await pageA.getByLabel('测试集名称', { exact: true }).fill('未完成清单草稿')
  await pageA.getByLabel('用例 1 第 1 个样例 被测对象 ID').fill('sample-system')
  await pageA.getByLabel('用例 1 第 1 个样例 被测版本 ID').fill('bld_sample')
  await waitUntil(async () => {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    return (
      res.data.total === 1 && res.data.items[0].content.spec?.name === '未完成清单草稿'
    )
  }, '清单草稿未保存到服务端')
  const listed = (await api.request('GET', '/api/v1/suite-drafts')).data
  assert.equal(listed.items[0].kind, 'manual')
  const draftSuiteId = listed.items[0].target_suite_id
  assert.match(draftSuiteId, /^suite_[0-9a-f]{16}$/)
  await pageA.close()

  const pageB = await openPage()
  await pageB.goto(`${root}suites`)
  const draftRow = pageB.getByRole('row').filter({ hasText: draftSuiteId })
  await draftRow.getByRole('button', { name: '继续编辑' }).click()
  await pageB.getByLabel('测试集名称', { exact: true }).waitFor()
  assert.equal(await pageB.getByLabel('测试集 ID').count(), 0)
  assert.equal(await pageB.getByLabel('测试集名称', { exact: true }).inputValue(), '未完成清单草稿')
  assert.equal(
    await pageB.getByLabel('用例 1 第 1 个样例 被测对象 ID').inputValue(),
    'sample-system',
  )
  assert.equal(
    await pageB.getByLabel('用例 1 第 1 个样例 被测版本 ID').inputValue(),
    'bld_sample',
  )
  await pageB.getByRole('button', { name: '放弃草稿' }).click()
  await pageB.getByRole('button', { name: '确认放弃' }).click()
  await waitUntil(async () => {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    return res.data.total === 0
  }, '放弃草稿未删除服务端草稿')
  assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)
  await pageB.close()

  const conflictDraft = await api.request('POST', '/api/v1/suite-drafts', {
    body: {
      kind: 'manual',
      target_suite_id: 'conflict-suite',
      base_version: 0,
      content: manualDraftContent('初始清单'),
    },
  })
  const conflictId = conflictDraft.data.id
  const contextA = await openPage()
  const contextB = await openPage()
  for (const page of [contextA, contextB]) {
    await page.goto(`${root}suites`)
    await page
      .getByRole('row')
      .filter({ hasText: 'conflict-suite' })
      .getByRole('button', { name: '继续编辑' })
      .click()
    await page.getByLabel('测试集名称', { exact: true }).waitFor()
  }
  await contextA.getByLabel('测试集名称', { exact: true }).fill('甲保存的清单')
  await waitUntil(async () => {
    const res = await api.request('GET', `/api/v1/suite-drafts/${conflictId}`)
    return res.data.content.spec.name === '甲保存的清单'
  }, '甲未保存草稿')
  await contextB.getByLabel('测试集名称', { exact: true }).fill('乙保留的清单')
  await contextB
    .getByText('草稿已在其他会话更新，请重新核对；当前输入已保留。', { exact: true })
    .waitFor()
  assert.equal(
    await contextB.getByLabel('测试集名称', { exact: true }).inputValue(),
    '乙保留的清单',
  )
  assert.equal(
    (await api.request('GET', `/api/v1/suite-drafts/${conflictId}`)).data.content.spec.name,
    '甲保存的清单',
  )
  await contextB.getByRole('button', { name: '重新核对并保留当前输入' }).click()
  await waitUntil(async () => {
    const res = await api.request('GET', `/api/v1/suite-drafts/${conflictId}`)
    return res.data.content.spec.name === '乙保留的清单'
  }, '冲突核对后未保存乙方内容')
  await contextB.getByRole('button', { name: '发布测试集 v1' }).click()
  await contextB.getByText('测试集版本已发布', { exact: true }).waitFor()
  assert.equal((await api.getSuite('conflict-suite')).data.latest_version, 1)
  const publishedVersion = await api.getSuiteVersion('conflict-suite', 1)
  assert.equal(publishedVersion.status, 200)
  assert.deepEqual(publishedVersion.data.spec, {
    ...manualSpec,
    name: '乙保留的清单',
  })
  await contextB.goto(`${root}suites/conflict-suite`)
  await contextB.getByRole('row').filter({ hasText: 'v1' }).first().waitFor()
  await contextA.close()
  await contextB.close()

  const orderDraft = await api.request('POST', '/api/v1/suite-drafts', {
    body: {
      kind: 'manual',
      target_suite_id: 'order-suite',
      base_version: 0,
      content: manualDraftContent('保存顺序'),
    },
  })
  const orderId = orderDraft.data.id
  const orderPage = await openPage()
  await orderPage.goto(`${root}suites`)
  await orderPage
    .getByRole('row')
    .filter({ hasText: 'order-suite' })
    .getByRole('button', { name: '继续编辑' })
    .click()
  await orderPage.getByLabel('测试集名称', { exact: true }).waitFor()
  const gates = []
  await orderPage.route(`**/api/v1/suite-drafts/${orderId}`, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    const gate = Promise.withResolvers()
    gates.push(gate)
    await gate.promise
    await route.continue()
  })
  await orderPage.getByLabel('测试集名称', { exact: true }).fill('第一次编辑')
  await waitUntil(() => gates.length >= 1, '首次自动保存未发出')
  await orderPage.getByLabel('测试集名称', { exact: true }).fill('第二次编辑')
  gates[0].resolve()
  await waitUntil(() => gates.length >= 2, '第二次自动保存未发出')
  assert.equal(await orderPage.getByText(/草稿已保存/).count(), 0)
  gates[1].resolve()
  await waitUntil(async () => {
    const res = await api.request('GET', `/api/v1/suite-drafts/${orderId}`)
    return res.data.content.spec.name === '第二次编辑'
  }, '最新编辑未保存')
  await orderPage.getByText(/草稿已保存/).waitFor()
  await orderPage.close()

  await t.test('首次保存进行中放弃草稿会删除已创建的服务端草稿', async () => {
    const racePage = await openPage()
    const gate = Promise.withResolvers()
    let postStarted = false
    const postKeys = []
    let generatedSuiteId = null
    await racePage.route(/\/api\/v1\/suite-drafts$/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      postStarted = true
      postKeys.push(route.request().headers()['idempotency-key'])
      generatedSuiteId = route.request().postDataJSON()?.target_suite_id ?? null
      await gate.promise
      await route.continue()
    })
    await racePage.goto(`${root}suites`)
    await racePage.getByRole('radio', { name: '按编号找回已登记被测版本', exact: true }).click()
    await racePage.getByLabel('测试集名称', { exact: true }).fill('放弃中的草稿')
    await waitUntil(() => postStarted, '首次草稿保存请求未发出')
    assert.match(generatedSuiteId, /^suite_[0-9a-f]{16}$/)
    await racePage.getByRole('button', { name: '放弃草稿' }).click()
    await racePage.getByRole('button', { name: '确认放弃' }).click()
    const postDone = racePage.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/api/v1/suite-drafts'),
    )
    gate.resolve()
    assert.equal((await postDone).status(), 201)
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(postKeys.length, 1)
    const leftover = (await api.request('GET', '/api/v1/suite-drafts')).data.items.filter(
      (item) => item.target_suite_id === generatedSuiteId,
    )
    assert.deepEqual(leftover, [])
    await racePage.close()
  })
})

test('回归草稿切换清单与高级 JSON 保留来源元数据', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'regression_draft_mode' })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(15_000)

  const suiteId = 'regression-draft-suite'
  const v1Spec = {
    name: '订单数量回归样例',
    goal: '核对完整观察窗口内的订单创建数量',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'orders',
        name: '订单核对',
        rows: [{ id: 'target', values: { object: '订单-甲', expected: 0 } }],
        sources: { business: { count: 'int' } },
        checks: [
          {
            id: 'count_matches',
            actual: 'facts.business.count',
            op: 'eq',
            expected: { $: 'row.expected' },
            block: true,
            depends_on_window: true,
          },
        ],
      },
    ],
  }
  await api.saveSuiteVersion(suiteId, v1Spec)
  const v2Spec = structuredClone(v1Spec)
  v2Spec.cases[0].rows = [{ id: 'target', values: { object: '订单-甲', expected: 5 } }]
  await api.saveSuiteVersion(suiteId, v2Spec, 1)

  const link = {
    run_id: 'run_origin',
    trial_id: 'trial_target',
    finding_id: null,
    check_id: 'count_matches',
    case_id: 'orders',
    row_id: 'target',
    suite_id: suiteId,
    suite_version: 1,
    rep: 1,
  }
  const draftContent = {
    spec: structuredClone(v1Spec),
    ui: {
      mode: 'suite-editor',
      columns: [
        [
          { key: 'object', type: 'text' },
          { key: 'expected', type: 'int' },
        ],
      ],
      regressionSources: [link],
      candidateNotes: {
        orders: { key: 'candidate-1', scenario: '候选场景', expected: '期望', additional: 'keep' },
      },
    },
  }
  const created = await api.request('POST', '/api/v1/suite-drafts', {
    body: {
      kind: 'manual',
      target_suite_id: suiteId,
      base_version: 1,
      content: draftContent,
      source: null,
    },
    expect: [201],
  })
  const draftId = created.data.id

  await page.goto(`${root}suites/${suiteId}`)
  await page.getByText('本测试集草稿', { exact: true }).waitFor()
  await page
    .getByRole('row')
    .filter({ hasText: draftId })
    .getByRole('button', { name: '继续编辑草稿' })
    .click()
  await page.getByLabel('测试集名称', { exact: true }).waitFor()
  const backlink = page.getByRole('region', { name: '草稿级来源回链' })
  await backlink.getByText('收录来源（草稿级回链）', { exact: true }).waitFor()

  await page.getByRole('radio', { name: '高级 JSON 定义', exact: true }).click()
  await page.getByLabel('定义 JSON').waitFor()
  await page.getByRole('radio', { name: '可视化编辑', exact: true }).click()
  await page.getByLabel('测试集名称', { exact: true }).waitFor()
  await backlink.getByText('收录来源（草稿级回链）', { exact: true }).waitFor()
  await page.getByLabel('测试集名称', { exact: true }).fill('切换模式后的回归定义')
  await waitUntil(async () => {
    const res = await api.request('GET', `/api/v1/suite-drafts/${draftId}`, { expect: [200] })
    return res.data.content.spec.name === '切换模式后的回归定义'
  }, '模式切换后的编辑未保存')
  const saved = (
    await api.request('GET', `/api/v1/suite-drafts/${draftId}`, { expect: [200] })
  ).data
  assert.deepEqual(saved.content.ui.regressionSources, [link])
  assert.equal(saved.content.ui.candidateNotes.orders.additional, 'keep')
  assert.deepEqual(saved.content.ui.columns, draftContent.ui.columns)
  assert.equal(saved.base_version, 1)

  await page.getByText('草稿基准版本较旧', { exact: true }).waitFor()
  await page.getByText('当前基准测试集版本：v1', { exact: true }).waitFor()
  await page.getByRole('button', { name: '重新核对基准版本', exact: true }).waitFor()
  await page.getByRole('button', { name: '发布测试集版本 v2', exact: true }).click()
  await page.getByText(/测试集版本已被更新，本次未创建版本/).waitFor()
  assert.equal(
    await page.getByLabel('测试集名称', { exact: true }).inputValue(),
    '切换模式后的回归定义',
  )
  assert.equal((await api.getSuiteVersion(suiteId, 3)).status, 404)
  await page.getByRole('button', { name: '重新核对基准版本', exact: true }).click()
  await page.getByText('当前基准测试集版本：v2', { exact: true }).waitFor()
  await waitUntil(async () => {
    const res = await api.request('GET', `/api/v1/suite-drafts/${draftId}`, { expect: [200] })
    return res.data.base_version === 2
  }, '重新核对基准版本后未更新草稿基准')
  const rebased = (
    await api.request('GET', `/api/v1/suite-drafts/${draftId}`, { expect: [200] })
  ).data
  assert.deepEqual(rebased.content.ui.regressionSources, [link])
  assert.equal(rebased.content.ui.candidateNotes.orders.additional, 'keep')
  assert.equal(rebased.content.spec.name, '切换模式后的回归定义')

  const v1Before = await api.getSuiteVersion(suiteId, 1)
  const v2Before = await api.getSuiteVersion(suiteId, 2)
  await page.getByRole('button', { name: '发布测试集版本 v3', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: /已发布/ }).waitFor()
  const v3 = await api.getSuiteVersion(suiteId, 3)
  assert.equal(v3.status, 200)
  assert.equal(v3.data.spec.name, '切换模式后的回归定义')
  assert.deepEqual(v3.data.spec.cases[0].rows, [
    { id: 'target', values: { object: '订单-甲', expected: 0 } },
  ])
  assert.deepEqual(await api.getSuiteVersion(suiteId, 1), v1Before)
  assert.deepEqual(await api.getSuiteVersion(suiteId, 2), v2Before)
  const publishedDraft = (
    await api.request('GET', `/api/v1/suite-drafts/${draftId}`, { expect: [200] })
  ).data
  assert.equal(publishedDraft.published.version, 3)
})
