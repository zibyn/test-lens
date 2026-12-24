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
const DEPLOY_V1 = 'bld_deploy_v1'
const DEPLOY_V2 = 'bld_deploy_v2'
const SUITE_ID = 'build-history'

async function startCatalogServer({ forbiddenSystems = [] } = {}) {
  const forbidden = new Set(forbiddenSystems)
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
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      })
      res.end(body)
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    if (req.method === 'POST' && url.pathname === '/api/v1/systems') {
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
      if (req.method === 'POST') {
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
        if (forbidden.has(systemId)) {
          return send(403, { code: 'FORBIDDEN', message: 'forbidden' })
        }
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
    const text = await response.text()
    assert.equal(response.status, 201, text)
    return JSON.parse(text)
  }
  return {
    baseUrl,
    registerSystem: (id) => post('/api/v1/systems', { id, name: id, description: '' }),
    registerBuild: (systemId, build) =>
      post(`/api/v1/systems/${systemId}/builds`, { build }),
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
            "INSERT INTO builds (id, system_id, build, commit, created_ms) VALUES ($1, $2, $3, $4, $5), ($6, $7, $8, $9, $10)",
            "bld_deploy_v1", "deploy-app", "deploy-v1", None, 2,
            "bld_deploy_v2", "deploy-app", "deploy-v2", None, 3,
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

test('版本差异显示新增违规、缺证、证据下钻并在切换基线后清除旧比较', async (t) => {
  const baselineCatalog = await startCatalogServer()
  t.after(() => baselineCatalog.close())
  const candidateCatalog = await startCatalogServer({ forbiddenSystems: ['system-b'] })
  t.after(() => candidateCatalog.close())

  await baselineCatalog.registerSystem('system-a')
  await baselineCatalog.registerSystem('system-b')
  const targetA = await baselineCatalog.registerBuild('system-a', 'v-target')
  const targetB = await baselineCatalog.registerBuild('system-b', 'v-target')
  await candidateCatalog.registerSystem('system-a')
  await candidateCatalog.registerSystem('system-b')
  const candidateTargetA = await candidateCatalog.registerBuild('system-a', 'v-changed')
  assert.equal(candidateTargetA.id, targetA.id)

  const platform = await startIsolatedPlatform({
    label: 'evidence_comparison',
    worker: true,
    env: {
      ...process.env,
      TEST_LENS_ISOLATED_REDIS_URL: 'redis://localhost:6379/15',
    },
    prepare: ({ databaseUrl }) =>
      seedDeployment(databaseUrl, {
        [DEPLOY_V1]: { base_url: baselineCatalog.baseUrl, systems: ['system-a', 'system-b'] },
        [DEPLOY_V2]: { base_url: candidateCatalog.baseUrl, systems: ['system-a', 'system-b'] },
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

  await api.request('POST', '/api/v1/environments', {
    body: { id: 'catalog', name: 'Catalog 只读环境', adapter: 'catalog', config: {} },
    expect: [201],
  })
  const fixture = JSON.parse(
    await readFile(
      path.resolve(import.meta.dirname, '../../backend/tests/fixtures/catalog-lookup.json'),
      'utf8',
    ),
  )
  fixture.cases[0].rows = [
    {
      id: 'sample-fail',
      values: { system_id: 'system-a', build_id: targetA.id, expected_build: 'v-target' },
    },
    {
      id: 'sample-gap',
      values: { system_id: 'system-b', build_id: targetB.id, expected_build: 'v-target' },
    },
  ]
  await api.saveSuiteVersion(SUITE_ID, fixture)

  async function startRun({ buildId, key, repeats = 1 }) {
    const res = await api.request('POST', '/api/v1/runs', {
      body: {
        system_id: DEPLOY_SYSTEM,
        build_id: buildId,
        environment_id: 'catalog',
        suite: { id: SUITE_ID, version: 1 },
        repeats,
        selection: { kind: 'all' },
      },
      headers: { 'Idempotency-Key': key },
      expect: [202],
    })
    const run = res.data
    await waitUntil(
      async () => (await api.getRun(run.id)).state === 'FINISHED',
      '隔离 Worker 未在时限内完成运行',
      30_000,
    )
    return run
  }

  const baseline = await startRun({ buildId: DEPLOY_V1, key: 'evidence-baseline-01' })
  const candidate = await startRun({ buildId: DEPLOY_V2, key: 'evidence-candidate-01' })
  const rerun = await startRun({ buildId: DEPLOY_V2, key: 'evidence-rerun-01' })
  const shorter = await startRun({
    buildId: DEPLOY_V1,
    key: 'evidence-shorter-01',
    repeats: 2,
  })

  const baselineTrials = Object.fromEntries(
    (await api.listTrials(baseline.id)).items.map((trial) => [trial.row_id, trial.verdict]),
  )
  assert.deepEqual(baselineTrials, { 'sample-fail': 'PASS', 'sample-gap': 'PASS' })
  const candidateTrials = Object.fromEntries(
    (await api.listTrials(candidate.id)).items.map((trial) => [trial.row_id, trial.verdict]),
  )
  assert.deepEqual(candidateTrials, { 'sample-fail': 'FAIL', 'sample-gap': 'UNKNOWN' })

  const gapSystem = await api.createSystem({ id: 'gap-system', name: '缺证对照' })
  assert.equal(gapSystem.status, 201)
  const gapBuildV1 = (await api.createBuild('gap-system', { build: 'v1' })).data
  const gapBuildV2 = (await api.createBuild('gap-system', { build: 'v2' })).data
  await api.saveSuiteVersion('gap-suite', {
    name: '仅缺证对照',
    cases: [
      {
        id: 'gapcase',
        name: '仅缺证',
        rows: [{ id: 'row', values: { object: 'sample-gap', expected: 0 } }],
        sources: { business: { count: 'int' } },
        checks: [
          {
            id: 'count_matches',
            actual: 'facts.business.count',
            op: 'eq',
            expected: { $: 'row.expected' },
            block: true,
          },
        ],
      },
    ],
  })
  const gapObservation = (count, sourceId) => ({
    case_id: 'gapcase',
    row_id: 'row',
    rep: 1,
    source_id: sourceId,
    evidence: [
      {
        source: 'business',
        step: 1,
        object: 'sample-gap',
        observed_at_ms: Date.now(),
        facts: count === null ? {} : { count },
        ...(count === null
          ? {
              missing_reason: '业务记录未返回',
              missing_target: 'fact',
              missing_fact_fields: ['count'],
            }
          : {}),
      },
    ],
  })
  const gapBaseline = await api.importRun(
    {
      system_id: 'gap-system',
      build_id: gapBuildV1.id,
      suite: { id: 'gap-suite', version: 1 },
      repeats: 1,
      selection: { kind: 'all' },
      source_label: 'gap-baseline',
      observations: [gapObservation(0, 'gap-baseline-1')],
    },
    'gap-baseline-import-01',
  )
  const gapCandidate = await api.importRun(
    {
      system_id: 'gap-system',
      build_id: gapBuildV2.id,
      suite: { id: 'gap-suite', version: 1 },
      repeats: 1,
      selection: { kind: 'all' },
      source_label: 'gap-candidate',
      observations: [gapObservation(null, 'gap-candidate-1')],
    },
    'gap-candidate-import-01',
  )

  await page.goto(root)
  const listRow = (run) =>
    page.getByRole('row').filter({ hasText: run.id.slice(0, 12) })
  await listRow(candidate).waitFor()
  const candidateListText = await listRow(candidate).innerText()
  assert.match(candidateListText, /阻断/)
  assert.match(candidateListText, /全量/)
  assert.match(candidateListText, /失败\s*1\s*次/)
  assert.match(candidateListText, /无法判定\s*1\s*次/)
  assert.match(candidateListText, /下一步：/)

  await page.goto(root + 'runs/' + candidate.id)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  const resultSummary = page.locator('div').filter({ hasText: /^本次结果摘要/ }).first()
  const resultSummaryText = await resultSummary.innerText()
  assert.match(resultSummaryText, /范围：全量/)
  assert.match(resultSummaryText, /失败：1 次（关键项阻断 1 次）/)
  assert.match(resultSummaryText, /无法判定：1 次/)
  assert.match(resultSummaryText, /下一步：/)
  await page.getByText('尚未比较', { exact: true }).waitFor()
  assert.equal(await page.getByText('对比结论').count(), 0)

  const select = page.getByLabel('对照运行', { exact: true })
  await select.waitFor()
  const optionTexts = await select.locator('option').allInnerTexts()
  assert.ok(
    optionTexts.some(
      (text) => text.includes(baseline.id.slice(0, 12)) && text.includes('不同版本对比'),
    ),
    '不同部署的基线应标注为不同部署对照',
  )
  assert.ok(
    optionTexts.some(
      (text) => text.includes(rerun.id.slice(0, 12)) && text.includes('同版本对比'),
    ),
    '相同构建的基线应标注为同部署复跑',
  )
  await page.getByText(/查看不可对比的运行/).click()
  await page.getByText(/不可对比原因：重复次数不一致/).waitFor()
  assert.ok(
    await page.getByText(shorter.id.slice(0, 12)).first().isVisible(),
    '不可比较的运行应在原因列表中列出',
  )

  await select.selectOption(baseline.id)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText('新增失败（1 个样例）', { exact: true }).waitFor()
  await page.getByText('缺证增加（1 个样例）', { exact: true }).waitFor()
  await page.getByText(/对比方式：不同版本对比/).waitFor()
  await page
    .getByText(
      /sample-fail：对照 通过 1\/1，失败 0，无法判定 0 → 当前 通过 0\/1，失败 1，无法判定 0/,
    )
    .waitFor()
  await page
    .getByText(/sample-gap：对照 通过 1\/1，失败 0，无法判定 0 → 当前 通过 0\/1，失败 0，无法判定 1/)
    .waitFor()
  await page.getByText(/下一步：关键项阻断优先/).waitFor()
  await page.getByText(/同时补齐列出的缺证/).waitFor()

  await page.getByRole('row', { name: /差异 history\/sample-fail/ }).click()
  await page.getByText('样例测试详情', { exact: true }).waitFor()
  await page.getByRole('columnheader', { name: '检查项', exact: true }).waitFor()
  await page.getByText(new RegExp(`所属运行 候选 ${candidate.id}`)).waitFor()
  await page.getByRole('cell', { name: 'v-changed', exact: true }).first().waitFor()
  await page.getByText('查询范围与缺口', { exact: true }).waitFor()
  await page.getByText(/offset 0–1 \/ total 1/).waitFor()
  await page.getByText('完整', { exact: true }).waitFor()

  await page.getByRole('row', { name: /差异 history\/sample-gap/ }).click()
  await page.getByText('未查完', { exact: true }).waitFor()
  await page.getByText(/offset 0–0 \/ total —/).waitFor()
  await page
    .getByRole('cell', { name: 'ACCESS_DENIED', exact: true })
    .first()
    .waitFor()

  await select.selectOption(rerun.id)
  await page.getByText('尚未比较', { exact: true }).waitFor()
  assert.equal(await page.getByText('新增失败（1 个样例）', { exact: true }).count(), 0)
  assert.equal(await page.getByText('对比结论').count(), 0)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText(/对比方式：同版本对比/).waitFor()

  await page.goto(root + 'runs/' + gapCandidate.id)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  await page.getByText(/失败：0 次/).waitFor()
  await page.getByText(/无法判定：1 次/).waitFor()
  await page.getByLabel('对照运行', { exact: true }).selectOption(gapBaseline.id)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText('新增失败（0 个样例）', { exact: true }).waitFor()
  await page.getByText('缺证增加（1 个样例）', { exact: true }).waitFor()
  await page
    .getByText(/缺证增加：补充缺失证据或补跑无法判定的样例测试（补证），结论保持依据不完整/)
    .waitFor()
  assert.equal(await page.getByText(/关键项阻断优先/).count(), 0)
  await page
    .getByText('对比结论')
    .locator('..')
    .getByText('依据不完整')
    .waitFor()
})
