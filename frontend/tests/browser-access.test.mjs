import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchChromium } from '../../runner/lib/browser.js'
import { startIsolatedPlatform } from '../../runner/lib/isolated-platform.js'
import { serveFrontend } from './serve.mjs'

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

test('两个账号看到各自的站点，退出后不保留上个账号数据，旧链接被拒绝', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-lens-access-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const alicePassword = await writePassword(tempDir, 'alice', 'alice-password-1')
  const bobPassword = await writePassword(tempDir, 'bob', 'bob-password-1')
  const targets = [
    {
      id: 'site-a',
      name: '站点甲',
      allowed_users: ['usr_alice'],
      entry_url: 'https://site-a.example/app/',
      allowed_origins: ['https://site-a.example'],
      dependency_origins: ['https://static.site-a.example'],
      login_mode: 'none',
    },
    {
      id: 'site-b',
      name: '站点乙',
      allowed_users: ['usr_bob'],
      entry_url: 'https://site-b.example/',
      allowed_origins: ['https://site-b.example'],
      login_mode: 'manual',
    },
  ]
  const platform = await startIsolatedPlatform({
    label: 'browser_access',
    isolatedTestMode: false,
    env: {
      ...process.env,
      BROWSER_TARGETS: JSON.stringify(targets),
      SESSION_COOKIE_SECURE: 'false',
    },
    prepare: async ({ databaseUrl, redisUrl }) => {
      await createUser(databaseUrl, redisUrl, 'alice', 'usr_alice', alicePassword)
      await createUser(databaseUrl, redisUrl, 'bob', 'usr_bob', bobPassword)
    },
  })
  t.after(() => platform.stop())
  const server = await serveFrontend(platform.baseUrl)
  t.after(() => server.close())
  const root = server.resolvedUrls.local[0]
  const { browser } = await launchChromium()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)

  // 匿名访问受保护接口被拒绝，页面进入登录入口。
  const anonymous = await page.evaluate(
    async (url) => (await fetch(`${url}api/v1/systems`)).status,
    root,
  ).catch(() => null)
  assert.ok(anonymous === null || anonymous === 401)
  await page.goto(`${root}explorations/new`)
  await page.waitForURL((url) => url.pathname === '/login')
  await page.getByLabel('用户名').waitFor()

  async function login(username, password) {
    await page.getByLabel('用户名').fill(username)
    await page.getByLabel('密码').fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByTestId('current-user').waitFor()
    assert.equal(await page.getByTestId('current-user').innerText(), username)
  }

  await login('alice', 'alice-password-1')
  await page.goto(`${root}targets`)
  await page.locator('[data-slot="card-title"]', { hasText: '站点甲' }).waitFor()
  assert.equal(await page.getByText('站点乙').count(), 0)
  assert.equal(await page.getByText('免登录', { exact: true }).count(), 1)

  await page.goto(`${root}explorations/new?target=site-a`)
  await page.getByLabel('授权站点').waitFor()
  await page.getByLabel('网址').fill('https://site-a.example/app/visible')
  await page.getByLabel('目标').fill('确认站点甲入口')
  const savedResponse = page.waitForResponse(
    (res) =>
      res.request().method() === 'POST' &&
      res.url().endsWith('/api/v1/exploration-requests') &&
      res.status() === 201,
  )
  await page.getByRole('button', { name: '保存探索请求', exact: true }).click()
  const saved = await (await savedResponse).json()
  assert.equal(saved.target_id, 'site-a')
  await page.waitForURL((url) => url.searchParams.get('request') === saved.id)
  await page.getByText('确认站点甲入口', { exact: true }).first().waitFor()

  await page.getByRole('button', { name: '退出登录', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/login')
  await page.getByLabel('用户名').waitFor()
  assert.equal(await page.getByText('确认站点甲入口').count(), 0)
  assert.equal(
    await page.evaluate(() => window.sessionStorage.length + window.localStorage.length),
    0,
  )

  // 重新打开旧链接时需要重新登录；切换用户后旧账号请求被拒绝。
  await page.goto(`${root}explorations/new?request=${saved.id}`)
  await page.waitForURL((url) => url.pathname === '/login')
  await login('bob', 'bob-password-1')
  await page.goto(`${root}explorations/new?request=${saved.id}`)
  await page.getByText(/加载探索请求失败/).waitFor()
  assert.equal(await page.getByText('确认站点甲入口').count(), 0)
  await page.goto(`${root}targets`)
  await page.locator('[data-slot="card-title"]', { hasText: '站点乙' }).waitFor()
  assert.equal(await page.getByText('站点甲').count(), 0)
  assert.equal(await page.getByText('手动登录', { exact: true }).count(), 1)
})
