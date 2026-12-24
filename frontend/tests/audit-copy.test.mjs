import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { PlatformClient } from '../../runner/lib/platform.js'
import { serveFrontend } from './serve.mjs'

const execFileAsync = promisify(execFile)
const BACKEND_DIR = path.resolve(import.meta.dirname, '../../backend')
const PYTHON = path.join(BACKEND_DIR, '.venv/bin/python')
const USERNAME = 'tester'
const PASSWORD = 'tester-password-1'

const targets = [
  {
    id: 'site',
    name: '测试站点',
    entry_url: 'https://site.example/app/',
    allowed_origins: ['https://site.example'],
    dependency_origins: [],
    login_mode: 'none',
  },
]

const SEED_DRAFTS = [
  {
    id: 'draft_manual_open',
    kind: 'manual',
    target_suite_id: 'manual-open',
    base_version: 0,
    revision: 3,
    published_version: null,
    content: { spec: { name: '手工未发布', cases: [] }, ui: {} },
  },
  {
    id: 'draft_manual_published',
    kind: 'manual',
    target_suite_id: 'manual-published',
    base_version: 0,
    revision: 5,
    published_version: 1,
    content: { spec: { name: '手工已发布', cases: [] }, ui: {} },
  },
  {
    id: 'draft_checklist_open',
    kind: 'checklist',
    target_suite_id: 'checklist-open',
    base_version: 0,
    revision: 2,
    published_version: null,
    content: { name: '中文清单草稿' },
  },
  {
    id: 'draft_discovery_open',
    kind: 'discovery',
    target_suite_id: 'discovery-open',
    base_version: 0,
    revision: 1,
    published_version: null,
    content: { name: '发现草稿' },
  },
]

const SEED_SCRIPT = `import asyncio, os, time
from redis.asyncio import Redis
from test_lens.exploration.models import ExplorationReviewModel  # noqa: F401
from test_lens.identity.service import create_user
from test_lens.suites.models import SuiteDraftModel
from test_lens.shared.db import async_session_factory, engine

DRAFTS = ${JSON.stringify(SEED_DRAFTS).replaceAll('null', 'None')}

async def main():
    await create_user("${USERNAME}", "${PASSWORD}", "usr_tester")
    client = Redis.from_url(os.environ["REDIS_URL"])
    try:
        await client.set("test-lens:worker:heartbeat", str(int(time.time() * 1000) + 3_600_000))
    finally:
        await client.aclose()
    now = int(time.time() * 1000)
    async with async_session_factory() as session:
        async with session.begin():
            for index, draft in enumerate(DRAFTS):
                session.add(
                    SuiteDraftModel(
                        id=draft["id"],
                        kind=draft["kind"],
                        content=draft["content"],
                        target_suite_id=draft["target_suite_id"],
                        owner_user_id="usr_tester",
                        base_version=draft["base_version"],
                        revision=draft["revision"],
                        source_exploration_id=None,
                        source_review_id=None,
                        published_version=draft["published_version"],
                        created_ms=now + index,
                        updated_ms=now + index,
                    )
                )
    await engine.dispose()

asyncio.run(main())
`

function goalDescription(page) {
  return page
    .locator('[data-slot="field"]')
    .filter({ has: page.getByLabel('目标', { exact: true }) })
    .locator('[data-slot="field-description"]')
}

test('探索目标凭据提醒与测试集草稿标识', async (t) => {
  const platform = await startIsolatedPlatform({
    label: 'audit_copy',
    isolatedTestMode: false,
    env: {
      ...process.env,
      BROWSER_TARGETS: JSON.stringify(targets),
      HOSTED_BROWSER_ENABLED: 'false',
      EXPLORATION_MODEL_BASE_URL: '',
      EXPLORATION_MODEL_NAME: '',
      EXPLORATION_MODEL_API_KEY: '',
      TEST_LENS_MODEL_COMMAND: '',
      TEST_LENS_WORKER_LOOP: '',
      SESSION_COOKIE_SECURE: 'false',
    },
    prepare: async ({ databaseUrl, redisUrl }) => {
      await execFileAsync(PYTHON, ['-c', SEED_SCRIPT], {
        cwd: BACKEND_DIR,
        env: { ...process.env, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl },
      })
    },
  })
  t.after(() => platform.stop())

  const api = new PlatformClient(platform.baseUrl)
  await api.signIn({ username: USERNAME, password: PASSWORD })
  const parent = await api
    .request('POST', '/api/v1/exploration-requests', {
      body: {
        url: 'https://site.example/app/',
        goal: '原探索目标',
        authorized_origins: ['https://site.example'],
        budget: { max_steps: 8, max_model_calls: 8, max_duration_ms: 120_000 },
        target_id: 'site',
      },
      headers: { 'Idempotency-Key': 'audit-copy-parent-1' },
    })
    .then((res) => res.data)

  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  await page.goto(root)
  await page.waitForURL((url) => url.pathname === '/login')
  await page.getByLabel('用户名').fill(USERNAME)
  await page.getByLabel('密码').fill(PASSWORD)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/')

  await t.test('新探索目标字段提醒不要填写账号、密码或令牌', async () => {
    await page.goto(root + 'explorations/new')
    await page.getByLabel('目标', { exact: true }).waitFor()
    const goalText = await goalDescription(page).innerText()
    assert.match(goalText, /请勿.*账号.*密码.*令牌/)
    const urlDescription = await page
      .locator('[data-slot="field"]')
      .filter({ has: page.getByLabel('网址', { exact: true }) })
      .locator('[data-slot="field-description"]')
      .innerText()
    assert.match(urlDescription, /请勿在链接中附带访问令牌、账号或密码/)
  })

  await t.test('重试/重做目标字段同样提醒不要填写账号、密码或令牌', async () => {
    await page.goto(root + 'explorations/new?retry=' + parent.id)
    await page.waitForFunction(() => {
      const input = document.getElementById('exploration-goal')
      return input && input.value === '原探索目标'
    })
    const goalText = await goalDescription(page).innerText()
    assert.match(goalText, /请勿.*账号.*密码.*令牌/)
  })

  await t.test('草稿列表清晰标识来源、发布状态与可读修订号', async () => {
    await page.goto(root + 'suites')
    const draftList = page.locator('#suite-draft-list')
    await draftList.waitFor()
    const rowFor = (suiteId) =>
      draftList.getByRole('row').filter({ hasText: suiteId }).first()

    const manualOpen = rowFor('manual-open')
    await manualOpen.waitFor()
    assert.equal(await manualOpen.getByText('手工测试集', { exact: true }).count(), 1)
    assert.equal(await manualOpen.getByText('未发布', { exact: true }).count(), 1)
    const openRevision = manualOpen.getByText('第 3 次保存', { exact: true })
    assert.equal(await openRevision.count(), 1)
    assert.equal(await openRevision.getAttribute('title'), 'r3')
    assert.equal(await manualOpen.getByRole('button', { name: '继续编辑' }).count(), 1)

    const manualPublished = rowFor('manual-published')
    await manualPublished.waitFor()
    assert.equal(await manualPublished.getByText('手工测试集', { exact: true }).count(), 1)
    assert.equal(await manualPublished.getByText('已发布 v1', { exact: true }).count(), 1)
    const publishedRevision = manualPublished.getByText('第 5 次保存', { exact: true })
    assert.equal(await publishedRevision.count(), 1)
    assert.equal(await publishedRevision.getAttribute('title'), 'r5')
    assert.equal(
      await manualPublished.getByRole('link', { name: '查看版本', exact: true }).getAttribute('href'),
      '/suites/manual-published',
    )

    const checklistOpen = rowFor('checklist-open')
    await checklistOpen.waitFor()
    assert.equal(await checklistOpen.getByText('中文清单', { exact: true }).count(), 1)
    assert.equal(await checklistOpen.getByText('未发布', { exact: true }).count(), 1)
    assert.equal(
      await checklistOpen.getByText('第 2 次保存', { exact: true }).getAttribute('title'),
      'r2',
    )

    const discoveryOpen = rowFor('discovery-open')
    await discoveryOpen.waitFor()
    assert.equal(await discoveryOpen.getByText('发现草稿', { exact: true }).count(), 1)
    assert.equal(await discoveryOpen.getByText('未发布', { exact: true }).count(), 1)
    assert.equal(
      await discoveryOpen.getByText('第 1 次保存', { exact: true }).getAttribute('title'),
      'r1',
    )

    assert.equal(await draftList.getByText('测试集草稿', { exact: false }).count(), 0)
  })
})
