import { test, expect } from '@playwright/test'
import { EditPage } from './pages/edit.page.js'

// A field's defaultValue was read by nothing: the new form started empty and a create
// that left a field out stored no value. Works on the hidden `tickets` collection
// (global-setup.ts), which no other spec touches; each test finds its own row by title.

async function ticket (page: import('@playwright/test').Page, title: string): Promise<Record<string, unknown>> {
  const res = await page.request.get('/api/tickets?limit=100')
  expect(res.status()).toBe(200)
  const body = await res.json() as { docs: Array<Record<string, unknown>> }
  const doc = body.docs.find(d => d.title === title)
  expect(doc).toBeDefined()
  return doc!
}

test.describe('Field defaults', () => {
  test('the new form starts on the defaults and saves them', async ({ page }) => {
    const edit = new EditPage(page)
    await edit.gotoNew('tickets')
    await expect(page.locator('select[name="priority"]')).toHaveValue('normal')
    expect(await edit.getFieldValue('seats')).toBe('2')
    await expect(page.locator('input[type="checkbox"][name="open"]')).toBeChecked()

    await edit.fillField('title', 'Leaky tap')
    await edit.save()
    await expect(page).toHaveURL(/\/admin\/tickets$/)

    const doc = await ticket(page, 'Leaky tap')
    expect(doc.priority).toBe('normal')
    expect(doc.seats).toBe(2)
    expect(doc.open).toBe(true)
  })

  test('a default the editor clears or unticks is not put back', async ({ page }) => {
    const edit = new EditPage(page)
    await edit.gotoNew('tickets')
    await edit.fillField('title', 'Broken lamp')
    await edit.fillField('seats', '')
    await edit.uncheckField('open')
    await page.locator('select[name="priority"]').selectOption('high')
    await edit.save()
    await expect(page).toHaveURL(/\/admin\/tickets$/)

    const doc = await ticket(page, 'Broken lamp')
    expect(doc.seats).toBeNull()
    expect(doc.open).toBe(false)
    expect(doc.priority).toBe('high')
  })
})
