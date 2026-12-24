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
const SUITE_ID = 'build-history'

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
  await page.getByRole('radio', { name: '按编号找回已登记被测版本', exact: true }).waitFor()
  await page.getByLabel('用例 1 第 1 个样例 被测对象 ID').waitFor()

  const rowIds = page.getByLabel(/^用例 1 第 \d+ 个样例 ID$/)
  const systemInputs = page.getByLabel(/^用例 1 第 \d+ 个样例 被测对象 ID$/)
  const buildInputs = page.getByLabel(/^用例 1 第 \d+ 个样例 被测版本 ID$/)
  const expectedInputs = page.getByLabel(/^用例 1 第 \d+ 个样例 期望版本号$/)
  const firstId = await rowIds.first().inputValue()
  assert.match(firstId, /^sample-\d+$/)

  await page.getByRole('button', { name: '为用例 1 添加样例' }).click()
  assert.equal(await rowIds.count(), 2)
  assert.match(await rowIds.nth(1).inputValue(), /^sample-\d+$/)
  assert.notEqual(await rowIds.nth(1).inputValue(), firstId)
  await page.getByRole('button', { name: '删除用例 1 第 2 个样例' }).click()
  assert.equal(await rowIds.count(), 1)
  assert.equal(await rowIds.first().inputValue(), firstId)

  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByText('请填写测试集 ID', { exact: true }).waitFor()
  await page.getByText('请填写样例字段值', { exact: true }).first().waitFor()

  await page.getByRole('button', { name: '为用例 1 添加样例' }).click()
  await rowIds.nth(1).fill(firstId)
  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByText(`重复的样例 ID：${firstId}`, { exact: true }).first().waitFor()
  await page.getByRole('button', { name: '删除用例 1 第 2 个样例' }).click()
  await page.getByRole('button', { name: '删除用例 1 第 1 个样例' }).click()
  await page.getByRole('button', { name: '发布测试集 v1' }).click()
  await page.getByText('至少需要一个样例输入', { exact: true }).first().waitFor()

  await page.getByLabel('测试集 ID').fill(SUITE_ID)
  await page.getByRole('button', { name: '为用例 1 添加样例' }).click()
  await page.getByRole('button', { name: '为用例 1 添加样例' }).click()
  await rowIds.nth(0).fill('sample-1')
  await rowIds.nth(1).fill('sample-2')
  await page.getByText('发布预览', { exact: true }).waitFor()
  const preview = page.locator('section').filter({ hasText: '发布预览' })
  await systemInputs.nth(0).fill('sample-system')
  await buildInputs.nth(0).fill(good.id)
  await expectedInputs.nth(0).fill('v-target')
  await systemInputs.nth(1).fill('sample-system')
  await buildInputs.nth(1).fill(wrong.id)
  await expectedInputs.nth(1).fill('v-expected')
  await preview.getByText('v-target').first().waitFor()
  await preview.getByText('v-expected').first().waitFor()
  await preview.getByText(/按编号查询被测版本记录/).first().waitFor()
  await expectedInputs.nth(1).fill('v-preview')
  await preview.getByText('v-preview').first().waitFor()
  assert.equal(await preview.getByText('v-expected').count(), 0)
  await expectedInputs.nth(1).fill('v-expected')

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
  const published = await api.getSuiteVersion(SUITE_ID, 1)
  assert.equal(published.status, 200)
  assert.deepEqual(published.data.spec, fixture)

  await page.getByRole('link', { name: '运行此版本' }).click()
  await page.waitForURL(/\/runs\?/)
  assert.equal(await page.getByLabel('测试集', { exact: true }).inputValue(), SUITE_ID)
  assert.equal(await page.getByLabel('测试集版本', { exact: true }).inputValue(), '1')
  await page.getByText(/缺少可用的 catalog 运行环境/).waitFor()

  await page.getByRole('link', { name: '运行环境页' }).click()
  await page.getByLabel('环境 ID').fill('catalog')
  await page.getByLabel('名称').fill('Catalog 只读环境')
  await page.getByLabel('适配器').selectOption('catalog')
  assert.equal(await page.getByLabel('配置 JSON').count(), 0)
  await page.getByRole('button', { name: '保存环境' }).click()
  await page.getByRole('row').filter({ hasText: 'Catalog 只读环境' }).waitFor()
  const catalogEnv = (await api.request('GET', '/api/v1/environments')).data.items.find(
    (env) => env.id === 'catalog',
  )
  assert.equal(catalogEnv.adapter, 'catalog')
  assert.deepEqual(catalogEnv.config, {})

  await page.goto(`${root}runs?suiteId=${SUITE_ID}&suiteVersion=1`)
  await page.getByLabel('被测对象').selectOption(DEPLOY_SYSTEM)
  await page.getByLabel('被测版本').selectOption(DEPLOY_BUILD_ID)
  await page.waitForFunction(
    () => document.querySelector('#run-environment')?.value === 'catalog',
  )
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

  await page.goto(`${root}suites/${SUITE_ID}`)
  const v1Row = page.getByRole('row').filter({ hasText: 'v1' }).first()
  await v1Row.click()
  const versionDetail = page.getByRole('row').filter({ hasText: '版本详情' })
  await versionDetail.getByText('中文清单', { exact: true }).waitFor()
  await versionDetail.getByText('完整定义（JSON）').waitFor()
  await versionDetail.getByText('完整定义（JSON）').click()
  assert.match(await versionDetail.innerText(), new RegExp(good.id))
  assert.match(await versionDetail.innerText(), /v-expected/)

  const oldExpectedInput = await page.getByLabel('用例 1 第 2 个样例 期望版本号').elementHandle()
  const reloadV1 = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      response.url().endsWith(`/api/v1/suites/${SUITE_ID}/versions/1`) &&
      response.status() === 200,
  )
  await v1Row.getByRole('button', { name: '用于新版本' }).click()
  await reloadV1
  await page.waitForFunction((element) => !element.isConnected, oldExpectedInput)
  await page.getByRole('button', { name: '发布测试集版本 v2' }).waitFor()
  await page.getByLabel('用例 1 第 2 个样例 期望版本号').fill('v-expected-2')
  await page.getByRole('button', { name: '发布测试集版本 v2' }).click()
  await page.getByRole('row').filter({ hasText: 'v2' }).waitFor()
  const v2 = await api.getSuiteVersion(SUITE_ID, 2)
  assert.equal(v2.status, 200)
  assert.equal(v2.data.spec.cases[0].rows[1].values.expected_build, 'v-expected-2')
  const v1After = await api.getSuiteVersion(SUITE_ID, 1)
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
  await page.getByLabel('用例 1 第 2 个样例 期望版本号').fill('v-expected-stale')
  const staleBase = await api.getSuiteVersion(SUITE_ID, 2)
  await api.saveSuiteVersion(SUITE_ID, staleBase.data.spec, 2)
  await page.getByRole('button', { name: '发布测试集版本 v3' }).click()
  await page.getByText(/测试集版本已被更新，本次未创建版本/).waitFor()
  assert.equal(await page.getByLabel('用例 1 第 2 个样例 期望版本号').inputValue(), 'v-expected-stale')
  assert.equal((await api.getSuiteVersion(SUITE_ID, 4)).status, 404)

  const v3Row = page.getByRole('row').filter({ hasText: 'v3' }).first()
  await v3Row.waitFor()
  await v3Row.getByRole('button', { name: '用于新版本' }).click()
  await page.getByRole('button', { name: '发布测试集版本 v4' }).waitFor()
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
    async () => (await api.getSuiteVersion(SUITE_ID, 4)).status === 200,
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
  const suiteDetail = await api.getSuite(SUITE_ID)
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
  await page.getByText('此版本包含外部事实来源或不在可视化编辑器范围内的步骤，只能编辑完整 JSON 定义。').waitFor()
  await page.getByLabel('定义 JSON').waitFor()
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
  await pageA.getByLabel('测试集 ID').fill('draft-recover')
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
  assert.equal(listed.items[0].target_suite_id, 'draft-recover')
  await pageA.close()

  const pageB = await openPage()
  await pageB.goto(`${root}suites`)
  const draftRow = pageB.getByRole('row').filter({ hasText: 'draft-recover' })
  await draftRow.getByRole('button', { name: '继续编辑' }).click()
  assert.equal(await pageB.getByLabel('测试集 ID').inputValue(), 'draft-recover')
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
  await pageB.waitForFunction(() => document.querySelector('#suite-id')?.value === '')
  assert.equal((await api.getSuite('draft-recover')).status, 404)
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
  assert.equal(publishedVersion.data.spec.name, '乙保留的清单')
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
    await racePage.route(/\/api\/v1\/suite-drafts$/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      postStarted = true
      postKeys.push(route.request().headers()['idempotency-key'])
      await gate.promise
      await route.continue()
    })
    await racePage.goto(`${root}suites`)
    await racePage.getByLabel('测试集 ID').fill('abandon-race')
    await racePage.getByLabel('测试集名称', { exact: true }).fill('放弃中的草稿')
    await waitUntil(() => postStarted, '首次草稿保存请求未发出')
    await racePage.getByRole('button', { name: '放弃草稿' }).click()
    await racePage.getByRole('button', { name: '确认放弃' }).click()
    const postDone = racePage.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/api/v1/suite-drafts'),
    )
    gate.resolve()
    assert.equal((await postDone).status(), 201)
    await racePage.waitForFunction(() => document.querySelector('#suite-id')?.value === '')
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(postKeys.length, 1)
    const leftover = (await api.request('GET', '/api/v1/suite-drafts')).data.items.filter(
      (item) => item.target_suite_id === 'abandon-race',
    )
    assert.deepEqual(leftover, [])
    await racePage.close()
  })
})

test('默认编辑器固定预览基准版本，外部发布后提交冲突并保留输入', async (t) => {
  const platform = await startIsolatedPlatform({ label: 'online_regression_base_freeze' })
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

  const refetchAfterExternalPublish = async (suiteId) => {
    const suiteResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        response.url().endsWith(`/api/v1/suites/${suiteId}`) &&
        response.status() === 200,
    )
    const latestV2Response = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        response.url().endsWith(`/api/v1/suites/${suiteId}/versions/2`) &&
        response.status() === 200,
    )
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await suiteResponse
    await latestV2Response
    await page.getByText('最新版本 v2', { exact: true }).waitFor()
  }

  const checklistSpec = JSON.parse(
    await readFile(
      path.resolve(import.meta.dirname, '../../backend/tests/fixtures/catalog-lookup.json'),
      'utf8',
    ),
  )
  await api.saveSuiteVersion('frozen-checklist', checklistSpec)
  await page.goto(`${root}suites/frozen-checklist`)
  await page.getByRole('button', { name: '发布测试集版本 v2' }).waitFor()
  const expectedInput = page.getByLabel('用例 1 第 1 个样例 期望版本号')
  await expectedInput.fill('v-local-edit')
  await page.getByText(/草稿已保存/).waitFor()
  const externalChecklist = structuredClone(checklistSpec)
  externalChecklist.cases[0].rows[0].values.expected_build = 'v-external'
  await api.saveSuiteVersion('frozen-checklist', externalChecklist, 1)
  await refetchAfterExternalPublish('frozen-checklist')
  assert.equal(await expectedInput.inputValue(), 'v-local-edit')
  await page.getByRole('button', { name: '发布测试集版本 v2' }).click()
  await page.getByText(/测试集版本已被更新，本次未创建版本/).waitFor()
  assert.equal(await expectedInput.inputValue(), 'v-local-edit')
  assert.equal((await api.getSuiteVersion('frozen-checklist', 3)).status, 404)

  const advancedSpec = JSON.parse(
    await readFile(path.resolve(import.meta.dirname, '../../backend/tests/fixtures/build-suite.json'), 'utf8'),
  )
  await api.saveSuiteVersion('frozen-json', advancedSpec)
  await page.goto(`${root}suites/frozen-json`)
  await page.getByRole('button', { name: '保存新版本' }).waitFor()
  const specJson = page.getByLabel('定义 JSON')
  const editedJson = (await specJson.inputValue()).replace('构建登记信息', '本地编辑定义')
  await specJson.fill(editedJson)
  const externalJson = structuredClone(advancedSpec)
  externalJson.name = '外部发布定义'
  await api.saveSuiteVersion('frozen-json', externalJson, 1)
  await refetchAfterExternalPublish('frozen-json')
  assert.equal(await specJson.inputValue(), editedJson)
  await page.getByRole('button', { name: '保存新版本' }).click()
  await page.getByText(/测试集版本已被更新，本次未创建版本/).waitFor()
  assert.equal(await specJson.inputValue(), editedJson)
  assert.equal((await api.getSuiteVersion('frozen-json', 3)).status, 404)
})
