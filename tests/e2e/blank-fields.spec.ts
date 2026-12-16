import { test, expect } from '@playwright/test'
import { EditPage } from './pages/edit.page.js'

// The admin form posts '' for an empty input: clearing an optional field must clear
// the stored value, and a required text of only spaces must be refused. Works on the
// hidden `events` collection (global-setup.ts), which no other spec touches.

// Each run makes its own event: with CI retries, a run that failed after Save would
// leave a shared seeded row cleared and fail every retry at its first check.
async function newEvent (page: import('@playwright/test').Page): Promise<string> {
  const title = `Harbour Talk ${Date.now()}-${test.info().retry}`
  const edit = new EditPage(page)
  await edit.gotoNew('events')
  await edit.fillField('title', title)
  await edit.fillField('seats', '40')
  await edit.fillField('startsOn', '2026-12-01')
  await page.locator('select[name="kind"]').selectOption('talk')
  await edit.save()
  await expect(page).toHaveURL(/\/admin\/events$/)
  const res = await page.request.get('/api/events?limit=100')
  expect(res.status()).toBe(200)
  const body = await res.json() as { docs: Array<{ id: string, title: string }> }
  const doc = body.docs.find(d => d.title === title)
  expect(doc).toBeDefined()
  return doc!.id
}

test.describe('Blank form values', () => {
  test('clearing an optional number, date and select in the edit form stores no value', async ({ page }) => {
    const id = await newEvent(page)
    const edit = new EditPage(page)
    await edit.goto('events', id)
    expect(await edit.getFieldValue('seats')).toBe('40')
    expect(await edit.getFieldValue('startsOn')).toBe('2026-12-01')
    await expect(page.locator('select[name="kind"]')).toHaveValue('talk')

    await edit.fillField('seats', '')
    await edit.fillField('startsOn', '')
    await page.locator('select[name="kind"]').selectOption('')
    await edit.save()
    await expect(page).toHaveURL(/\/admin\/events$/)

    const res = await page.request.get(`/api/events/${id}`)
    expect(res.status()).toBe(200)
    const doc = await res.json() as Record<string, unknown>
    expect(doc.seats).toBeNull()
    expect(doc.startsOn).toBeNull()
    expect(doc.kind).toBeNull()
    expect(String(doc.title)).toMatch(/^Harbour Talk /)

    await edit.goto('events', id)
    expect(await edit.getFieldValue('seats')).toBe('')
    expect(await edit.getFieldValue('startsOn')).toBe('')
    await expect(page.locator('select[name="kind"]')).toHaveValue('')
  })

  test('a title of only spaces is refused with a field message', async ({ page }) => {
    const edit = new EditPage(page)
    await edit.gotoNew('events')
    await edit.fillField('title', '   ')
    await edit.save()

    await expect(page.locator('.toast')).toContainText('title: Required')
  })

  test('an optional select offers None and starts on it for a new document', async ({ page }) => {
    await page.goto('/admin/events/new')
    const select = page.locator('select[name="kind"]')
    await expect(select).toHaveValue('')
    await expect(select.locator('option').first()).toHaveText('\u2014 None \u2014')
  })
})

// Autosave posts the whole form while the editor types. With a required title cleared to
// retype it, it wrote the raw '' of the emptied number and date to Postgres and failed.
test.describe('Autosave with a blank required field', () => {
  test('saves the emptied number and date, keeps the title and says what it did not save', async ({ page }) => {
    const title = `Memo ${Date.now()}-${test.info().retry}`
    const edit = new EditPage(page)
    await edit.gotoNew('memos')
    await edit.fillField('title', title)
    await edit.fillField('seats', '12')
    await edit.fillField('startsOn', '2026-12-01')
    await page.getByRole('button', { name: 'Save Draft', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/memos(\?|$)/)
    await page.locator('tr', { hasText: title }).getByRole('link', { name: 'Edit' }).click()
    await expect(page).toHaveURL(/\/admin\/memos\/[^/]+\/edit$/)
    const editUrl = page.url()

    await edit.fillField('title', '')
    await edit.fillField('seats', '')
    await edit.fillField('startsOn', '')
    await expect(page.locator('val-autosave .status')).toHaveText(/^Saved at .+; not saved: title: Required$/, { timeout: 10_000 })

    await page.goto(editUrl)
    expect(await edit.getFieldValue('title')).toBe(title)
    expect(await edit.getFieldValue('seats')).toBe('')
    expect(await edit.getFieldValue('startsOn')).toBe('')
  })
})
