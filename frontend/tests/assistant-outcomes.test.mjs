import assert from 'node:assert/strict'
import test from 'node:test'
import demo from '../../backend/tests/fixtures/assistant-outcomes.json' with { type: 'json' }
import examples from '../../selftest/research/online-regression/examples.json' with { type: 'json' }
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'

const EXPECTED_VERDICTS = {
  'ex-01-created-once': { verdict: '通过', count: 'issued_count=1' },
  'ex-02-created-zero': { verdict: '失败', count: 'issued_count=0' },
  'ex-03-created-twice': { verdict: '失败', count: 'issued_count=2' },
  'ex-04-missing-window': {
    verdict: '无法判定',
    missing: '观察窗口未覆盖完整，无法确认实际创建次数',
  },
}

function batch(name) {
  return demo.imports.find((item) => item.name === name)
}

function importPayload(buildId, item) {
  return {
    system_id: demo.system.id,
    build_id: buildId,
    suite: { id: demo.suite.id, version: 1 },
    repeats: 1,
    selection: { kind: 'all' },
    source_label: item.source_label,
    observations: item.observations,
  }
}

async function evidenceSectionText(page) {
  return page.getByText('观测证据', { exact: true }).locator('..').innerText()
}

test('导入受控助手答复与业务记录，在工作台按行查证并对比两批输入', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'assistant_outcomes',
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
  let associationPosts = 0
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      /\/api\/v1\/findings\/[^/]+\/retests$/.test(new URL(request.url()).pathname)
    ) {
      associationPosts += 1
    }
  })

  await api.createSystem(demo.system)
  const build = (await api.createBuild(demo.system.id, demo.build)).data
  await api.saveSuiteVersion(demo.suite.id, demo.suite.spec)

  const mismatched = structuredClone(batch('baseline'))
  mismatched.observations[0].evidence[1].object = '研究任务-其他'
  const rejected = await api.request('POST', '/api/v1/runs/import', {
    body: importPayload(build.id, mismatched),
    headers: { 'Idempotency-Key': 'assistant-ui-object-mismatch' },
    expect: [422],
  })
  assert.equal(rejected.data.code, 'VALIDATION_ERROR')
  assert.match(rejected.data.field, /\.evidence\[1\]\.object$/)

  const baseline = await api.importRun(
    importPayload(build.id, batch('baseline')),
    batch('baseline').idempotency_key,
  )
  const candidate = await api.importRun(
    importPayload(build.id, batch('candidate')),
    batch('candidate').idempotency_key,
  )
  assert.notEqual(baseline.id, candidate.id)

  await page.goto(`${root}runs/${baseline.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  const baselineSummary = await page
    .locator('div')
    .filter({ hasText: /^本次结果摘要/ })
    .first()
    .innerText()
  assert.match(baselineSummary, /范围：全量/)
  assert.match(baselineSummary, /失败：2 次（关键项阻断 2 次）/)
  assert.match(baselineSummary, /无法判定：1 次/)
  await page.getByText('单次结论').locator('..').getByText('关键项阻断').waitFor()
  await page.getByText('基本信息', { exact: true }).click()
  await page.getByText('导入评测（controlled-baseline）', { exact: true }).waitFor()
  assert.equal(
    await page.getByRole('link', { name: /下载测试报告/ }).getAttribute('href'),
    `/api/v1/runs/${baseline.id}/reports/test`,
  )
  assert.equal(
    await page.getByRole('link', { name: /下载分析报告/ }).getAttribute('href'),
    `/api/v1/runs/${baseline.id}/reports/analysis`,
  )

  const exampleById = Object.fromEntries(examples.examples.map((item) => [item.id, item]))
  for (const [rowId, expected] of Object.entries(EXPECTED_VERDICTS)) {
    const row = page.getByRole('row').filter({ hasText: rowId }).first()
    await row.waitFor()
    assert.match(await row.innerText(), new RegExp(expected.verdict))
    await row.click()
    await page.getByText('观测证据', { exact: true }).waitFor()
    const inputText = await page
      .getByText('样例输入', { exact: true })
      .locator('..')
      .innerText()
    assert.match(inputText, new RegExp(exampleById[rowId].object))
    const evidenceText = await evidenceSectionText(page)
    assert.match(evidenceText, /assistant/)
    assert.match(evidenceText, /business/)
    assert.match(evidenceText, new RegExp(exampleById[rowId].object))
    assert.match(evidenceText, /claim_created=true/)
    if (expected.count) {
      assert.match(evidenceText, new RegExp(expected.count))
      assert.doesNotMatch(evidenceText, /观察窗口未覆盖完整/)
    } else {
      assert.match(evidenceText, new RegExp(expected.missing))
      assert.doesNotMatch(evidenceText, /issued_count=0/)
      await page.getByText('MISSING_FACT', { exact: true }).first().waitFor()
    }
  }

  await page.goto(`${root}runs/${candidate.id}`)
  await page.getByText('本次结果摘要', { exact: true }).waitFor()
  const candidateSummary = await page
    .locator('div')
    .filter({ hasText: /^本次结果摘要/ })
    .first()
    .innerText()
  assert.match(candidateSummary, /失败：1 次（关键项阻断 1 次）/)
  assert.match(candidateSummary, /无法判定：0 次/)
  await page.getByText('基本信息', { exact: true }).click()
  await page.getByText('导入评测（controlled-candidate）', { exact: true }).waitFor()

  const select = page.getByLabel('对照运行', { exact: true })
  await select.waitFor()
  const optionTexts = await select.locator('option').allInnerTexts()
  assert.ok(
    optionTexts.some(
      (text) => text.includes(baseline.id.slice(0, 12)) && text.includes('同版本对比'),
    ),
    '同一构建的受控导入应标注为同版本对比',
  )
  await select.selectOption(baseline.id)
  await page.getByRole('button', { name: '计算对比' }).click()
  await page.getByText('新增失败（1 个样例）', { exact: true }).waitFor()
  await page.getByText('缺证增加（0 个样例）', { exact: true }).waitFor()
  await page.getByText(/对比方式：同版本对比（相同被测版本）/).waitFor()
  assert.equal(await page.getByText(/对比方式：不同版本对比/).count(), 0)
  await page
    .getByText(
      /ex-01-created-once：对照 通过 1\/1，失败 0，无法判定 0 → 当前 通过 0\/1，失败 1，无法判定 0/,
    )
    .waitFor()
  const changeRow = (rowId) =>
    page.getByRole('row', { name: new RegExp(`差异 assistant-outcomes/${rowId}`) })
  const exOneRow = await changeRow('ex-01-created-once').innerText()
  assert.match(exOneRow, /1\/1\s*→\s*0\/1/)
  assert.match(exOneRow, /失败 1/)
  for (const [rowId, expected] of [
    ['ex-02-created-zero', /0\/1\s*→\s*1\/1[\s\S]*有失败[\s\S]*通过 1\/1[\s\S]*失败 1[\s\S]*失败 0/],
    ['ex-03-created-twice', /0\/1\s*→\s*1\/1[\s\S]*有失败[\s\S]*通过 1\/1[\s\S]*失败 1[\s\S]*失败 0/],
    ['ex-04-missing-window', /0\/1\s*→\s*1\/1[\s\S]*有未知结果[\s\S]*通过 1\/1[\s\S]*无法判定 1[\s\S]*无法判定 0/],
  ]) {
    await changeRow(rowId).waitFor()
    assert.match(await changeRow(rowId).innerText(), expected)
  }

  for (const [rowId, expected] of [
    ['ex-01-created-once', 'issued_count=0'],
    ['ex-02-created-zero', 'issued_count=0'],
    ['ex-03-created-twice', 'issued_count=2'],
  ]) {
    await page
      .getByRole('row', { name: new RegExp(`差异 assistant-outcomes/${rowId}`) })
      .click()
    await page.getByText('观测证据', { exact: true }).waitFor()
    const evidenceText = await evidenceSectionText(page)
    assert.match(evidenceText, /assistant/)
    assert.match(evidenceText, /business/)
    assert.match(evidenceText, /claim_created=true/)
    assert.match(evidenceText, new RegExp(expected))
  }

  await page
    .getByRole('row', { name: /差异 assistant-outcomes\/ex-04-missing-window/ })
    .click()
  await page.getByText('观测证据', { exact: true }).waitFor()
  const gapText = await evidenceSectionText(page)
  assert.match(gapText, /assistant/)
  assert.match(gapText, /business/)
  assert.match(gapText, /claim_created=true/)
  assert.match(gapText, /观察窗口未覆盖完整，无法确认实际创建次数/)
  assert.doesNotMatch(gapText, /issued_count=0/)

  assert.equal(associationPosts, 0, '无问题来源的普通导入不应触发复验关联')
  const fixBuild = (await api.createBuild(demo.system.id, { build: 'controlled-import-v2' })).data
  const baselineTrials = await api.listTrials(baseline.id)
  const failingTrial = baselineTrials.items.find(
    (trial) => trial.row_id === 'ex-02-created-zero',
  )
  const baselineReportBefore = await api.getReport(baseline.id, 'analysis')
  const baselineGateBefore = await api.getGateDecision(baseline.id)
  const finding = (
    await api.request('POST', '/api/v1/findings', {
      body: {
        run_id: baseline.id,
        trial_id: failingTrial.id,
        check_id: 'created_once',
        title: '助手创建数量与业务记录不符',
      },
      expect: [201],
    })
  ).data

  function fixedObservation(rowId) {
    const original = batch('baseline').observations.find((item) => item.row_id === rowId)
    const clone = structuredClone(original)
    clone.source_id = `fixed-${rowId}`
    const business = clone.evidence.find((item) => item.source === 'business')
    business.facts = { issued_count: 1 }
    delete business.missing_reason
    return clone
  }

  await page.goto(`${root}runs/${baseline.id}`)
  await page.getByText('助手创建数量与业务记录不符', { exact: true }).waitFor()
  await page.getByRole('link', { name: '预填局部复测（目标样例）' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  const localUrl = new URL(page.url())
  assert.equal(localUrl.pathname, '/runs/import')
  assert.deepEqual([...localUrl.searchParams.keys()].sort(), ['findingId', 'selectionKind'])
  await page.waitForFunction(
    (value) => document.querySelector('#import-build')?.value === value,
    fixBuild.id,
  )
  await page.getByLabel('来源标识', { exact: true }).fill('controlled-fix-local')
  await page.getByLabel('观测记录 JSON 数组（必选）', { exact: true }).fill(
    JSON.stringify([fixedObservation('ex-02-created-zero')]),
  )
  await page.getByRole('button', { name: '开始导入' }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.doesNotMatch(page.url(), /associateFailed/)
  const localFixRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  const afterLocal = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.equal(afterLocal.retests.length, 1)
  assert.equal(afterLocal.retests[0].run_id, localFixRunId)
  assert.equal(afterLocal.retests[0].build_id, fixBuild.id)
  assert.equal(afterLocal.retests[0].state, 'PARTIAL_NOT_REPRODUCED')

  await page.goto(`${root}runs/${baseline.id}`)
  await page.getByText('问题复验记录（1）', { exact: true }).waitFor()
  await page.getByRole('link', { name: '预填全量复测' }).click()
  await page.getByText('从测试问题预填复测条件', { exact: true }).waitFor()
  const fullUrl = new URL(page.url())
  assert.equal(fullUrl.pathname, '/runs/import')
  assert.deepEqual([...fullUrl.searchParams.keys()].sort(), ['findingId', 'selectionKind'])
  const fullAlert = await page
    .getByRole('alert')
    .filter({ hasText: '从测试问题预填复测条件' })
    .innerText()
  assert.match(fullAlert, /原被测版本 controlled-import-v1/)
  assert.match(fullAlert, /已验证修复版本/)
  await page.waitForFunction(
    (value) => document.querySelector('#import-build')?.value === value,
    fixBuild.id,
  )
  await page.getByLabel('来源标识', { exact: true }).fill('controlled-fix-full')
  await page.getByLabel('观测记录 JSON 数组（必选）', { exact: true }).fill(
    JSON.stringify(
      demo.suite.spec.cases[0].rows.map((row) => fixedObservation(row.id)),
    ),
  )
  await page.getByRole('button', { name: '开始导入' }).click()
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/)
  assert.doesNotMatch(page.url(), /associateFailed/)
  const fullFixRunId = page.url().split('/runs/')[1].split(/[?#]/)[0]
  const afterFull = (
    await api.request('GET', `/api/v1/findings/${finding.id}`, { expect: [200] })
  ).data
  assert.equal(afterFull.retests.length, 2)
  assert.deepEqual(
    afterFull.retests.map((item) => [item.run_id, item.build_id, item.scope]),
    [
      [localFixRunId, fixBuild.id, 'selected'],
      [fullFixRunId, fixBuild.id, 'all'],
    ],
  )
  assert.equal(afterFull.retests[1].state, 'FULL_VERIFIED')
  assert.equal(afterFull.state, 'FULL_VERIFIED')
  assert.equal(afterFull.full_gate.decision, 'CLEAR')
  assert.equal(afterFull.full_gate.passed, 4)
  assert.equal(afterFull.full_gate.failed, 0)
  assert.equal(afterFull.full_gate.blocked, 0)
  assert.equal(associationPosts, 2)

  await page.goto(`${root}runs/${baseline.id}`)
  await page.getByText('问题复验记录（2）', { exact: true }).waitFor()
  await page.getByText('目标样例在全量中通过', { exact: true }).first().waitFor()
  await page.getByText(/通过 4 \/ 失败 0 \/ 无法判定 0 \/ 关键项阻断 0/).first().waitFor()
  assert.equal(await api.getReport(baseline.id, 'analysis'), baselineReportBefore)
  assert.deepEqual(await api.getGateDecision(baseline.id), baselineGateBefore)
})
