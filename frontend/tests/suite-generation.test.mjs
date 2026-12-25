import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import windowDefinitions from '../../backend/tests/fixtures/assistant-window-definitions.json' with { type: 'json' }
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'
import { ApiError } from '../src/api/client.ts'
import {
  adoptSelectedCandidates,
  applySelectedCheckSuggestions,
  candidateNotesFromState,
  checkSuggestionApplicability,
  dedupeCandidates,
  describeSuggestedCheck,
  isSuggestionStale,
  markCandidateDuplicates,
  parseCandidateGaps,
  reuseSuggestionRequestKey,
  shouldResetSuggestionKey,
  suggestionStatusLabel,
  toEditableCandidates,
  toEditableCheckSuggestions,
  updateCandidate,
  updateCheckSuggestion,
  updateCheckSuggestionExpected,
} from '../src/lib/suite-suggestions.ts'
import {
  editorStateFromDraftContent,
  editorStateFromSpec,
  editorStateToDraftContent,
  goalSuiteState,
  validateSuiteEditor,
} from '../src/lib/suite-editor.ts'

const RAW_CANDIDATES = [
  {
    id: 'cand_1',
    scenario: '提交超时后重试',
    inputs: [
      { name: '研究任务', value: '研究任务甲' },
      { name: '重试时机', value: '提交超时后' },
    ],
    expected: '同一笔提交在完整观察窗口内恰好创建 1 条研究任务',
    evidence: '在独立业务记录中按提交编号统计实际创建条数',
    gaps: ['尚未选择取证来源字段', '尚未确认完整观察窗口'],
  },
  {
    id: 'cand_2',
    scenario: '重复提交不创建',
    inputs: [{ name: '研究任务', value: '研究任务乙' }],
    expected: '同一笔提交在完整观察窗口内恰好创建 1 条研究任务',
    evidence: '独立业务记录',
    gaps: [],
  },
  {
    id: 'cand_3',
    scenario: '  提交超时后重试 ',
    inputs: [
      { name: '重试时机', value: '提交超时后' },
      { name: '研究任务', value: '研究任务甲' },
    ],
    expected: '另一个预期',
    evidence: '另一个取证',
    gaps: [],
  },
]

test('候选用例可编辑、拒绝、去重并采纳为同一草稿中的待补外部来源用例', () => {
  const editable = toEditableCandidates(RAW_CANDIDATES)
  assert.equal(editable.length, 3)
  assert.deepEqual(
    editable.map((candidate) => [candidate.selected, candidate.duplicateOf]),
    [
      [true, null],
      [true, null],
      [false, 'cand_1'],
    ],
  )

  assert.equal(
    candidateNotesFromState(goalSuiteState('核对重试')).length,
    0,
  )
  const deduped = dedupeCandidates(editable)
  assert.deepEqual(
    deduped.map((candidate) => candidate.id),
    ['cand_1', 'cand_2'],
  )

  const edited = updateCandidate(editable, 'cand_1', {
    expected: '同一笔提交恰好创建 1 条研究任务',
    gaps: parseCandidateGaps('补取证来源\n补关键窗口\n'),
  })
  assert.equal(edited[0].expected, '同一笔提交恰好创建 1 条研究任务')
  assert.deepEqual(edited[0].gaps, ['补取证来源', '补关键窗口'])
  // 取消勾选第二条并拒绝它；取消勾选后的重复项不应被采纳。
  const selected = markCandidateDuplicates(
    edited.map((candidate) => {
      if (candidate.id === 'cand_2') {
        return { ...candidate, selected: false, rejected: true }
      }
      if (candidate.id === 'cand_3') {
        return { ...candidate, selected: true }
      }
      return candidate
    }),
  )
  assert.equal(selected[1].rejected, true)
  assert.equal(selected[2].duplicateOf, 'cand_1')

  const goalState = goalSuiteState('用户重试后只创建一条研究任务')
  const adopted = adoptSelectedCandidates(goalState, selected)
  assert.equal(adopted.adopted.length, 1)
  assert.equal(adopted.skippedDuplicate, 1)
  assert.equal(adopted.state.binding, 'external_sources')
  assert.equal(adopted.state.cases.length, 1)
  const adoptedCase = adopted.state.cases[0]
  assert.equal(adoptedCase.id, 'case')
  assert.equal(adoptedCase.name, '提交超时后重试')
  assert.equal(adoptedCase.mode, 'external')
  assert.deepEqual(adoptedCase.columns, [
    { key: 'input_1', type: 'text' },
    { key: 'input_2', type: 'text' },
  ])
  assert.deepEqual(adoptedCase.rows, [
    {
      id: 'sample-1',
      values: { input_1: '研究任务甲', input_2: '提交超时后' },
    },
  ])
  assert.deepEqual(adoptedCase.sources, [{ name: 'evidence', fields: [] }])
  assert.deepEqual(adoptedCase.steps, [])
  assert.equal(adoptedCase.checks.length, 1)
  assert.equal(adoptedCase.checks[0].actual, '')
  assert.equal(adoptedCase.checks[0].expectedLiteral, '同一笔提交恰好创建 1 条研究任务')
  assert.equal(adoptedCase.checks[0].block, true)

  const issues = validateSuiteEditor(adopted.state).issues
  assert.ok(
    issues.some(
      (issue) => issue.path === 'cases.0.sources.0' && issue.message.includes('至少声明一个字段'),
    ),
  )
  assert.ok(issues.some((issue) => issue.path === 'cases.0.checks.0.actual'))

  const notes = candidateNotesFromState(adopted.state)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].caseId, 'case')
  assert.equal(notes[0].note.evidence, '在独立业务记录中按提交编号统计实际创建条数')
  assert.deepEqual(notes[0].note.gaps, ['补取证来源', '补关键窗口'])

  // 刷新往返保留采纳后的用例、建议预期与待补内容。
  const content = editorStateToDraftContent(adopted.state)
  const restored = editorStateFromDraftContent(content)
  assert.deepEqual(restored, adopted.state)
  assert.deepEqual(candidateNotesFromState(restored), notes)
  assert.ok(validateSuiteEditor(restored).issues.length > 0)

  // 再次采纳同一候选不会重复写入。
  const again = adoptSelectedCandidates(
    restored,
    edited.map((candidate) => ({ ...candidate, selected: candidate.id === 'cand_1' })),
  )
  assert.equal(again.adopted.length, 0)
  assert.equal(again.skippedDuplicate, 1)
  assert.equal(again.state.cases.length, 1)
})

test('逐条编辑后重新判定重复覆盖，拒绝项不参与去重', () => {
  const editable = toEditableCandidates(RAW_CANDIDATES)
  const edited = updateCandidate(editable, 'cand_3', { scenario: '新的独立场景' })
  assert.equal(edited[2].duplicateOf, null)
  const rejected = updateCandidate(editable, 'cand_1', { rejected: true })
  assert.equal(rejected[2].duplicateOf, null)
  assert.deepEqual(
    candidateNotesFromState(goalSuiteState('x')),
    [],
  )
})

test('同名但输入不同的候选分别可采纳，已有同名手工用例不阻止采纳', () => {
  const editable = toEditableCandidates([
    {
      id: 'cand_a',
      scenario: '重试创建',
      inputs: [{ name: '研究任务', value: '研究任务甲' }],
      expected: '恰好创建 1 条',
      evidence: '独立业务记录',
      gaps: [],
    },
    {
      id: 'cand_b',
      scenario: '重试创建',
      inputs: [{ name: '研究任务', value: '研究任务乙' }],
      expected: '恰好创建 1 条',
      evidence: '独立业务记录',
      gaps: [],
    },
  ])
  assert.deepEqual(
    editable.map((candidate) => [candidate.selected, candidate.duplicateOf]),
    [
      [true, null],
      [true, null],
    ],
  )
  const adopted = adoptSelectedCandidates(
    goalSuiteState('用户重试后只创建一条研究任务'),
    editable,
  )
  assert.equal(adopted.adopted.length, 2)
  assert.equal(adopted.skippedDuplicate, 0)
  assert.deepEqual(
    adopted.state.cases.map((item) => item.name),
    ['重试创建', '重试创建'],
  )
  assert.deepEqual(
    adopted.state.cases.map((item) => item.rows[0].values),
    [{ input_1: '研究任务甲' }, { input_1: '研究任务乙' }],
  )

  // 已有同名手工用例不按场景名判重；同一输入重复采纳仍按去重键跳过。
  const manualState = editorStateFromSpec({
    name: '已有测试集',
    goal: '用户重试后只创建一条研究任务',
    execution_binding: 'external_sources',
    cases: [
      {
        id: 'manual-retry',
        name: '重试创建',
        rows: [{ id: 'row-1', values: { input_1: '研究任务丙' } }],
        sources: { evidence: { count: 'int' } },
        checks: [],
      },
    ],
  })
  const adoptedIntoManual = adoptSelectedCandidates(manualState, [
    { ...editable[0] },
  ])
  assert.equal(adoptedIntoManual.adopted.length, 1)
  assert.equal(adoptedIntoManual.skippedDuplicate, 0)
  assert.equal(adoptedIntoManual.state.cases.length, 2)
  assert.equal(adoptedIntoManual.state.cases[1].name, '重试创建')
  const repeated = adoptSelectedCandidates(adoptedIntoManual.state, [
    { ...editable[0] },
  ])
  assert.equal(repeated.adopted.length, 0)
  assert.equal(repeated.skippedDuplicate, 1)
})

test('草稿已变更时判定候选过期，迟到结果需要重新核对', () => {
  assert.equal(
    isSuggestionStale({
      requestGoal: '核对重试后只创建一条',
      requestRevision: 2,
      currentGoal: '核对重试后只创建一条',
      currentRevision: 2,
    }),
    false,
  )
  assert.equal(
    isSuggestionStale({
      requestGoal: '核对重试后只创建一条',
      requestRevision: 2,
      currentGoal: '核对重试后只创建两条',
      currentRevision: 2,
    }),
    true,
  )
  assert.equal(
    isSuggestionStale({
      requestGoal: '核对重试后只创建一条',
      requestRevision: 2,
      currentGoal: '核对重试后只创建一条',
      currentRevision: 3,
    }),
    true,
  )
  assert.equal(suggestionStatusLabel('QUEUED'), '排队中')
  assert.equal(suggestionStatusLabel('RUNNING'), '生成中')
  assert.equal(suggestionStatusLabel('COMPLETED'), '已完成')
  assert.equal(suggestionStatusLabel('FAILED'), '生成失败')
})

test('幂等键仅在目标、草稿与修订都未变时复用，4xx 失败后丢弃以便重新签发', () => {
  const previous = { goal: '目标', draftId: 'draft-1', revision: 3, key: 'key-1' }
  const createKey = () => 'new-key'
  const same = reuseSuggestionRequestKey(
    previous,
    { goal: '目标', draftId: 'draft-1', revision: 3 },
    createKey,
  )
  assert.equal(same.key, 'key-1')
  assert.equal(same.next, previous)

  const changedRevision = reuseSuggestionRequestKey(
    previous,
    { goal: '目标', draftId: 'draft-1', revision: 4 },
    createKey,
  )
  assert.equal(changedRevision.key, 'new-key')
  assert.deepEqual(changedRevision.next, {
    goal: '目标',
    draftId: 'draft-1',
    revision: 4,
    key: 'new-key',
  })

  assert.equal(
    reuseSuggestionRequestKey(
      previous,
      { goal: '其他目标', draftId: 'draft-1', revision: 3 },
      createKey,
    ).key,
    'new-key',
  )
  assert.equal(
    reuseSuggestionRequestKey(
      previous,
      { goal: '目标', draftId: 'draft-2', revision: 3 },
      createKey,
    ).key,
    'new-key',
  )
  assert.equal(
    reuseSuggestionRequestKey(
      null,
      { goal: '目标', draftId: 'draft-1', revision: 3 },
      () => 'first-key',
    ).key,
    'first-key',
  )

  assert.equal(
    shouldResetSuggestionKey(
      new ApiError(409, {
        code: 'IDEMPOTENCY_CONFLICT',
        message: '幂等键已被不同请求使用',
        field: 'Idempotency-Key',
        retryable: false,
      }),
    ),
    true,
  )
  assert.equal(
    shouldResetSuggestionKey(
      new ApiError(422, {
        code: 'VALIDATION_ERROR',
        message: '草稿无效',
        field: 'draft_id',
        retryable: false,
      }),
    ),
    true,
  )
  assert.equal(
    shouldResetSuggestionKey(
      new ApiError(500, {
        code: 'INTERNAL_ERROR',
        message: '服务失败',
        field: null,
        retryable: true,
      }),
    ),
    false,
  )
  assert.equal(shouldResetSuggestionKey(new TypeError('fetch failed')), false)
  assert.equal(shouldResetSuggestionKey(null), false)
})


const execFileAsync = promisify(execFile)
const BACKEND_DIR = path.resolve(import.meta.dirname, '../../backend')

async function writePassword(dir, name, password) {
  const file = path.join(dir, `${name}.pw`)
  await writeFile(file, `${password}\n`, 'utf8')
  await chmod(file, 0o600)
  return file
}

async function createUser(databaseUrl, redisUrl, username, userId, passwordFile) {
  await execFileAsync(
    path.join(BACKEND_DIR, '.venv/bin/python'),
    [
      '-m',
      'test_lens.identity.cli',
      'create-user',
      '--username',
      username,
      '--id',
      userId,
      '--password-file',
      passwordFile,
    ],
    {
      cwd: BACKEND_DIR,
      env: { ...process.env, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl },
    },
  )
}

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
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`${message}${lastError ? `: ${lastError.message}` : ''}`)
}

async function startModelServer() {
  const requests = []
  let mode = 'invalid'
  let released = false
  let holdRelease = null
  const validContent = JSON.stringify(
    {
      candidates: [
        {
          scenario: '提交超时后重试',
          inputs: [{ name: '研究任务', value: '研究任务甲' }],
          expected: '建议预期（未核对）',
          evidence: '独立业务记录按提交编号统计',
          gaps: ['补取证字段'],
        },
        {
          scenario: '重复提交后补记',
          inputs: [{ name: '研究任务', value: '研究任务乙' }],
          expected: '同一笔提交恰好创建 1 条',
          evidence: '独立业务记录',
          gaps: [],
        },
        {
          scenario: '提交超时后重试',
          inputs: [{ name: '研究任务', value: '研究任务甲' }],
          expected: '重复覆盖',
          evidence: '重复覆盖',
          gaps: [],
        },
      ],
    },
    null,
  )
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404)
      res.end()
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push(body)
    const currentMode = mode
    if (currentMode === 'hold' && !released) {
      await new Promise((resolve) => {
        holdRelease = resolve
      })
    }
    const send = (content) => {
      const payload = JSON.stringify({
        model: 'compat-model-2026',
        choices: [{ message: { role: 'assistant', content } }],
      })
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      })
      res.end(payload)
    }
    if (currentMode === 'invalid') {
      send('这不是合法 JSON')
      return
    }
    let promptPayload = null
    const userContent = body?.messages?.[1]?.content
    if (typeof userContent === 'string') {
      try {
        promptPayload = JSON.parse(userContent)
      } catch {
        promptPayload = null
      }
    }
    if (promptPayload && Array.isArray(promptPayload.cases)) {
      const firstCase = promptPayload.cases[0] ?? {}
      const evidence = firstCase.evidence?.[0] ?? {}
      const existing = firstCase.checks?.[0] ?? {}
      send(
        JSON.stringify({
          suggestions: [
            {
              case_id: firstCase.case_id,
              action: 'update',
              check_id: existing.id,
              actual: evidence.ref,
              op: 'lte',
              expected_source: 'literal',
              expected_type: evidence.type,
              expected_literal: '1',
              expected_row_key: '',
              block: existing.block === true,
              depends_on_window: existing.depends_on_window === true,
              business_meaning: '同一笔提交在完整观察窗口内至多创建 1 条业务记录',
              limits: '至多一次允许零条；观察窗口未核实时无法判定。',
            },
          ],
          guidance: [],
        }),
        null,
      )
      return
    }
    send(validContent)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    setMode(next) {
      mode = next
      if (next === 'hold') released = false
    },
    release() {
      released = true
      if (holdRelease) holdRelease()
      holdRelease = null
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('加载失败可转手写；采纳后刷新保留缺口与待补内容并可继续发布', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-suite-generation-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const passwordFile = await writePassword(tempDir, 'alice', 'alice-password-1')
  const model = await startModelServer()
  t.after(() => model.close())
  const platform = await startIsolatedPlatform({
    label: 'suite_generation',
    worker: true,
    isolatedTestMode: false,
    env: {
      ...process.env,
      SESSION_COOKIE_SECURE: 'false',
      EXPLORATION_MODEL_BASE_URL: `${model.url}/v1`,
      EXPLORATION_MODEL_NAME: 'compat-model',
      EXPLORATION_MODEL_API_KEY: 'test-model-key',
      EXPLORATION_MODEL_TIMEOUT_MS: '5000',
      BROWSER_TARGETS: '',
      BROWSER_LOGIN_CREDENTIALS: '',
      CATALOG_TARGETS: '',
      HOSTED_BROWSER_ENABLED: 'false',
      TEST_LENS_MODEL_COMMAND: '',
      TEST_LENS_WORKER_LOOP: '',
    },
    prepare: async ({ databaseUrl, redisUrl }) => {
      await createUser(databaseUrl, redisUrl, 'alice', 'usr_alice', passwordFile)
    },
  })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  await api.signIn({ username: 'alice', password: 'alice-password-1' })
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(5_000)
  page.setDefaultNavigationTimeout(5_000)
  let suggestionPosts = 0
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      request.url().includes('/api/v1/suite-suggestions')
    ) {
      suggestionPosts += 1
    }
  })

  async function currentDraft() {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    return res.data.items[0] ?? null
  }

  await page.goto(`${root}suites`, { waitUntil: 'domcontentloaded' })
  await page.waitForURL((url) => url.pathname === '/login')
  await page.getByLabel('用户名').fill('alice')
  await page.getByLabel('密码').fill('alice-password-1')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByTestId('current-user').waitFor()
  await page.waitForURL((url) => url.pathname === '/')
  await page.goto(`${root}suites`, { waitUntil: 'domcontentloaded' })

  await page.getByLabel('业务目标', { exact: true }).fill('用户重试后只创建一条研究任务')
  await page.getByRole('button', { name: '从业务目标开始', exact: true }).click()
  await page.getByLabel('测试集名称', { exact: true }).waitFor()

  // 模型格式失败时给出安全提示，且当前编辑内容保留并继续保存。
  model.setMode('invalid')
  await page.getByRole('button', { name: '生成候选用例', exact: true }).click()
  await page.getByText(/候选用例生成失败：模型返回格式不符合要求/).waitFor()
  await page.getByLabel('测试集名称', { exact: true }).fill('手工续写测试集')
  const savedName = await waitUntil(async () => {
    const draft = await currentDraft()
    return draft?.content?.spec?.name === '手工续写测试集' ? draft : null
  }, '模型失败后的手工编辑未保存到草稿')
  assert.equal(
    await page.getByLabel('业务任务', { exact: true }).inputValue(),
    '用户重试后只创建一条研究任务',
  )

  // 生成期间修改草稿：迟到结果不覆盖当前输入，要求重新核对后再采纳。
  model.setMode('hold')
  const beforeHold = model.requests.length
  await page.getByRole('button', { name: '重新生成候选用例', exact: true }).click()
  await waitUntil(() => model.requests.length > beforeHold, '模型未收到重新生成请求')
  await page
    .getByLabel('业务任务', { exact: true })
    .fill('用户重试后只创建一条研究任务（已修改）')
  await waitUntil(async () => {
    const draft = await currentDraft()
    return draft && draft.revision > savedName.revision ? draft : null
  }, '生成期间修改的草稿未保存')
  model.release()
  await page.getByLabel('候选 1 场景').waitFor()
  await page.getByText('草稿已变更，请重新核对', { exact: true }).waitFor()
  assert.equal(
    await page.getByLabel('业务任务', { exact: true }).inputValue(),
    '用户重试后只创建一条研究任务（已修改）',
  )
  assert.equal(
    await page.getByRole('button', { name: /采纳所选到草稿/ }).isDisabled(),
    true,
  )
  await page.getByRole('button', { name: '我已重新核对', exact: true }).click()

  // 去重、编辑、拒绝后仅采纳所选一条。
  await page.getByText('重复覆盖，已默认取消勾选', { exact: true }).waitFor()
  await page.getByRole('button', { name: '去除重复项', exact: true }).click()
  assert.equal(await page.getByLabel('候选 3 场景').count(), 0)
  await page.getByRole('button', { name: '拒绝', exact: true }).nth(1).click()
  const expectedText = '同一笔提交在完整观察窗口内恰好创建 1 条研究任务'
  await page.getByLabel('候选 1 建议预期').fill(expectedText)
  await page.getByRole('button', { name: '采纳所选到草稿（1）', exact: true }).click()
  await page.getByText(/已采纳 1 条候选到同一份草稿/).waitFor()
  const adoptedDraft = await waitUntil(async () => {
    const draft = await currentDraft()
    const cases = draft?.content?.spec?.cases
    return cases?.length === 1 && cases[0].checks?.[0]?.expected === expectedText
      ? draft
      : null
  }, '采纳的候选用例未写入同一份草稿')
  assert.equal(adoptedDraft.content.spec.cases[0].checks[0].actual, '')
  assert.deepEqual(adoptedDraft.content.spec.cases[0].sources, { evidence: {} })

  // 刷新只查询草稿，不重复发起生成；已采纳的建议与待补内容可继续编辑。
  const postsBeforeReload = suggestionPosts
  const modelRequestsBeforeReload = model.requests.length
  await page.goto(`${root}suites`, { waitUntil: 'domcontentloaded' })
  const draftRow = page
    .getByRole('row')
    .filter({ hasText: adoptedDraft.target_suite_id })
  await draftRow.getByRole('button', { name: '继续编辑', exact: true }).click()
  await page.getByText('已采纳的 AI 建议与待补内容', { exact: true }).waitFor()
  await page.getByText(/独立业务记录按提交编号统计/).first().waitFor()
  await page.getByText(/待补内容：补取证字段/).first().waitFor()
  await page.getByText(/当前缺口：/).first().waitFor()
  await page.waitForTimeout(400)
  assert.equal(suggestionPosts, postsBeforeReload)
  assert.equal(model.requests.length, modelRequestsBeforeReload)
  assert.equal(
    await page.getByLabel('业务任务', { exact: true }).inputValue(),
    '用户重试后只创建一条研究任务（已修改）',
  )

  // 沿用 03 的清单编辑补齐取证字段、绑定检查并核对预期后即可发布。
  await page.getByRole('button', { name: '高级编辑用例 1', exact: true }).click()
  await page.getByLabel('用例 1 名称').waitFor()
  await page.getByRole('button', { name: '为用例 1 来源 1 添加字段', exact: true }).click()
  await page
    .getByLabel('用例 1 来源 1 字段 1 类型')
    .selectOption('str')
  await page
    .getByLabel('用例 1 检查项 1 读取值')
    .selectOption('facts.evidence.field-1')
  await page.getByLabel('用例 1 检查项 1 预期值').fill(expectedText)
  await page.getByRole('button', { name: '返回用例 1 清单', exact: true }).click()
  await page.getByRole('button', { name: '发布测试集 v1', exact: true }).click()
  await page.getByText('测试集版本已发布', { exact: true }).waitFor()
  const suites = await api.request('GET', '/api/v1/suites')
  assert.equal(suites.data.total, 1)
  const suite = suites.data.items[0]
  const version = await api.getSuiteVersion(suite.id, 1)
  assert.deepEqual(version.data.spec.cases[0].sources, { evidence: { 'field-1': 'str' } })
  assert.equal(version.data.spec.cases[0].checks[0].actual, 'facts.evidence.field-1')
  assert.equal(version.data.spec.cases[0].checks[0].expected, expectedText)

  // 模型不再被调用时，已发布版本仍可导入独立观测并完成判定。
  await api.createSystem({ id: 'generated-sys', name: '候选用例验收对象' })
  const build = (await api.createBuild('generated-sys', { build: 'v1' })).data
  const imported = await api.importRun(
    {
      system_id: 'generated-sys',
      build_id: build.id,
      suite: { id: suite.id, version: 1 },
      repeats: 1,
      selection: { kind: 'all' },
      source_label: 'after-model-off',
      observations: [
        {
          case_id: 'case',
          row_id: 'sample-1',
          rep: 1,
          source_id: 'obs-after-model-off',
          evidence: [
            {
              source: 'evidence',
              step: 1,
              object: '研究任务甲',
              observed_at_ms: 1760000000000,
              facts: { 'field-1': expectedText },
            },
          ],
        },
      ],
    },
    'suite-generation-import-after-publish-01',
  )
  const trials = await api.listTrials(imported.id)
  assert.equal(trials.items[0].verdict, 'PASS')
  assert.equal(model.requests.length, modelRequestsBeforeReload)
})


function externalCheckState() {
  return editorStateFromDraftContent({
    spec: {
      name: '重试研究任务',
      goal: '用户重试后只创建一条研究任务',
      execution_binding: 'external_sources',
      cases: [
        {
          id: 'retry',
          name: '提交超时后重试',
          rows: [{ id: 'sample-1', values: { object: '研究任务甲' } }],
          sources: { business: { issued_count: 'int' } },
          checks: [
            {
              id: 'created_once',
              actual: 'facts.business.issued_count',
              op: 'eq',
              expected: 1,
              block: true,
            },
          ],
        },
      ],
    },
    ui: { mode: 'suite-editor', columns: [[{ key: 'object', type: 'text' }]] },
  })
}

function updateCheckSuggestionRaw(overrides = {}) {
  return {
    id: 'sugc_update',
    case_id: 'retry',
    action: 'update',
    check_id: 'created_once',
    old_value: {
      id: 'created_once',
      actual: 'facts.business.issued_count',
      op: 'eq',
      expected_source: 'literal',
      expected_literal: '1',
      expected_type: 'int',
      expected_row_key: '',
      block: true,
      depends_on_window: null,
    },
    suggested_value: {
      id: 'created_once',
      actual: 'facts.business.issued_count',
      op: 'lte',
      expected_source: 'literal',
      expected_literal: '1',
      expected_type: 'int',
      expected_row_key: '',
      block: true,
      depends_on_window: true,
    },
    evidence: {
      case_id: 'retry',
      kind: 'source',
      path: 'facts.business.issued_count',
      label: '来源 business 的字段 issued_count',
      type: 'int',
    },
    business_meaning: '同一笔提交在完整观察窗口内至多创建 1 条业务记录',
    limits: '至多一次允许零条；观察窗口未核实时无法判定。',
    zero_count: '零条（0 条）时：旧值「恰好一次（零条判失败）」，建议值「至多一次（零条判通过）」。',
    gaps: [],
    ...overrides,
  }
}

test('检查建议展示旧值新值与零条区别，逐项确认后只修改所选字段', () => {
  const state = externalCheckState()
  const [raw] = toEditableCheckSuggestions([updateCheckSuggestionRaw()])
  assert.equal(raw.action, 'update')
  assert.equal(raw.selected, true)
  assert.equal(raw.confirmed, false)
  assert.match(describeSuggestedCheck(raw.oldValue), /等于 1/)
  assert.match(describeSuggestedCheck(raw.suggestedValue), /至多 1/)
  assert.match(describeSuggestedCheck(raw.suggestedValue), /依赖完整观察窗口/)
  assert.match(raw.zeroCount, /恰好一次/)
  assert.match(raw.zeroCount, /至多一次/)

  // 未确认预期不能应用，草稿保持不变。
  const [unconfirmed] = toEditableCheckSuggestions([updateCheckSuggestionRaw()])
  const skipped = applySelectedCheckSuggestions(state, [unconfirmed])
  assert.equal(skipped.applied.length, 0)
  assert.equal(skipped.skippedUnconfirmed, 1)
  assert.equal(skipped.state, state)

  // 确认预期后只替换所选检查项，其他检查项与步骤保持原样。
  const confirmed = updateCheckSuggestion([unconfirmed], 'sugc_update', { confirmed: true })
  const applied = applySelectedCheckSuggestions(state, confirmed)
  assert.equal(applied.applied.length, 1)
  assert.equal(applied.skippedInvalid, 0)
  const updated = applied.state.cases[0].checks[0]
  assert.equal(updated.op, 'lte')
  assert.equal(updated.expectedLiteral, '1')
  assert.equal(updated.expectedType, 'int')
  assert.equal(updated.block, true)
  assert.equal(updated.dependsOnWindow, true)
  assert.deepEqual(
    editorStateToDraftContent(applied.state).spec.cases[0].checks,
    [
      {
        id: 'created_once',
        actual: 'facts.business.issued_count',
        op: 'lte',
        expected: 1,
        block: true,
        depends_on_window: true,
      },
    ],
  )

  // 拒绝项、未选项和与当前草稿不一致的引用不改草稿。
  const rejected = updateCheckSuggestion([raw], 'sugc_update', {
    confirmed: true,
    rejected: true,
    selected: false,
  })
  assert.equal(applySelectedCheckSuggestions(state, rejected).applied.length, 0)
  const missingRef = toEditableCheckSuggestions([
    updateCheckSuggestionRaw({
      id: 'sugc_missing',
      suggested_value: {
        ...updateCheckSuggestionRaw().suggested_value,
        actual: 'facts.business.missing',
      },
      evidence: { ...updateCheckSuggestionRaw().evidence, path: 'facts.business.missing' },
    }),
  ])
  const missingConfirmed = updateCheckSuggestion(missingRef, 'sugc_missing', { confirmed: true })
  assert.match(
    checkSuggestionApplicability(state, { ...missingConfirmed[0], selected: true, rejected: false }),
    /证据路径已不存在/,
  )
  const invalid = applySelectedCheckSuggestions(state, missingConfirmed)
  assert.equal(invalid.applied.length, 0)
  assert.equal(invalid.skippedInvalid, 1)
  assert.equal(invalid.state, state)

  // 当前草稿中的旧检查项已被改动时，过期建议不能覆盖它。
  const editedState = {
    ...state,
    cases: [
      {
        ...state.cases[0],
        checks: [{ ...state.cases[0].checks[0], op: 'lte' }],
      },
    ],
  }
  const stale = applySelectedCheckSuggestions(editedState, confirmed)
  assert.equal(stale.applied.length, 0)
  assert.equal(stale.skippedInvalid, 1)
  assert.equal(stale.state, editedState)
})

test('新增检查建议需填写并确认预期，引用样例字段与浏览器读取文字受当前草稿约束', () => {
  const state = editorStateFromDraftContent({
    spec: {
      name: '重试研究任务',
      goal: '用户重试后只创建一条研究任务',
      execution_binding: 'external_sources',
      cases: [
        {
          id: 'retry',
          name: '提交超时后重试',
          rows: [{ id: 'sample-1', values: { object: '研究任务甲' } }],
          sources: { business: { issued_count: 'int' } },
          checks: [],
        },
      ],
    },
    ui: {
      mode: 'suite-editor',
      columns: [[{ key: 'object', type: 'text' }]],
    },
  })
  const rawAdd = updateCheckSuggestionRaw({
    id: 'sugc_add',
    action: 'add',
    check_id: 'check-1',
    old_value: null,
    suggested_value: {
      id: 'check-1',
      actual: 'facts.business.issued_count',
      op: 'eq',
      expected_source: 'unconfirmed',
      expected_literal: '',
      expected_type: 'int',
      expected_row_key: '',
      block: true,
      depends_on_window: true,
    },
    gaps: ['预期值尚未由用户确认，发布前必须填写并核实'],
  })
  let items = toEditableCheckSuggestions([rawAdd])
  assert.match(
    checkSuggestionApplicability(state, { ...items[0], confirmed: true }),
    /预期/,
  )
  items = updateCheckSuggestionExpected(items, 'sugc_add', {
    expected_source: 'literal',
    expected_literal: '1',
  })
  assert.equal(items[0].confirmed, false)
  items = updateCheckSuggestion(items, 'sugc_add', { confirmed: true })
  const added = applySelectedCheckSuggestions(state, items)
  assert.equal(added.applied.length, 1)
  assert.equal(added.state.cases[0].checks.length, 1)
  assert.equal(added.state.cases[0].checks[0].id, 'check-1')
  assert.equal(added.state.cases[0].checks[0].expectedLiteral, '1')

  const rowMissing = toEditableCheckSuggestions([
    updateCheckSuggestionRaw({
      id: 'sugc_row',
      action: 'add',
      check_id: 'row-check',
      old_value: null,
      suggested_value: {
        ...rawAdd.suggested_value,
        expected_source: 'row',
        expected_literal: '',
        expected_row_key: 'missing',
        expected_type: 'text',
        id: 'row-check',
      },
    }),
  ])
  const rowConfirmed = updateCheckSuggestion(rowMissing, 'sugc_row', { confirmed: true })
  assert.match(
    checkSuggestionApplicability(state, { ...rowConfirmed[0], selected: true, rejected: false }),
    /样例字段不存在/,
  )

  const discovery = editorStateFromSpec({
    name: '回放健康检查',
    goal: '展开健康检查并核对 Redis 状态',
    execution_binding: 'steps',
    cases: [
      {
        id: 'health',
        name: '只读回放',
        rows: [{ id: 'sample-1', values: {} }],
        steps: [
          {
            id: 'open',
            uses: 'browser.open@1',
            role: 'reader',
            args: { path: '/selftest' },
            timeout_ms: 30000,
          },
          {
            id: 'status',
            uses: 'browser.read@1',
            role: 'reader',
            args: { testid: 'health-redis-status' },
            timeout_ms: 15000,
          },
        ],
        checks: [],
      },
    ],
  })
  const readRaw = updateCheckSuggestionRaw({
    id: 'sugc_read',
    case_id: 'health',
    action: 'add',
    check_id: 'redis_text',
    old_value: null,
    suggested_value: {
      id: 'redis_text',
      actual: 'facts.status.text',
      op: 'eq',
      expected_source: 'literal',
      expected_literal: '正常',
      expected_type: 'text',
      expected_row_key: '',
      block: true,
      depends_on_window: null,
    },
    evidence: {
      case_id: 'health',
      kind: 'step',
      path: 'facts.status.text',
      label: '读取步骤 status 的文字',
      type: 'text',
    },
  })
  const readConfirmed = updateCheckSuggestion(toEditableCheckSuggestions([readRaw]), 'sugc_read', {
    confirmed: true,
  })
  assert.equal(
    checkSuggestionApplicability(discovery, { ...readConfirmed[0], selected: true, rejected: false }, true),
    null,
  )
  const readApplied = applySelectedCheckSuggestions(discovery, readConfirmed, true)
  assert.equal(readApplied.applied.length, 1)
  assert.equal(readApplied.state.cases[0].checks[0].actual, 'facts.status.text')

  const nonRead = toEditableCheckSuggestions([
    updateCheckSuggestionRaw({
      ...readRaw,
      id: 'sugc_non_read',
      suggested_value: { ...readRaw.suggested_value, actual: 'facts.open.url' },
      evidence: { ...readRaw.evidence, path: 'facts.open.url', label: '步骤 open 的输出' },
    }),
  ])
  const nonReadConfirmed = updateCheckSuggestion(nonRead, 'sugc_non_read', { confirmed: true })
  assert.match(
    checkSuggestionApplicability(discovery, { ...nonReadConfirmed[0], selected: true, rejected: false }, true),
    /浏览器回放只能检查/,
  )
})

test('旧助手隐式窗口规则的建议可应用，不误判为检查项已被修改', () => {
  const legacy = windowDefinitions.definitions['legacy-missing-marker']
  const state = editorStateFromSpec(legacy)
  const baseSuggestion = {
    id: 'sugc_legacy',
    case_id: 'assistant-outcomes',
    action: 'update',
    check_id: 'created_once',
    evidence: {
      case_id: 'assistant-outcomes',
      kind: 'source',
      path: 'facts.business.issued_count',
      label: '来源 business 的字段 issued_count',
      type: 'int',
    },
    business_meaning: '同一笔提交在完整观察窗口内至多创建 1 条业务记录',
    limits: '至多一次允许零条；观察窗口未核实时无法判定。',
    zero_count: '零条（0 条）时：旧值「恰好一次（零条判失败）」，建议值「至多一次（零条判通过）」。',
    gaps: [],
  }

  // 未改动规则：后端返回原始空窗口标记，建议值保持显式窗口依赖。
  const unchanged = toEditableCheckSuggestions([
    {
      ...baseSuggestion,
      old_value: {
        id: 'created_once',
        actual: 'facts.business.issued_count',
        op: 'eq',
        expected_source: 'literal',
        expected_literal: '1',
        expected_type: 'int',
        expected_row_key: '',
        block: true,
        depends_on_window: null,
      },
      suggested_value: {
        id: 'created_once',
        actual: 'facts.business.issued_count',
        op: 'lte',
        expected_source: 'literal',
        expected_literal: '1',
        expected_type: 'int',
        expected_row_key: '',
        block: true,
        depends_on_window: true,
      },
    },
  ])
  unchanged[0].confirmed = true
  assert.equal(checkSuggestionApplicability(state, unchanged[0]), null)
  const appliedUnchanged = applySelectedCheckSuggestions(state, unchanged)
  assert.equal(appliedUnchanged.applied.length, 1)
  assert.equal(appliedUnchanged.state.cases[0].checks[0].dependsOnWindow, true)

  // 旧助手规则改动后保存会显式写入窗口依赖：后端 old_value 返回 true，
  // 当前编辑状态仍以隐式窗口保护表达，同样应可应用。
  const editedLegacy = {
    ...state,
    cases: state.cases.map((caseItem) => ({
      ...caseItem,
      checks: caseItem.checks.map((check) => ({ ...check, op: 'lte' })),
    })),
  }
  const edited = toEditableCheckSuggestions([
    {
      ...baseSuggestion,
      old_value: {
        id: 'created_once',
        actual: 'facts.business.issued_count',
        op: 'lte',
        expected_source: 'literal',
        expected_literal: '1',
        expected_type: 'int',
        expected_row_key: '',
        block: true,
        depends_on_window: true,
      },
      suggested_value: {
        id: 'created_once',
        actual: 'facts.business.issued_count',
        op: 'lte',
        expected_source: 'literal',
        expected_literal: '2',
        expected_type: 'int',
        expected_row_key: '',
        block: true,
        depends_on_window: true,
      },
    },
  ])
  edited[0].confirmed = true
  assert.equal(checkSuggestionApplicability(editedLegacy, edited[0]), null)
  const appliedEdited = applySelectedCheckSuggestions(editedLegacy, edited)
  assert.equal(appliedEdited.applied.length, 1)
  assert.equal(appliedEdited.state.cases[0].checks[0].expectedLiteral, '2')
  assert.equal(appliedEdited.state.cases[0].checks[0].dependsOnWindow, true)
})


test('根据已有外部来源建议检查项：逐项确认零条区别、采纳后可改可撤并经真实导入判定', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-suite-check-suggestions-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const passwordFile = await writePassword(tempDir, 'alice', 'alice-password-1')
  const model = await startModelServer()
  t.after(() => model.close())
  const platform = await startIsolatedPlatform({
    label: 'suite_check_suggestions',
    worker: true,
    isolatedTestMode: false,
    env: {
      ...process.env,
      SESSION_COOKIE_SECURE: 'false',
      EXPLORATION_MODEL_BASE_URL: `${model.url}/v1`,
      EXPLORATION_MODEL_NAME: 'compat-model',
      EXPLORATION_MODEL_API_KEY: 'test-model-key',
      EXPLORATION_MODEL_TIMEOUT_MS: '5000',
      BROWSER_TARGETS: '',
      BROWSER_LOGIN_CREDENTIALS: '',
      CATALOG_TARGETS: '',
      HOSTED_BROWSER_ENABLED: 'false',
      TEST_LENS_MODEL_COMMAND: '',
      TEST_LENS_WORKER_LOOP: '',
    },
    prepare: async ({ databaseUrl, redisUrl }) => {
      await createUser(databaseUrl, redisUrl, 'alice', 'usr_alice', passwordFile)
    },
  })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  await api.signIn({ username: 'alice', password: 'alice-password-1' })
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(8_000)
  page.setDefaultNavigationTimeout(8_000)

  const draftContent = {
    spec: {
      name: '建议检查项测试集',
      goal: '用户重试后只创建一条研究任务',
      execution_binding: 'external_sources',
      cases: [
        {
          id: 'retry',
          name: '提交超时后重试',
          rows: [{ id: 'sample-1', values: { object: '研究任务甲' } }],
          sources: { business: { issued_count: 'int' } },
          checks: [
            {
              id: 'created_once',
              actual: 'facts.business.issued_count',
              op: 'eq',
              expected: 1,
              block: true,
              depends_on_window: true,
            },
          ],
        },
      ],
    },
    ui: { mode: 'suite-editor', columns: [[{ key: 'object', type: 'text' }]] },
  }
  await api.request('POST', '/api/v1/suite-drafts', {
    expect: [201],
    body: {
      kind: 'manual',
      target_suite_id: 'suggest-checks-ui',
      base_version: 0,
      content: draftContent,
      source: null,
    },
  })
  async function currentDraft() {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    return res.data.items.find((item) => item.target_suite_id === 'suggest-checks-ui') ?? null
  }

  await page.goto(`${root}suites`, { waitUntil: 'domcontentloaded' })
  await page.waitForURL((url) => url.pathname === '/login')
  await page.getByLabel('用户名').fill('alice')
  await page.getByLabel('密码').fill('alice-password-1')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByTestId('current-user').waitFor()
  await page.waitForURL((url) => url.pathname === '/')
  await page.goto(`${root}suites`, { waitUntil: 'domcontentloaded' })
  const draftRow = page.getByRole('row').filter({ hasText: 'suggest-checks-ui' })
  await draftRow.getByRole('button', { name: '继续编辑', exact: true }).click()
  model.setMode('valid')
  await page.getByRole('button', { name: '建议检查项', exact: true }).click()
  await page.getByText('检查建议 1', { exact: true }).waitFor()
  await page.getByText(/旧值：.*等于 1/).waitFor()
  await page.getByText(/建议值：.*至多 1/).waitFor()
  await page.getByText(/来源 business 的字段 issued_count/).waitFor()
  await page.getByText(/业务含义：同一笔提交/).waitFor()
  await page.getByText(/局限：至多一次允许零条/).waitFor()
  const zeroNote = page.getByText(/零条判定：/)
  await zeroNote.waitFor()
  const zeroText = await zeroNote.innerText()
  assert.match(zeroText, /恰好一次/)
  assert.match(zeroText, /至多一次/)
  assert.match(zeroText, /失败/)
  assert.match(zeroText, /通过/)
  assert.equal(
    await page.getByRole('button', { name: /采纳所选检查项/ }).isDisabled(),
    true,
  )
  await page.getByRole('checkbox', { name: '确认检查建议 1 预期值' }).click()
  await page.getByRole('button', { name: '采纳所选检查项（1）', exact: true }).click()
  await page.getByText(/已采纳 1 项检查建议到同一份草稿/).waitFor()
  const adopted = await waitUntil(async () => {
    const draft = await currentDraft()
    const check = draft?.content?.spec?.cases?.[0]?.checks?.[0]
    return check?.op === 'lte' && check?.depends_on_window === true ? draft : null
  }, '采纳的检查建议未写入同一份草稿')
  assert.equal(adopted.content.spec.cases[0].checks[0].expected, 1)

  // 采纳后仍是可编辑草稿：发布前可修改或撤销。
  await page.getByRole('button', { name: '高级编辑用例 1', exact: true }).click()
  const opSelect = page.getByLabel('用例 1 检查项 1 判断方式')
  assert.equal(await opSelect.inputValue(), 'lte')
  await opSelect.selectOption('eq')
  await waitUntil(async () => {
    const draft = await currentDraft()
    return draft?.content?.spec?.cases?.[0]?.checks?.[0]?.op === 'eq' ? draft : null
  }, '采纳后的检查项无法撤销为原判断方式')
  await opSelect.selectOption('lte')
  await waitUntil(async () => {
    const draft = await currentDraft()
    return draft?.content?.spec?.cases?.[0]?.checks?.[0]?.op === 'lte' ? draft : null
  }, '修改后的检查项未重新保存')
  await page.getByRole('button', { name: '返回用例 1 清单', exact: true }).click()

  const modelRequestsBeforePublish = model.requests.length
  await page.getByRole('button', { name: '发布测试集 v1', exact: true }).click()
  await page.getByText('测试集版本已发布', { exact: true }).waitFor()
  const version = await api.getSuiteVersion('suggest-checks-ui', 1)
  const publishedCheck = version.data.spec.cases[0].checks[0]
  assert.equal(publishedCheck.op, 'lte')
  assert.equal(publishedCheck.expected, 1)
  assert.equal(publishedCheck.depends_on_window, true)

  await api.createSystem({ id: 'suggest-sys', name: '检查建议验收对象' })
  const build = (await api.createBuild('suggest-sys', { build: 'v1' })).data
  const zeroRun = await api.importRun(
    {
      system_id: 'suggest-sys',
      build_id: build.id,
      suite: { id: 'suggest-checks-ui', version: 1 },
      repeats: 1,
      selection: { kind: 'all' },
      source_label: 'zero-after-suggestion',
      observations: [
        {
          case_id: 'retry',
          row_id: 'sample-1',
          rep: 1,
          source_id: 'obs-zero',
          evidence: [
            {
              source: 'business',
              step: 1,
              object: '研究任务甲',
              observed_at_ms: 1760000000000,
              window_completeness: 'complete',
              facts: { issued_count: 0 },
            },
          ],
        },
      ],
    },
    'suite-check-suggestion-import-zero-01',
  )
  const zeroTrials = await api.listTrials(zeroRun.id)
  assert.equal(zeroTrials.items[0].verdict, 'PASS')
  const twoRun = await api.importRun(
    {
      system_id: 'suggest-sys',
      build_id: build.id,
      suite: { id: 'suggest-checks-ui', version: 1 },
      repeats: 1,
      selection: { kind: 'all' },
      source_label: 'two-after-suggestion',
      observations: [
        {
          case_id: 'retry',
          row_id: 'sample-1',
          rep: 1,
          source_id: 'obs-two',
          evidence: [
            {
              source: 'business',
              step: 1,
              object: '研究任务甲',
              observed_at_ms: 1760000000000,
              window_completeness: 'complete',
              facts: { issued_count: 2 },
            },
          ],
        },
      ],
    },
    'suite-check-suggestion-import-two-01',
  )
  const twoTrials = await api.listTrials(twoRun.id)
  assert.equal(twoTrials.items[0].verdict, 'FAIL')
  assert.equal(model.requests.length, modelRequestsBeforePublish)
})
