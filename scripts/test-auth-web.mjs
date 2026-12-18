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
  await page.getByRole('button', { name: 'ログアウト' }).click()
  await page.waitForURL('/login')
  await page.goto('/')
  await page.waitForURL('/login')
} finally {
  await browser.close()
}
