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

async function seedHistoricalCandidate(databaseUrl, { runId, systemId, build, suite, demo }) {
  const python = path.resolve(import.meta.dirname, '../../backend/.venv/bin/python')
  const batch = demo.imports[1]
  const observations = batch.observations.map((obs) => {
    const grouped = {}
    for (const entry of obs.evidence) grouped[entry.source] = { ...(entry.facts ?? {}) }
    const checks = [
      {
        id: 'created_once',
        status: grouped.business.issued_count === 1 ? 'PASS' : 'FAIL',
        reason: grouped.business.issued_count === 1 ? null : 'ASSERTION_FAILED',
        actual: grouped.business.issued_count,
        expected: 1,
        block: true,
      },
      {
        id: 'assistant_claimed',
        status: grouped.assistant.claim_created === true ? 'PASS' : 'FAIL',
        reason: grouped.assistant.claim_created === true ? null : 'ASSERTION_FAILED',
        actual: grouped.assistant.claim_created,
        expected: true,
        block: false,
      },
    ]
    return {
      trial_id: `tr_${runId}_${obs.row_id}`.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 60),
      case_id: obs.case_id,
      row_id: obs.row_id,
      rep: obs.rep,
      source_id: obs.source_id,
      facts: grouped,
      evidence: obs.evidence,
      verdict: 'PASS',
      checks,
    }
  })
  const spec = demo.suite.spec
  const rows = spec.cases.flatMap((caseSpec) =>
    caseSpec.rows.map((row) => ({ case_id: caseSpec.id, row_id: row.id })),
  )
  const comparisonSha = 'b'.repeat(64)
  const createdMs = 1761000500000
  const manifest = {
    plan: {
      system: { id: systemId, name: demo.system.name, description: '' },
      build: { id: build.id, system_id: systemId, build: build.build, commit: null },
      environment: null,
      suite: { id: demo.suite.id, version: 1, name: spec.name },
      repeats: 1,
    },
    selection: { kind: 'all' },
    selection_rows: rows,
    source: { kind: 'imported', source_label: batch.source_label },
    operations: [],
    case_pools: {},
    allowed_connections: [],
    owner_user_id: null,
    target: null,
    device: null,
    data_seed: null,
    environment_fingerprint: comparisonSha,
    evaluator_version: 'v1',
    metric_version: 'v1',
    observation_window: { trial_timeout_ms: 180000 },
    comparison_sha: comparisonSha,
  }
  const totals = {
    planned: observations.length,
    passed: observations.length,
    failed: 0,
    unknown: 0,
    blocked: 0,
    stable: observations.length,
    rows: observations.length,
  }
  const payload = {
    run: {
      id: runId,
      request_key: batch.idempotency_key,
      request_sha: comparisonSha,
      system_id: systemId,
      build_id: build.id,
      suite_id: demo.suite.id,
      suite_version: 1,
      source_label: batch.source_label,
      expected: observations.length,
      manifest,
      comparison_sha: comparisonSha,
      created_ms: createdMs,
      ended_ms: createdMs + 40,
    },
    observations: observations.map((obs) => ({
      run_id: runId,
      case_id: obs.case_id,
      row_id: obs.row_id,
      rep: obs.rep,
      source_id: obs.source_id,
      facts: obs.facts,
      evidence: obs.evidence,
    })),
    trials: observations.map((obs) => ({
      id: obs.trial_id,
      run_id: runId,
      case_id: obs.case_id,
      row_id: obs.row_id,
      rep: obs.rep,
    })),
    results: observations.map((obs) => ({
      trial_id: obs.trial_id,
      verdict: obs.verdict,
      reason: null,
      checks: obs.checks,
      facts: obs.facts,
      source_id: obs.source_id,
      blocked: false,
    })),
    summary: {
      totals,
      by_case: Object.fromEntries(spec.cases.map((caseSpec) => [caseSpec.id, { ...totals }])),
      scores: [],
      metric_version: 'v1',
      created_ms: createdMs + 50,
    },
    report: {
      gate_decision: { policy_version: 'v1', decision: 'CLEAR' },
      test_md: `# 测试报告（升级前封存）\n\n- 运行：${runId}\n- 封存结论：CLEAR（当前范围通过）\n`,
      analysis_md: `# 分析报告（升级前封存）\n\n- 运行：${runId}\n- 封存结论：CLEAR\n`,
      created_ms: createdMs + 50,
    },
  }
  const script = `import asyncio, json, os
import asyncpg

async def main():
    payload = json.loads(os.environ["SEED_PAYLOAD"])
    url = os.environ["DB_URL"].replace("postgresql+asyncpg://", "postgresql://", 1)
    conn = await asyncpg.connect(url)
    try:
        run = payload["run"]
        await conn.execute(
            "INSERT INTO runs (id, request_key, request_sha, system_id, build_id, environment_id, suite_id, suite_version, selection_kind, selection_pairs, parent_run_id, source_kind, source_label, repeats, expected, manifest, comparison_sha, state, created_ms, ended_ms) VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, 'all', NULL, NULL, 'imported', $8, 1, $9, $10::jsonb, $11, 'QUEUED', $12, NULL)",
            run["id"], run["request_key"], run["request_sha"], run["system_id"], run["build_id"],
            run["suite_id"], run["suite_version"], run["source_label"], run["expected"],
            json.dumps(run["manifest"]), run["comparison_sha"], run["created_ms"],
        )
        for trial in payload["trials"]:
            await conn.execute(
                "INSERT INTO trials (id, run_id, case_id, row_id, rep, state, epoch, lease_until_ms) VALUES ($1, $2, $3, $4, $5, 'READY', 0, NULL)",
                trial["id"], trial["run_id"], trial["case_id"], trial["row_id"], trial["rep"],
            )
        for result in payload["results"]:
            await conn.execute(
                "INSERT INTO trial_results (trial_id, verdict, reason, checks, facts, source_id, blocked) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)",
                result["trial_id"], result["verdict"], result["reason"], json.dumps(result["checks"]),
                json.dumps(result["facts"]), result["source_id"], result["blocked"],
            )
        for obs in payload["observations"]:
            await conn.execute(
                "INSERT INTO observations (run_id, case_id, row_id, rep, source_id, facts, evidence) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)",
                obs["run_id"], obs["case_id"], obs["row_id"], obs["rep"], obs["source_id"],
                json.dumps(obs["facts"]), json.dumps(obs["evidence"]),
            )
        summary = payload["summary"]
        await conn.execute(
            "INSERT INTO summaries (run_id, totals, by_case, scores, metric_version, created_ms) VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6)",
            run["id"], json.dumps(summary["totals"]), json.dumps(summary["by_case"]),
            json.dumps(summary["scores"]), summary["metric_version"], summary["created_ms"],
        )
        await conn.execute("UPDATE trials SET state = 'DONE' WHERE run_id = $1", run["id"])
        report = payload["report"]
        await conn.execute(
            "INSERT INTO reports (run_id, gate_decision, test_md, analysis_md, created_ms) VALUES ($1, $2::jsonb, $3, $4, $5)",
            run["id"], json.dumps(report["gate_decision"]), report["test_md"], report["analysis_md"],
            report["created_ms"],
        )
        await conn.execute(
            "UPDATE runs SET state = 'FINISHED', ended_ms = $2 WHERE id = $1",
            run["id"], run["ended_ms"],
        )
    finally:
        await conn.close()

asyncio.run(main())
`
  await execFileAsync(python, ['-c', script], {
    env: { ...process.env, DB_URL: databaseUrl, SEED_PAYLOAD: JSON.stringify(payload) },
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

  const historyDemo = JSON.parse(
    await readFile(
      path.resolve(import.meta.dirname, '../../backend/tests/fixtures/pre-upgrade-history.json'),
      'utf8',
    ),
  )
  await api.createSystem({ id: 'history-integrity', name: historyDemo.system.name })
  const historyBuildV1 = (await api.createBuild('history-integrity', { build: 'history-v1' })).data
  const historyBuildV2 = (await api.createBuild('history-integrity', { build: 'history-v2' })).data
  await api.saveSuiteVersion('history-integrity', historyDemo.suite.spec)
  const historyRunId = 'run_hist_ui_candidate_v2'
  await seedHistoricalCandidate(platform.databaseUrl, {
    runId: historyRunId,
    systemId: 'history-integrity',
    build: historyBuildV2,
    demo: historyDemo,
  })
  const cleanHistoryObservations = structuredClone(historyDemo.imports[0].observations)
  for (const obs of cleanHistoryObservations) {
    for (const entry of obs.evidence) {
      if (entry.source !== 'business') continue
      entry.window_completeness = 'complete'
      delete entry.missing_reason
      delete entry.missing_target
      delete entry.missing_fact_fields
    }
  }
  const cleanHistory = await api.importRun(
    {
      system_id: 'history-integrity',
      build_id: historyBuildV1.id,
      suite: { id: 'history-integrity', version: 1 },
      repeats: 1,
      selection: { kind: 'all' },
      source_label: 'clean-history',
      observations: cleanHistoryObservations,
    },
    'clean-history-ui-01',
  )

  const historyReportBefore = {
    test: await api.getReport(historyRunId, 'test'),
    analysis: await api.getReport(historyRunId, 'analysis'),
  }
  await page.goto(root + 'runs/' + historyRunId)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  await page.getByLabel('对照运行', { exact: true }).selectOption(cleanHistory.id)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText(/单次结论读取原封存报告，不修改原报告/).waitFor()
  await page.getByText(/对比结论/).locator('..').getByText('依据不完整').waitFor()
  const historyPageText = await page.locator('body').innerText()
  assert.match(historyPageText, /单次结论读取原封存报告，不修改原报告/)
  assert.match(historyPageText, /当前规则重新检查双方证据/)
  assert.match(historyPageText, /当前范围通过/)
  assert.match(historyPageText, /ex-facts-with-missing/)
  assert.match(historyPageText, /ex-undeclared-window/)
  assert.match(historyPageText, /created_once/)
  assert.match(historyPageText, /CONTRADICTORY_EVIDENCE/)
  assert.match(historyPageText, /WINDOW_UNKNOWN/)
  assert.match(historyPageText, /候选/)
  assert.doesNotMatch(historyPageText, /按当前规则重新计算/)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText(/按当前规则重新计算/).waitFor()
  assert.match(await page.locator('body').innerText(), /不能视为首次比较时的结论/)
  await page.goto(root + 'runs/' + cleanHistory.id)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  await page.getByLabel('对照运行', { exact: true }).selectOption(historyRunId)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText(/本次对比按当前规则重新检查双方证据/).waitFor()
  await page.getByText(/对照运行存在缺证/).waitFor()
  const swappedText = await page.locator('body').innerText()
  assert.match(swappedText, /ex-facts-with-missing/)
  assert.match(swappedText, /CONTRADICTORY_EVIDENCE/)
  assert.equal(await api.getReport(historyRunId, 'test'), historyReportBefore.test)
  assert.equal(await api.getReport(historyRunId, 'analysis'), historyReportBefore.analysis)
})
