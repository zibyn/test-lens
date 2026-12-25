import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'
import {
  adoptSelectedCandidates,
  candidateNotesFromState,
  dedupeCandidates,
  isSuggestionStale,
  markCandidateDuplicates,
  parseCandidateGaps,
  suggestionStatusLabel,
  toEditableCandidates,
  updateCandidate,
} from '../src/lib/suite-suggestions.ts'
import {
  editorStateFromDraftContent,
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
