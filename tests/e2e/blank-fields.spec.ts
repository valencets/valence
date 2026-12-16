import { test, expect } from '@playwright/test'
import { EditPage } from './pages/edit.page.js'

// The admin form posts '' for an empty input: clearing an optional field must clear
// the stored value, and a required text of only spaces must be refused. Works on the
// hidden `events` collection (global-setup.ts), which no other spec touches.

async function eventId (page: import('@playwright/test').Page): Promise<string> {
  const res = await page.request.get('/api/events?limit=100')
  expect(res.status()).toBe(200)
  const body = await res.json() as { docs: Array<{ id: string, title: string }> }
  const doc = body.docs.find(d => d.title === 'Harbour Talk')
  expect(doc).toBeDefined()
  return doc!.id
}

test.describe('Blank form values', () => {
  test('clearing an optional number, date and select in the edit form stores no value', async ({ page }) => {
    const id = await eventId(page)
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
    expect(doc.title).toBe('Harbour Talk')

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
