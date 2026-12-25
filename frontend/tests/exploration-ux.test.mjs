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
import { loadHistorySamples } from '../../runner/lib/history-samples.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'

const execFileAsync = promisify(execFile)
const BACKEND_DIR = path.resolve(import.meta.dirname, '../../backend')
const PYTHON = path.join(BACKEND_DIR, '.venv/bin/python')
const SEED_EXECUTION_SCRIPT = `import asyncio, json, os
from test_lens.exploration.models import ExplorationExecutionModel, ExplorationRequestModel
from test_lens.identity.models import UserModel  # noqa: F401
from test_lens.shared.db import async_session_factory, engine

payload = json.loads(os.environ["SEED_PAYLOAD"])

async def main():
    now = payload["now"]
    async with async_session_factory() as session:
        async with session.begin():
            session.add(
                ExplorationRequestModel(
                    id=payload["request_id"],
                    url=payload["url"],
                    goal=payload["goal"],
                    budget={"max_steps": 20, "max_model_calls": 24, "max_duration_ms": 270000},
                    target_id=None,
                    owner_user_id=None,
                    request_key=None,
                    request_sha=None,
                    created_ms=now,
                )
            )
            await session.flush()
            session.add(
                ExplorationExecutionModel(
                    request_id=payload["request_id"],
                    owner_user_id=None,
                    target_id=None,
                    state="FINISHED",
                    epoch=1,
                    worker_id="seed-worker",
                    lease_until_ms=None,
                    dispatched_ms=now + 1,
                    progress=payload["progress"],
                    model_version="compat-model",
                    executor_version="seed-executor",
                    model_calls=payload["progress"]["model_calls"],
                    stop_reason=payload["stop_reason"],
                    stop_detail=payload["stop_detail"],
                    created_ms=now,
                    started_ms=now + 1,
                    ended_ms=now + 2,
                )
            )
    await engine.dispose()

asyncio.run(main())
`

async function seedExecution(databaseUrl, payload) {
  await execFileAsync(PYTHON, ['-c', SEED_EXECUTION_SCRIPT], {
    cwd: BACKEND_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl, SEED_PAYLOAD: JSON.stringify(payload) },
  })
}

const SEED_EXPLORATION_ARTIFACT_SCRIPT = `import asyncio, base64, hashlib, json, os
from test_lens.exploration.models import ExplorationArtifactModel
from test_lens.identity.models import UserModel  # noqa: F401
from test_lens.shared import storage
from test_lens.shared.db import async_session_factory, engine

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)
payload = json.loads(os.environ["SEED_PAYLOAD"])

async def main():
    async with async_session_factory() as session:
        async with session.begin():
            for item in payload["artifacts"]:
                object_key = f"exploration-artifacts/{payload['request_id']}/1/{item['id']}"
                await storage.put_bytes(object_key, PNG, "image/png")
                session.add(
                    ExplorationArtifactModel(
                        id=item["id"],
                        request_id=payload["request_id"],
                        owner_user_id=None,
                        epoch=1,
                        step_id=item["step_id"],
                        media_type="image/png",
                        object_key=object_key,
                        sha256=hashlib.sha256(PNG).hexdigest(),
                        bytes=len(PNG),
                        created_ms=item["created_ms"],
                    )
                )
    await engine.dispose()

asyncio.run(main())
`

async function seedExplorationArtifacts(databaseUrl, payload) {
  await execFileAsync(PYTHON, ['-c', SEED_EXPLORATION_ARTIFACT_SCRIPT], {
    cwd: BACKEND_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl, SEED_PAYLOAD: JSON.stringify(payload) },
  })
}

const SEED_QUESTION_SCRIPT = `import asyncio, json, os
from test_lens.exploration.models import (
    ExplorationExecutionModel,
    ExplorationInteractionModel,
    ExplorationRequestModel,
)
from test_lens.identity.models import UserModel  # noqa: F401
from test_lens.shared.db import async_session_factory, engine

payload = json.loads(os.environ["SEED_PAYLOAD"])

async def main():
    now = payload["now"]
    async with async_session_factory() as session:
        async with session.begin():
            session.add(
                ExplorationRequestModel(
                    id=payload["request_id"],
                    url=payload["url"],
                    goal=payload["goal"],
                    budget={"max_steps": 20, "max_model_calls": 24, "max_duration_ms": 270000},
                    target_id=None,
                    owner_user_id=None,
                    request_key=None,
                    request_sha=None,
                    created_ms=now,
                )
            )
            await session.flush()
            session.add(
                ExplorationExecutionModel(
                    request_id=payload["request_id"],
                    owner_user_id=None,
                    target_id=None,
                    state=payload.get("state", "RUNNING"),
                    epoch=1,
                    worker_id="seed-worker",
                    lease_until_ms=now + 60000,
                    dispatched_ms=now + 1,
                    progress={"steps": 1, "model_calls": 1, "last_action": "model"},
                    model_version="compat-model",
                    executor_version="seed-executor",
                    model_calls=1,
                    stop_reason=None,
                    stop_detail=None,
                    created_ms=now,
                    started_ms=now + 1,
                    ended_ms=None,
                )
            )
            if payload.get("interaction", True):
                session.add(
                    ExplorationInteractionModel(
                        id=payload["interaction_id"],
                        request_id=payload["request_id"],
                        owner_user_id=None,
                        epoch=1,
                        kind=payload.get("kind", "question"),
                        state="PENDING",
                        question=payload["question"],
                        reason=payload["reason"],
                        options=payload["options"],
                        intent=None,
                        reply_text=None,
                        reply_sha=None,
                        created_ms=now + 2,
                        expires_ms=now + 60000,
                        resolved_ms=None,
                    )
                )
    await engine.dispose()

asyncio.run(main())
`

async function seedQuestion(databaseUrl, payload) {
  await execFileAsync(PYTHON, ['-c', SEED_QUESTION_SCRIPT], {
    cwd: BACKEND_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl, SEED_PAYLOAD: JSON.stringify(payload) },
  })
}

test('探索复核与草稿', async (t) => {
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
  page.setDefaultTimeout(15_000)
  const button = name => page.getByRole('button', { name, exact: true })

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
  assert.equal(await page.getByLabel('测试集名称').count(), 0)
  const name = page.getByLabel('测试集名称')
  const expected = page.getByLabel('用例 1 检查项 1 预期值')
  const input = page.getByLabel('用例 1 第 1 个样例 title', { exact: true })
  const initialName = await name.inputValue()

  await t.test('返回、刷新均恢复编辑，查看草稿定位到编辑区，放弃不会发布', async () => {
    await name.fill('标题检查')
    await input.fill('标题')
    await page.getByRole('button', { name: '编辑检查项 1', exact: true }).click()
    await expected.fill('见微')
    await page.getByRole('link', { name: '返回探索记录' }).click()
    await page.getByText('探索记录', { exact: true }).click()
    await page.getByRole('link', { name: '查看草稿' }).click()
    assert.equal(await name.inputValue(), '标题检查')
    await page.waitForFunction(() => {
      const y = document.querySelector('#discovery-name').getBoundingClientRect().top
      return y >= 0 && y < innerHeight
    })
    await page.reload()
    assert.equal(await name.inputValue(), '标题检查')
    assert.equal(await input.inputValue(), '标题')
    await page.getByRole('button', { name: '编辑检查项 1', exact: true }).click()
    assert.equal(await expected.inputValue(), '见微')
    const freshContextPage = await browser.newPage()
    await freshContextPage.goto(detail)
    await freshContextPage.getByLabel('测试集名称').waitFor()
    assert.equal(await freshContextPage.getByLabel('测试集名称').inputValue(), '标题检查')
    await freshContextPage.close()
    await button('放弃修改').click()
    await button('确认放弃').click()
    await page.reload()
    assert.equal(await name.inputValue(), initialName)
    assert.equal((await api.request('GET', '/api/v1/suites')).data.total, 0)
  })

  await t.test('复核轮次之间隔离，发布成功清除已发布草稿', async () => {
    await page.locator('#review-reason').fill('本轮重新确认')
    await button('确认并生成草稿').click()
    await page.getByRole('listitem').filter({ hasText: '本轮重新确认' }).waitFor()
    assert.equal(await name.inputValue(), initialName)
    await page
      .getByRole('radio', { name: '外部事实来源（项目脚本 / CI 导入）', exact: true })
      .click()
    await page.getByRole('button', { name: '编辑检查项 1', exact: true }).click()
    await page.getByLabel('用例 1 检查项 1 读取值').selectOption('facts.ui.title')
    await expected.fill('见微')
    await button('发布测试集版本').click()
    await page.getByText('测试集版本已发布', { exact: true }).waitFor()
    await page.reload()
    assert.equal(await name.inputValue(), initialName)
    const publishedSuites = await api.request('GET', '/api/v1/suites')
    assert.equal(publishedSuites.data.total, 1)
    const publishedSuite = publishedSuites.data.items[0]
    assert.match(publishedSuite.id, /^suite_[0-9a-f]{16}$/)
    assert.equal(publishedSuite.latest_version, 1)
  })

  await t.test('记录与步骤分别列出缺证，列表计数与详情去重结果一致', async () => {
    await page.getByText('3 项', { exact: true }).waitFor()
    await page.getByText('记录 2 项 · 步骤 1 项').waitFor()
    await page.goto(root + 'explorations')
    await page.getByText('探索记录', { exact: true }).click()
    await page.waitForURL((url) => url.searchParams.get('view') === 'history')
    await page.getByText('1 步 · 缺证 3').waitFor()
    await page.getByText('未关联请求').first().waitFor()
  })

  await t.test('保存失败时保留输入、离开前提醒并可在重试后恢复', async () => {
    await page.goto(detail)
    await name.waitFor()
    const failDraftWrites = async (route) => {
      const method = route.request().method()
      if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
        await route.abort('failed')
        return
      }
      await route.continue()
    }
    await page.route('**/api/v1/suite-drafts**', failDraftWrites)
    await name.fill('重试核对')
    await page.getByText(/草稿保存失败/).waitFor()
    for (const action of ['驳回', '要求补证', '确认并生成草稿']) {
      assert.ok(await button(action).isDisabled(), action)
    }
    await page.getByRole('link', { name: '返回探索记录' }).click()
    await button('继续编辑').click()
    assert.equal(await name.inputValue(), '重试核对')
    await page.unroute('**/api/v1/suite-drafts**', failDraftWrites)
    await button('重试保存').click()
    await page.getByText(/草稿已保存/).waitFor()
    assert.ok(await button('确认并生成草稿').isEnabled())
    await page.reload()
    assert.equal(await name.inputValue(), '重试核对')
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
    await name.waitFor()
    await name.fill('冲突恢复检查')
    await input.fill('保留输入')
    await page
      .getByRole('radio', { name: '外部事实来源（项目脚本 / CI 导入）', exact: true })
      .click()
    await page.getByRole('button', { name: '编辑检查项 1', exact: true }).click()
    await page.getByLabel('用例 1 检查项 1 读取值').selectOption('facts.ui.title')
    await expected.fill('见微')
    const draftBefore = await waitForDraft(
      (draft) =>
        draft.content.name === '冲突恢复检查' &&
        draft.content.binding === 'external_sources' &&
        draft.content.rows[0]?.fields[0]?.value === '保留输入' &&
        draft.content.checks[0]?.expectedLiteral === '见微',
    )
    assert.equal(draftBefore.base_version, 0)
    const conflictSuiteId = draftBefore.target_suite_id
    assert.match(conflictSuiteId, /^suite_[0-9a-f]{16}$/)

    await api.saveSuiteVersion(
      conflictSuiteId,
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

    await button('发布测试集版本').click()
    await page.getByText(/测试集版本已被更新，本次未创建版本/).waitFor()
    assert.equal(await input.inputValue(), '保留输入')
    assert.equal(await expected.inputValue(), '见微')
    assert.equal(await name.inputValue(), '冲突恢复检查')
    assert.equal((await waitForDraft((draft) => draft.base_version === 0)).base_version, 0)

    const recheck = button('重新核对基准测试集版本')
    await recheck.waitFor()
    await recheck.click()
    await page.getByText('当前基准测试集版本：v1', { exact: true }).waitFor()
    const adoptedDraft = await waitForDraft((draft) => draft.base_version === 1)
    assert.equal(adoptedDraft.target_suite_id, conflictSuiteId)
    assert.equal(adoptedDraft.content.name, '冲突恢复检查')
    assert.equal(adoptedDraft.content.rows[0].fields[0].key, 'title')
    assert.equal(adoptedDraft.content.rows[0].fields[0].value, '保留输入')
    assert.equal(adoptedDraft.content.checks[0].expectedLiteral, '见微')

    await button('发布测试集版本').click()
    await page.getByText('测试集版本已发布', { exact: true }).waitFor()
    assert.equal((await api.getSuite(conflictSuiteId)).data.latest_version, 2)
    const published = await api.getSuiteVersion(conflictSuiteId, 2)
    assert.equal(published.data.spec.name, '冲突恢复检查')
    assert.equal(published.data.spec.cases[0].rows[0].values.title, '保留输入')
    assert.equal(published.data.spec.cases[0].checks[0].expected, '见微')
  })

  await t.test('外部检查的观察窗口依赖随草稿编译并发布', async () => {
    const windowRecord = await seedExploration({
      url: root,
      goal: '核对外部窗口依赖规则',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/selftest',
          observed_at_ms: Date.now(),
          facts: { count: 1 },
          missing_reason: null,
        },
      ],
    })
    await page.goto(root + 'explorations/' + windowRecord)
    await page.locator('#review-reason').fill('已核对后台数量')
    await button('确认并生成草稿').click()
    await page.getByLabel('测试集名称').waitFor()
    await page
      .getByRole('radio', { name: '外部事实来源（项目脚本 / CI 导入）', exact: true })
      .click()
    await page.getByRole('button', { name: '编辑检查项 1', exact: true }).click()
    await page.getByLabel('用例 1 检查项 1 读取值').selectOption('facts.ui.count')
    await page.getByLabel('用例 1 检查项 1 判断方式').selectOption('lte')
    await page.getByLabel('用例 1 检查项 1 预期值').fill('1')
    await page.getByLabel('用例 1 检查项 1 依赖完整观察窗口').click()
    await page.getByRole('button', { name: '发布测试集版本' }).click()
    await page.getByText('测试集版本已发布', { exact: true }).waitFor()
    const suites = await api.request('GET', '/api/v1/suites')
    const suite = suites.data.items.find((item) => item.name === '核对外部窗口依赖规则')
    assert.ok(suite)
    const version = await api.getSuiteVersion(suite.id, 1)
    const check = version.data.spec.cases[0].checks[0]
    assert.equal(check.actual, 'facts.ui.count')
    assert.equal(check.op, 'lte')
    assert.equal(check.expected, 1)
    assert.equal(check.depends_on_window, true)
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
    await name.waitFor()
    await page.getByText(/open：打开站内路径/).first().waitFor()
    await page.getByText('读取到的实际文字（仅供参考）', { exact: true }).waitFor()
    assert.equal(await page.getByTestId('observed-0').innerText(), '订单 123')
    await page.getByRole('button', { name: '高级编辑用例 1', exact: true }).click()
    assert.equal(
      await page.getByLabel('用例 1 第 2 步动作', { exact: true }).inputValue(),
      'browser.fill@1',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 2 步测试标识', { exact: true }).inputValue(),
      'form-title',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 2 步填写值', { exact: true }).inputValue(),
      '订单 123',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 3 步动作', { exact: true }).inputValue(),
      'browser.press@1',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 3 步按键', { exact: true }).inputValue(),
      'Enter',
    )

    await name.fill('填写并提交')
    await page.getByRole('button', { name: '为用例 1 添加列', exact: true }).click()
    await page.getByLabel('用例 1 列 1 字段名').fill('title')
    await page.getByLabel('用例 1 第 1 个样例 title').fill('列订单')
    await page
      .getByLabel('用例 1 第 2 步填写值取值方式', { exact: true })
      .selectOption('row')
    await page
      .getByLabel('用例 1 第 2 步填写值引用样例字段', { exact: true })
      .selectOption('title')
    await page.getByLabel('用例 1 检查项 1 预期值').fill('订单 123')
    await button('发布测试集版本').click()
    await page.getByText('测试集版本已发布', { exact: true }).waitFor()
    const fillSuites = await api.request('GET', '/api/v1/suites')
    const fillSuite = fillSuites.data.items.find((item) => item.name === '填写并提交')
    assert.ok(fillSuite)
    const version = await api.getSuiteVersion(fillSuite.id, 1)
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
    await name.waitFor()
    await page.getByText(/open：打开站内路径/).first().waitFor()
    await page.getByRole('button', { name: '高级编辑用例 1', exact: true }).click()
    assert.equal(
      await page.getByLabel('用例 1 第 2 步动作', { exact: true }).inputValue(),
      'browser.select@1',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 2 步测试标识', { exact: true }).inputValue(),
      'city-select',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 2 步选项值', { exact: true }).inputValue(),
      'bj',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 3 步动作', { exact: true }).inputValue(),
      'browser.select@1',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 3 步选项匹配方式', { exact: true }).inputValue(),
      'label',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 3 步选项文字', { exact: true }).inputValue(),
      '北京',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 4 步动作', { exact: true }).inputValue(),
      'browser.check@1',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 4 步勾选状态', { exact: true }).inputValue(),
      'true',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 5 步动作', { exact: true }).inputValue(),
      'browser.hover@1',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 5 步测试标识', { exact: true }).inputValue(),
      'hover-target',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 6 步动作', { exact: true }).inputValue(),
      'browser.wait@1',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 6 步等待方式', { exact: true }).inputValue(),
      'path',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 6 步站内路径', { exact: true }).inputValue(),
      '/async',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 7 步动作', { exact: true }).inputValue(),
      'browser.wait@1',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 7 步等待方式', { exact: true }).inputValue(),
      'target',
    )
    assert.equal(
      await page.getByLabel('用例 1 第 7 步测试标识', { exact: true }).inputValue(),
      'async-region',
    )

    await name.fill('控件与等待回放')
    await page.getByRole('button', { name: '为用例 1 添加列', exact: true }).click()
    await page.getByLabel('用例 1 列 1 字段名').fill('city')
    await page.getByLabel('用例 1 第 1 个样例 city').fill('北京')
    await page.getByRole('button', { name: '为用例 1 添加列', exact: true }).click()
    await page.getByLabel('用例 1 列 2 字段名').fill('agree')
    await page.getByLabel('用例 1 列 2 类型').selectOption('bool')
    await page.getByLabel('用例 1 第 1 个样例 agree').selectOption('true')
    await page
      .getByLabel('用例 1 第 2 步选项值取值方式', { exact: true })
      .selectOption('row')
    await page
      .getByLabel('用例 1 第 2 步选项值引用样例字段', { exact: true })
      .selectOption('city')
    await page
      .getByLabel('用例 1 第 4 步勾选状态取值方式', { exact: true })
      .selectOption('row')
    await page
      .getByLabel('用例 1 第 4 步勾选状态引用样例字段', { exact: true })
      .selectOption('agree')
    await page.getByLabel('用例 1 检查项 1 预期值').fill('状态文本')
    await button('发布测试集版本').click()
    await page.getByText('测试集版本已发布', { exact: true }).waitFor()
    const controlSuites = await api.request('GET', '/api/v1/suites')
    const controlSuite = controlSuites.data.items.find((item) => item.name === '控件与等待回放')
    assert.ok(controlSuite)
    const version = await api.getSuiteVersion(controlSuite.id, 1)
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

  await t.test('工作台刷新后仍显示读取、转页与停止原因，且不泄露登录标记', async () => {
    const requestId = 'req_timeline_ux_1'
    const now = Date.now()
    await seedExecution(platform.databaseUrl, {
      request_id: requestId,
      url: 'https://feedback.example/form',
      goal: '核对近期时间线',
      origin: 'https://feedback.example',
      now,
      stop_reason: 'NO_PROGRESS',
      stop_detail: 'REPEATED_CYCLE',
      progress: {
        steps: 3,
        model_calls: 4,
        last_action: 'click',
        timeline: [
          {
            seq: 1,
            kind: 'action',
            action: 'open',
            target: '/feedback',
            detail: '页面变化(open): /feedback',
            evidence_step: 1,
          },
          {
            seq: 2,
            kind: 'action',
            action: 'read',
            target: 'testid=feedback-value',
            detail: '读取值: 反馈值 READ-4242；页面无明显变化',
            evidence_step: 2,
          },
          {
            seq: 3,
            kind: 'action',
            action: 'click',
            target: 'testid=cycle-write',
            detail: '页面变化(controls): /feedback',
            evidence_step: 3,
          },
          {
            seq: 4,
            kind: 'notice',
            action: 'wait_login',
            target: '',
            detail: '等待人工登录，未采集页面内容或截图',
          },
          {
            seq: 5,
            kind: 'stop',
            action: 'NO_PROGRESS',
            target: 'REPEATED_CYCLE',
            detail: '',
          },
        ],
      },
    })
    await page.goto(root + 'explorations/tasks/' + requestId)
    await page.getByRole('heading', { name: '探索任务', exact: true }).waitFor()
    await page.getByText('近期时间线', { exact: true }).waitFor()
    await page.getByText('读取', { exact: true }).waitFor()
    await page.getByText('转页', { exact: true }).waitFor()
    await page.getByText('反馈值 READ-4242', { exact: false }).waitFor()
    await page.getByText('无进展停止', { exact: true }).first().waitFor()
    await page
      .getByText('在相同页面状态之间反复循环，已停止以避免重复操作', { exact: true })
      .waitFor()
    await page.reload()
    await page.getByText('近期时间线', { exact: true }).waitFor()
    await page.getByText('读取', { exact: true }).waitFor()
    await page.getByText('转页', { exact: true }).waitFor()
    await page.getByText('无进展停止', { exact: true }).first().waitFor()
    await page.getByText('反馈值 READ-4242', { exact: false }).waitFor()
    const body = await page.locator('body').innerText()
    for (const marker of ['LOGIN-REDACTED', 'login_token=', 'sid-', 'alice-password-1']) {
      assert.equal(body.includes(marker), false, marker)
    }
    const listed = await api.request('GET', '/api/v1/exploration-requests?limit=100')
    const item = listed.data.items.find((entry) => entry.id === requestId)
    assert.ok(item)
    assert.equal(item.execution.progress.timeline, undefined)
    assert.equal(item.execution.progress.steps, 3)
  })

  await t.test('工作台与列表显示待补充信息，刷新可恢复，失败后可重试答复', async () => {
    const requestId = 'req_question_ux_1'
    const interactionId = 'int_question_ux_1'
    const now = Date.now()
    await seedQuestion(platform.databaseUrl, {
      request_id: requestId,
      interaction_id: interactionId,
      url: 'https://question.example/projects',
      origin: 'https://question.example',
      goal: '为项目创建测试订单',
      now,
      question: '要操作哪个项目？',
      reason: '目标未指定项目',
      options: ['项目甲', '项目乙'],
    })
    await page.goto(root + 'explorations')
    const row = page.locator('tr', { hasText: '为项目创建测试订单' })
    await row.getByText('待补充信息', { exact: true }).waitFor()
    await row.getByRole('link', { name: '补充信息', exact: true }).waitFor()

    const taskUrl = root + 'explorations/tasks/' + requestId
    await page.goto(taskUrl)
    await page.getByText('待补充信息', { exact: true }).first().waitFor()
    await page.getByText('要操作哪个项目？', { exact: true }).waitFor()
    await page.getByText(/答复会发送给模型/).waitFor()
    assert.equal(
      (await page.locator('body').innerText()).includes('正在探索目标页面'),
      false,
      '等待答复时不得提示仍在自动操作',
    )
    const reply = page.getByLabel('答复内容')
    const submit = button('提交答复')
    assert.ok(await submit.isDisabled())
    await button('项目乙').click()
    assert.equal(await reply.inputValue(), '项目乙')

    await page.reload()
    await page.getByText('要操作哪个项目？', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('答复内容').inputValue(), '')
    await button('项目乙').click()

    const failReply = async (route) => {
      if (route.request().method() === 'POST') {
        await route.abort('failed')
        return
      }
      await route.continue()
    }
    await page.route('**/interactions/**/reply', failReply)
    await button('提交答复').click()
    await page.getByText(/提交失败/).waitFor()
    assert.equal(await reply.inputValue(), '项目乙')
    await page.getByText('要操作哪个项目？', { exact: true }).waitFor()
    await page.unroute('**/interactions/**/reply', failReply)
    await button('重试').click()
    await page.getByText('要操作哪个项目？', { exact: true }).waitFor({ state: 'detached' })
    assert.equal(await page.getByLabel('答复内容').count(), 0)
    const detail = await api.request('GET', '/api/v1/exploration-requests/' + requestId)
    assert.equal(detail.data.attention, null)
    await page.goto(root + 'explorations')
    const afterRow = page.locator('tr', { hasText: '为项目创建测试订单' })
    await afterRow.getByText('探索中', { exact: true }).waitFor()
    assert.equal(await afterRow.getByText('待补充信息', { exact: true }).count(), 0)
  })
  await t.test('工作台支持暂停、继续与补充方向，不覆盖已有进展', async () => {
    const now = Date.now()
    const manualId = 'req_manual_ux_1'
    const manualInteractionId = 'int_manual_ux_1'
    await seedQuestion(platform.databaseUrl, {
      request_id: manualId,
      interaction_id: manualInteractionId,
      url: 'https://manual.example/app',
      origin: 'https://manual.example',
      goal: '人工暂停后继续核对订单',
      now,
      state: 'PAUSING',
      kind: 'manual',
      question: '探索已暂停',
      reason: '已停止自动操作，可继续、补充说明或接管页面',
      options: [],
    })
    await page.goto(root + 'explorations')
    const manualRow = page.locator('tr', { hasText: '人工暂停后继续核对订单' })
    await manualRow.getByText('已暂停', { exact: true }).waitFor()
    assert.equal(await manualRow.getByText('正在暂停', { exact: true }).count(), 0)
    await manualRow.getByRole('link', { name: '继续或接管', exact: true }).waitFor()

    await page.goto(root)
    const homeManualRow = page.locator('tr', { hasText: '人工暂停后继续核对订单' })
    await homeManualRow.getByText('已暂停', { exact: true }).waitFor()
    assert.equal(await homeManualRow.getByText('正在暂停', { exact: true }).count(), 0)

    await page.goto(root + 'explorations/tasks/' + manualId)
    await page.getByText('探索已暂停', { exact: true }).first().waitFor()
    await page.getByText('已暂停', { exact: true }).first().waitFor()
    const manualBody = await page.locator('body').innerText()
    assert.equal(manualBody.includes('正在暂停'), false, '已暂停时不得同时提示正在暂停')
    assert.ok(await button('取消探索').isEnabled(), '已暂停时服务端允许取消')
    await page.getByLabel('补充方向').fill('重点核对订单状态')
    await page.getByText(/保留原始目标、访问入口和已发生事实/).waitFor()
    await button('提交补充说明').click()
    await page.getByText('探索已暂停', { exact: true }).first().waitFor({ state: 'detached' })
    const replied = await api.request('GET', '/api/v1/exploration-requests/' + manualId)
    assert.equal(replied.data.attention, null)
    assert.equal(replied.data.execution.state, 'PAUSING')

    const runningId = 'req_pause_button_ux_1'
    await seedQuestion(platform.databaseUrl, {
      request_id: runningId,
      interaction_id: 'int_unused',
      url: 'https://pause.example/app',
      origin: 'https://pause.example',
      goal: '运行中可发起暂停',
      now: Date.now(),
      interaction: false,
    })
    await page.goto(root + 'explorations/tasks/' + runningId)
    await button('暂停探索').click()
    await page.getByText('正在暂停', { exact: true }).first().waitFor()
    const pauseBody = await page.locator('body').innerText()
    assert.equal(pauseBody.includes('探索已暂停'), false, '尚无人工交互时只提示正在暂停')
    const paused = await api.request('GET', '/api/v1/exploration-requests/' + runningId)
    assert.equal(paused.data.execution.state, 'PAUSING')
    assert.equal(paused.data.stage, 'PAUSING')
  })


  await t.test('探索报告未复核可读，展示步骤证据、未核实与人工缺口', async () => {
    const now = Date.now()
    const record = await seedExploration({
      url: root,
      goal: '核对健康检查状态',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: ['操作录像'],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/selftest',
          observed_at_ms: now,
          facts: { action: 'open', path: '/selftest' },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'ui',
          step: 2,
          object: '/selftest',
          observed_at_ms: now + 1,
          facts: { action: 'read', target: 'Redis', text: '正常' },
          attachment_ref: null,
          missing_reason: '未采集截图',
        },
        {
          source: 'manual',
          step: 3,
          object: '/selftest',
          observed_at_ms: now + 2,
          facts: {
            action: 'manual_intervention',
            started_ms: now + 10,
            ended_ms: now + 30,
            duration_ms: 20,
            result: 'handed_back',
            control_used: true,
          },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'agent',
          step: 4,
          object: '/selftest',
          observed_at_ms: now + 3,
          facts: { action: 'finding', text: 'Redis 状态正常', step_refs: [2, 99] },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'agent',
          step: 5,
          object: '/selftest',
          observed_at_ms: now + 4,
          facts: {
            action: 'finish',
            goal_reached: true,
            conclusion: '健康检查正常',
            goal_basis: '读取到 Redis 正常',
          },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
    })
    await page.goto(root + 'explorations/' + record)
    await page.getByText('探索记录', { exact: true }).first().waitFor()
    await page.getByText('健康检查正常', { exact: true }).waitFor()
    await page.getByText('证据可追溯', { exact: true }).waitFor()
    assert.equal(await page.getByText('待人工复核', { exact: false }).count(), 0)
    const reportReview = page.locator('dd[data-review-status]')
    assert.equal(await reportReview.getAttribute('data-review-status'), 'PENDING')
    await reportReview.getByText('待复核', { exact: true }).waitFor()
    await page.getByText('Redis 状态正常', { exact: true }).waitFor()
    await page.getByText('附件缺失', { exact: true }).first().waitFor()
    await page.locator('[data-read-value="正常"]').waitFor()
    await page.getByText('读取值', { exact: true }).first().waitFor()
    await page.getByText('转用例存在复现缺口', { exact: true }).first().waitFor()
    await page.getByText('使用页面控制', { exact: true }).first().waitFor()
    await page.getByText('执行状态', { exact: true }).waitFor()
    await page.getByText('智能体结论', { exact: true }).waitFor()
    await page.getByText('复核状态', { exact: true }).waitFor()

    const beforeConfirm = await api.getExploration(record)
    await page.locator('#review-reason').fill('确认转为回归用例')
    await button('确认并生成草稿').click()
    await page.locator('dd[data-review-status="CONFIRMED"]').waitFor()
    await page
      .locator('span[data-review-status="CONFIRMED"]')
      .filter({ hasText: '当前：' })
      .waitFor()
    await page.getByText('证据可追溯', { exact: true }).waitFor()
    const afterConfirm = await api.getExploration(record)
    assert.deepEqual(afterConfirm.report.conclusion, beforeConfirm.report.conclusion)
    assert.deepEqual(afterConfirm.report.evidence_gaps, beforeConfirm.report.evidence_gaps)
    assert.deepEqual(afterConfirm.report.execution, beforeConfirm.report.execution)
    await page.locator('#task-draft').getByText('人工介入造成复现缺口').waitFor()
    await page.locator('#task-draft').getByText('补充人工操作对应的步骤').waitFor()
  })

  await t.test('失败的读取步骤不显示为读取值，成功读取仍显示脱敏值', async () => {
    const now = Date.now()
    const record = await seedExploration({
      url: root,
      goal: '核对失败读取不冒充读值',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/selftest',
          observed_at_ms: now,
          facts: { action: 'read', target: 'Redis', text: '正常' },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'ui',
          step: 2,
          object: '/selftest',
          observed_at_ms: now + 1,
          facts: { action: 'read', ok: false, code: 'TARGET_NOT_FOUND', text: '未完成的读取' },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
    })
    await page.goto(root + 'explorations/' + record)
    await page.getByText('观察记录', { exact: true }).waitFor()
    await page.getByText('读取值：正常', { exact: true }).waitFor()
    assert.equal(await page.getByText('读取值：未完成的读取', { exact: true }).count(), 0)
  })

  await t.test('历史结果可复核，当前决定与旧记录分开且无请求时不出现重做链接', async () => {
    const history = await loadHistorySamples({
      databaseUrl: platform.databaseUrl,
      url: root,
      goal: '历史结果复核',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/selftest',
          observed_at_ms: Date.now(),
          facts: { action: 'read', target: 'Redis', text: '正常' },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'agent',
          step: 2,
          object: '/selftest',
          observed_at_ms: Date.now() + 1,
          facts: { action: 'finding', text: 'Redis 状态正常', step_refs: [1] },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'agent',
          step: 3,
          object: '/selftest',
          observed_at_ms: Date.now() + 2,
          facts: {
            action: 'finish',
            goal_reached: true,
            conclusion: '历史结论',
            goal_basis: '读取到 Redis 正常',
          },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
    })
    const historyId = history.exploration_id
    await page.goto(root + 'explorations/' + historyId)
    await page.locator('dd[data-review-status="PENDING"]').waitFor()
    await page.getByText('证据可追溯', { exact: true }).waitFor()
    assert.equal(
      await page.getByRole('link', { name: '查看理由并重做', exact: true }).count(),
      0,
    )

    await page.locator('#review-reason').fill('确认历史结论')
    await button('确认并生成草稿').click()
    await page.getByLabel('测试集名称').waitFor()
    await page.locator('dd[data-review-status="CONFIRMED"]').waitFor()
    await page
      .locator('span[data-review-status="CONFIRMED"]')
      .filter({ hasText: '当前：已确认发现' })
      .waitFor()

    await page.locator('#review-reason').fill('请补充 Redis 截图')
    await button('要求补证').click()
    await page.getByRole('listitem').filter({ hasText: '请补充 Redis 截图' }).waitFor()
    await page.locator('dd[data-review-status="NEEDS_EVIDENCE"]').waitFor()
    await page
      .locator('span[data-review-status="NEEDS_EVIDENCE"]')
      .filter({ hasText: '当前：需补证' })
      .waitFor()
    assert.equal(await page.getByLabel('测试集名称').count(), 0)
    assert.equal(await page.getByText('测试集草稿已折叠', { exact: true }).count(), 0)
    assert.equal(
      await page.getByRole('link', { name: '查看理由并重做', exact: true }).count(),
      0,
    )

    await page.locator('#review-reason').fill('仍缺少可核对依据')
    await button('驳回').click()
    await page.getByRole('listitem').filter({ hasText: '仍缺少可核对依据' }).waitFor()
    await page.locator('dd[data-review-status="REJECTED"]').waitFor()
    await page
      .locator('span[data-review-status="REJECTED"]')
      .filter({ hasText: '当前：已驳回' })
      .waitFor()
    assert.equal(
      await page
        .locator('span[data-review-status]')
        .filter({ hasText: '当前：已确认发现' })
        .count(),
      0,
    )
    await page.getByRole('listitem').filter({ hasText: '确认历史结论' }).waitFor()
    await page.getByRole('listitem').filter({ hasText: '请补充 Redis 截图' }).waitFor()
  })

  await t.test('未核实零项但有缺口时仍显示警示计数，工作台与复核页一致', async () => {
    const now = Date.now()
    const gapOnly = await loadHistorySamples({
      databaseUrl: platform.databaseUrl,
      request_id: 'req_gap_only_ux_1',
      create_request: true,
      url: root,
      goal: '核对未核实零项但有缺口',
      stop_reason: 'GOAL_NOT_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/selftest',
          observed_at_ms: now,
          facts: { action: 'click', ok: true },
          attachment_ref: null,
          missing_reason: '未找到可见的可采集区域，未保存截图',
        },
        {
          source: 'agent',
          step: 2,
          object: '/selftest',
          observed_at_ms: now + 1,
          facts: { action: 'finish', goal_reached: false, goal_basis: '未能确认状态' },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
    })
    for (const target of [
      `explorations/${gapOnly.exploration_id}`,
      `explorations/tasks/${gapOnly.request_id}`,
    ]) {
      await page.goto(root + target)
      await page.getByText('探索记录', { exact: true }).first().waitFor()
      const unverifiedBadge = page.locator('[data-summary="unverified"]')
      await unverifiedBadge.waitFor()
      assert.equal((await unverifiedBadge.innerText()).trim(), '无法判定 0 项')
      assert.equal(await unverifiedBadge.getAttribute('data-variant'), 'secondary')
      const gapBadge = page.locator('[data-summary="evidence-gaps"]')
      assert.equal((await gapBadge.innerText()).trim(), '证据缺口 1 项')
      assert.equal(await gapBadge.getAttribute('data-variant'), 'warning')
      assert.equal(await page.locator('[data-summary="clean"]').count(), 0)
      await page
        .getByText('步骤 1：未找到可见的可采集区域，未保存截图', { exact: true })
        .first()
        .waitFor()
    }
  })

  await t.test('报告提供有效截图链接并区分过期、不可用与从未提供附件', async () => {
    const now = Date.now()
    const linked = await loadHistorySamples({
      databaseUrl: platform.databaseUrl,
      request_id: 'req_evidence_link_ux_1',
      create_request: true,
      url: root,
      goal: '核对可访问截图链接',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/selftest',
          observed_at_ms: now,
          facts: { action: 'click', ok: true },
          attachment_ref: 'art_seed_link_001',
          missing_reason: null,
        },
        {
          source: 'agent',
          step: 2,
          object: '/selftest',
          observed_at_ms: now + 1,
          facts: { action: 'finding', text: '展开后状态可见', step_refs: [1] },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'agent',
          step: 3,
          object: '/selftest',
          observed_at_ms: now + 2,
          facts: {
            action: 'finish',
            goal_reached: true,
            conclusion: '状态正常',
            goal_basis: '截图可见',
          },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
    })
    await seedExplorationArtifacts(platform.databaseUrl, {
      request_id: linked.request_id,
      artifacts: [{ id: 'art_seed_link_001', step_id: 'step-1', created_ms: now }],
    })
    await page.goto(root + 'explorations/' + linked.exploration_id)
    await page.getByText('展开后状态可见', { exact: true }).waitFor()
    await page.getByText('可核对结果', { exact: true }).first().waitFor()
    const link = page.locator('a[href="/api/v1/artifacts/art_seed_link_001"]').first()
    await link.waitFor()
    assert.equal(await link.getAttribute('target'), '_blank')
    await page.locator('img[alt="步骤 step-1 的脱敏截图"]').first().waitFor()

    const unavailable = await loadHistorySamples({
      databaseUrl: platform.databaseUrl,
      request_id: 'req_evidence_status_ux_1',
      create_request: true,
      url: root,
      goal: '核对过期不可用与未提供附件',
      stop_reason: 'GOAL_REACHED',
      missing_evidence: [],
      steps: [
        {
          source: 'ui',
          step: 1,
          object: '/selftest',
          observed_at_ms: now,
          facts: { action: 'click', ok: true },
          attachment_ref: 'art_seed_expired_001',
          missing_reason: null,
        },
        {
          source: 'ui',
          step: 2,
          object: '/selftest',
          observed_at_ms: now + 1,
          facts: { action: 'click', ok: true },
          attachment_ref: 'art_missing_001',
          missing_reason: null,
        },
        {
          source: 'ui',
          step: 3,
          object: '/selftest',
          observed_at_ms: now + 2,
          facts: { action: 'click', ok: true },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'agent',
          step: 4,
          object: '/selftest',
          observed_at_ms: now + 3,
          facts: { action: 'finding', text: '仅有操作的发现', step_refs: [1, 2, 3] },
          attachment_ref: null,
          missing_reason: null,
        },
        {
          source: 'agent',
          step: 5,
          object: '/selftest',
          observed_at_ms: now + 4,
          facts: {
            action: 'finish',
            goal_reached: true,
            conclusion: '状态正常',
            goal_basis: '仅操作记录',
          },
          attachment_ref: null,
          missing_reason: null,
        },
      ],
    })
    await seedExplorationArtifacts(platform.databaseUrl, {
      request_id: unavailable.request_id,
      artifacts: [
        {
          id: 'art_seed_expired_001',
          step_id: 'step-1',
          created_ms: now - 31 * 24 * 60 * 60 * 1000,
        },
      ],
    })
    await page.goto(root + 'explorations/' + unavailable.exploration_id)
    await page.getByText('仅有操作的发现', { exact: true }).waitFor()
    await page.getByText('仅有操作记录', { exact: true }).first().waitFor()
    const gapBadge = page.locator('[data-summary="evidence-gaps"]')
    await gapBadge.waitFor()
    assert.equal((await gapBadge.innerText()).trim(), '证据缺口 2 项')
    assert.equal(await gapBadge.getAttribute('data-variant'), 'warning')
    const statuses = [
      ['EXPIRED', '附件已过期', '附件已过期，不能作为可用截图核对。'],
      ['UNAVAILABLE', '附件不可用', '附件不可用，无法在线查看截图。'],
      ['NONE', '从未提供截图', '该步骤从未提供截图附件。'],
    ]
    for (const [status, label, note] of statuses) {
      const refCard = page.locator(`[data-attachment-status="${status}"]`)
      await refCard.waitFor()
      assert.equal(await refCard.getAttribute('data-result-material'), 'false')
      await refCard.getByText(label, { exact: true }).waitFor()
      await refCard.getByText(note, { exact: true }).waitFor()
      assert.equal(await refCard.locator('a[href^="/api/v1/artifacts/"]').count(), 0)
    }
  })

  await t.test('工作台无封存结果时只显示已有进度摘要，不虚构成功记录', async () => {
    const requestId = 'req_partial_ux_1'
    const now = Date.now()
    await seedExecution(platform.databaseUrl, {
      request_id: requestId,
      url: 'https://lost.example/app',
      goal: '核对失联后的部分摘要',
      origin: 'https://lost.example',
      now,
      stop_reason: 'EXECUTION_ERROR',
      stop_detail: 'EXECUTOR_LOST',
      progress: { steps: 2, model_calls: 1, last_action: 'click' },
    })
    await page.goto(root + 'explorations/tasks/' + requestId)
    await page.getByText(/未生成探索记录的执行摘要/).waitFor()
    await page.getByText(/缺少探索记录与智能体结论/).waitFor()
    await page.getByText(/执行器失联/).first().waitFor()
    const detail = await api.request('GET', '/api/v1/exploration-requests/' + requestId)
    assert.equal(detail.data.result, null)
    assert.equal(detail.data.execution.state, 'FINISHED')
  })
})


async function writeExplorationPassword(dir, name, password) {
  const file = path.join(dir, `${name}.pw`)
  await writeFile(file, `${password}\n`, 'utf8')
  await chmod(file, 0o600)
  return file
}

async function createExplorationUser(databaseUrl, redisUrl, username, userId, passwordFile) {
  await execFileAsync(PYTHON, [
    '-m',
    'test_lens.identity.cli',
    'create-user',
    '--username',
    username,
    '--id',
    userId,
    '--password-file',
    passwordFile,
  ], {
    cwd: BACKEND_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl },
  })
}

async function startCheckModelServer() {
  const requests = []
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
    const prompt = JSON.parse(body.messages[1].content)
    const firstCase = prompt.cases?.[0] ?? {}
    const evidence = firstCase.evidence?.[0] ?? {}
    const existing = firstCase.checks?.[0] ?? null
    const content = JSON.stringify({
      suggestions: [
        {
          case_id: firstCase.case_id,
          action: existing ? 'update' : 'add',
          check_id: existing?.id ?? '',
          actual: evidence.ref,
          op: 'eq',
          expected_source: 'unconfirmed',
          expected_type: 'text',
          expected_literal: '',
          expected_row_key: '',
          block: true,
          depends_on_window: false,
          business_meaning: '页面读取文字应与人工确认的独立预期一致',
          limits: '只核对已确认的读取文字，不包含截图、登录内容或后台记录。',
        },
      ],
      guidance: [],
    })
    const payload = JSON.stringify({
      model: 'compat-model-2026',
      choices: [{ message: { role: 'assistant', content } }],
    })
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    })
    res.end(payload)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let closed = false
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    async close() {
      if (closed) return
      closed = true
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function waitForExploration(predicate, message, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(message)
}

test('确认浏览器路径后建议检查项：人工确认预期，关闭模型后仍可发布', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-exploration-check-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const passwordFile = await writeExplorationPassword(tempDir, 'bob', 'bob-password-1')
  const model = await startCheckModelServer()
  t.after(() => model.close())
  const platform = await startIsolatedPlatform({
    label: 'exploration_check_suggestions',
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
      await createExplorationUser(databaseUrl, redisUrl, 'bob', 'usr_bob', passwordFile)
    },
  })
  t.after(() => platform.stop())
  const api = new PlatformClient(platform.baseUrl)
  await api.signIn({ username: 'bob', password: 'bob-password-1' })
  const record = await loadHistorySamples({
    databaseUrl: platform.databaseUrl,
    url: 'http://127.0.0.1:9/selftest',
    goal: '展开健康检查并核对 Redis 状态',
    stop_reason: 'GOAL_REACHED',
    missing_evidence: [],
    steps: [
      {
        source: 'ui',
        step: 1,
        object: '/selftest',
        observed_at_ms: Date.now(),
        facts: { action: 'open', path: '/selftest' },
        missing_reason: null,
      },
      {
        source: 'ui',
        step: 2,
        object: '/selftest',
        observed_at_ms: Date.now(),
        facts: {
          action: 'click',
          path: '/selftest',
          target: '展开',
          locator: { role: 'button', name: '展开' },
        },
        missing_reason: null,
      },
      {
        source: 'ui',
        step: 3,
        object: '/selftest',
        observed_at_ms: Date.now(),
        facts: {
          action: 'read',
          path: '/selftest',
          target: 'Redis',
          locator: { testid: 'health-redis-status' },
          text: '正常',
        },
        missing_reason: null,
      },
    ],
  })
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(10_000)
  page.setDefaultNavigationTimeout(10_000)

  await page.goto(`${root}explorations/${record.exploration_id}`, { waitUntil: 'domcontentloaded' })
  await page.waitForURL((url) => url.pathname === '/login')
  await page.getByLabel('用户名').fill('bob')
  await page.getByLabel('密码').fill('bob-password-1')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByTestId('current-user').waitFor()
  await page.waitForURL((url) => url.pathname !== '/login')
  await page.goto(`${root}explorations/${record.exploration_id}`, { waitUntil: 'domcontentloaded' })
  await page.locator('#review-reason').fill('已核对只读路径')
  await page.getByRole('button', { name: '确认并生成草稿', exact: true }).click()
  await page.getByText('读取到的实际文字（仅供参考）', { exact: true }).waitFor()
  await page.getByText('正常', { exact: true }).first().waitFor()

  await page.getByRole('button', { name: '建议检查项', exact: true }).click()
  await page.getByText('检查建议 1', { exact: true }).waitFor()
  await page.getByText(/无旧值（新增检查项）|旧值：.*等于/).waitFor()
  await page.getByText(/建议值：.*预期待确认/).waitFor()
  await page.getByText(/引用证据：读取步骤 read 的文字/).waitFor()
  const expectedInput = page.getByLabel('检查建议 1 预期值', { exact: true })
  assert.equal(await expectedInput.inputValue(), '')
  const prompt = JSON.stringify(model.requests[0])
  assert.ok(prompt.includes('facts.read.text'))
  for (const forbidden of ['health-redis-status', '/selftest', '正正常', '"正常"']) {
    assert.equal(prompt.includes(forbidden), false)
  }
  await expectedInput.fill('正常')
  await page.getByRole('checkbox', { name: '确认检查建议 1 预期值' }).click()
  const requestsBeforeAdopt = model.requests.length
  await page.getByRole('button', { name: '采纳所选检查项（1）', exact: true }).click()
  await page.getByText(/已采纳 1 项检查建议到同一份草稿/).waitFor()
  const saved = await waitForExploration(async () => {
    const res = await api.request('GET', '/api/v1/suite-drafts')
    const draft = res.data.items.find((item) => item.source?.exploration_id === record.exploration_id)
    const check = draft?.content?.checks?.[0]
    return check?.expectedLiteral === '正常' ? draft : null
  }, '浏览器路径的检查建议未写入草稿')
  assert.equal(saved.content.checks[0].actual, 'facts.read.text')
  assert.equal(saved.content.checks[0].expectedLiteral, '正常')

  // 建议完成后关闭模型，仍可发布已确认的读取文字检查与回放步骤。
  await model.close()
  await page.getByRole('button', { name: '发布测试集版本', exact: true }).click()
  await page.getByText('测试集版本已发布', { exact: true }).waitFor()
  const version = await api.getSuiteVersion(saved.target_suite_id, 1)
  assert.equal(version.data.spec.cases[0].checks[0].actual, 'facts.read.text')
  assert.equal(version.data.spec.cases[0].checks[0].expected, '正常')
  assert.equal(version.data.spec.cases[0].steps[2].uses, 'browser.read@1')
  assert.equal(model.requests.length, requestsBeforeAdopt)
})
