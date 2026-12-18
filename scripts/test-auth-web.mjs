// Run against a local Next server backed by a disposable Wrangler database.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const baseURL = 'http://127.0.0.1:3000'
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ baseURL })
  const email = randomUUID() + '@example.com'
  const password = randomUUID()
  await page.goto('/')
  await page.waitForURL('/login')
  await page.goto('/register')
  for (const route of ['register', 'login']) {
    const form = page.locator('form')
    // The native fallback must never send credentials in the query string.
    assert.equal(await form.evaluate(el => el.method), 'post', route)
    if (route === 'register') {
      await page.fill('#user', 'ReviewUser')
      await page.fill('#checkPassword', password)
    }
    await page.fill('#email', email)
    await page.fill('#password', password)
    await form.locator('button[type=submit]').click()
    await page.waitForURL(route === 'register' ? '/login?registered=1' : '/')
  }
  await page.reload()
  await page.getByText('ReviewUser', { exact: false }).first().waitFor()
  const endpoint = '**/api/repositories'
  await page.route(endpoint, route => route.fulfill({ status: 500 }))
  await page.reload()
  await page.getByText('リポジトリを取得できませんでした。').waitFor()
  assert.equal(await page.getByText('まだリポジトリがありません。').count(), 0)
  await page.unroute(endpoint)
  await page.getByRole('button', { name: '再読み込み' }).click()
  await page.getByText('まだリポジトリがありません。').waitFor()
  await page.getByLabel('新しいリポジトリ名').fill('   ')
  await page.getByRole('button', { name: '非公開で作成' }).click()
  await page.getByText('リポジトリ名は1〜100文字で入力してください。').waitFor()
  await page.getByLabel('新しいリポジトリ名').fill('ReviewRepo')
  await page.getByRole('button', { name: '非公開で作成' }).click()
  await page.getByText('ReviewRepo', { exact: true }).waitFor()
  await page.reload()
  await page.getByText('ReviewRepo', { exact: true }).waitFor()
  const openRepo = page.getByRole('button', { name: 'ReviewRepo', exact: true })
  await openRepo.click()
  await page.getByText('説明はありません。').waitFor()
  await page.getByText(/^非公開 · 更新日/).waitFor()
  await openRepo.click()
  await page.route('**/api/repositories/*', route => route.fulfill({ status: 404 }), { times: 1 })
  await openRepo.click()
  await page.getByText('このリポジトリは見つからないか、閲覧できません。').waitFor()
  assert.equal(await page.getByText('説明はありません。').count(), 0)
  await openRepo.click()
  await openRepo.click()
  await page.getByText('説明はありません。').waitFor()
  await page.getByRole('button', { name: '設定を編集' }).click()
  await page.getByLabel('リポジトリ名', { exact: true }).fill('ReviewRepo2')
  await page.getByLabel('説明').fill('更新した説明')
  await page.getByLabel('このリポジトリを公開する').check()
  await page.getByRole('button', { name: '設定を保存' }).click()
  await page.getByText('更新した説明').waitFor()
  await page.getByText(/^公開 · 更新日/).waitFor()
  await page.getByRole('button', { name: 'ReviewRepo2', exact: true }).waitFor()
  await page.getByRole('button', { name: '設定を編集' }).click()
  await page.getByLabel('説明').fill('保存に失敗する説明')
  await page.route('**/api/repositories/*', route =>
    route.request().method() === 'PATCH' ? route.fulfill({ status: 500 }) : route.continue())
  await page.getByRole('button', { name: '設定を保存' }).click()
  await page.getByText(/設定を保存できませんでした/).waitFor()
  await page.unroute('**/api/repositories/*')
  await page.getByRole('button', { name: 'キャンセル' }).click()
  await page.getByText('更新した説明').waitFor()
  await page.getByRole('button', { name: 'ログアウト' }).click()
  await page.waitForURL('/login')
  await page.goto('/')
  await page.waitForURL('/login')
} finally {
  await browser.close()
}
