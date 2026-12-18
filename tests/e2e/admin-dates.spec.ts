import { test, expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { EditPage } from './pages/edit.page.js'

// The admin printed a stored date with Date#toString in the server's zone: with the
// server in Chicago (global-setup.ts sets it) 2026-12-01 showed as Nov 30, and saving
// a date that had a time of day cut it to midnight. Works on the hidden `appointments`
// collection, which no other spec touches; each test finds its own row by title
// (seeded in global-setup.ts, or added under a name of its own).

async function appointment (page: Page, title: string): Promise<Record<string, unknown>> {
  const res = await page.request.get('/api/appointments?limit=100')
  expect(res.status()).toBe(200)
  const body = await res.json() as { docs: Array<Record<string, unknown>> }
  const doc = body.docs.find(d => d.title === title)
  expect(doc).toBeDefined()
  return doc!
}

test.describe('Admin dates', () => {
  test('a date picked in the form shows as that day in the list', async ({ page }, testInfo) => {
    // Each try adds a row, so a retry (or --repeat-each) names its own
    const title = `Haircut on the first, run ${testInfo.repeatEachIndex + 1} try ${testInfo.retry + 1}`
    const edit = new EditPage(page)
    await edit.gotoNew('appointments')
    await edit.fillField('title', title)
    await page.locator('input[type="date"][name="startsAt"]').fill('2026-12-01')
    await edit.save()
    await expect(page).toHaveURL(/\/admin\/appointments$/)

    const row = page.locator('tr', { hasText: title })
    await expect(row).toContainText('2026-12-01')
    await expect(row).not.toContainText('Nov 30')
    expect((await appointment(page, title)).startsAt).toBe('2026-12-01T00:00:00.000Z')
  })

  test('a date with a time shows in UTC and survives an unchanged save', async ({ page }) => {
    const title = 'Dentist at half three'
    await page.goto('/admin/appointments')
    const row = page.locator('tr', { hasText: title })
    await expect(row).toContainText('2026-12-01 03:30 UTC')

    await row.getByRole('link', { name: 'Edit' }).click()
    const input = page.locator('input[name="startsAt"]')
    await expect(input).toHaveAttribute('type', 'datetime-local')
    await expect(input).toHaveValue('2026-12-01T03:30')

    await new EditPage(page).save()
    await expect(page).toHaveURL(/\/admin\/appointments$/)
    expect((await appointment(page, title)).startsAt).toBe('2026-12-01T03:30:00.000Z')
  })

  test('a time with milliseconds survives an unchanged save and prints in UTC in the history', async ({ page }) => {
    const title = 'Physio at quarter past'
    const id = String((await appointment(page, title)).id)
    const edit = new EditPage(page)
    await edit.goto('appointments', id)
    // The page sends .250; the browser reports (and posts) the shortest form, .25
    await expect(page.locator('input[name="startsAt"]')).toHaveValue('2026-12-03T09:15:30.25')

    // A browser refuses to submit a value the input's step does not allow
    await edit.save()
    await expect(page).toHaveURL(/\/admin\/appointments$/)
    expect((await appointment(page, title)).startsAt).toBe('2026-12-03T09:15:30.250Z')

    await page.goto(`/admin/appointments/${id}/history`)
    await page.getByRole('link', { name: /^Revision \d+$/ }).first().click()
    const startsRow = page.locator('table.diff-table tr', { hasText: 'startsAt' })
    await expect(startsRow).toContainText('2026-12-03 09:15:30 UTC')
    await expect(startsRow).not.toContainText('T09:15')
  })

  test('a date with a time in an array row keeps its UTC after the row is edited', async ({ page }) => {
    const title = 'Coach trip'
    const id = String((await appointment(page, title)).id)
    const edit = new EditPage(page)
    await edit.goto('appointments', id)
    const at = page.locator('input[name="stops[0][at]"]')
    await expect(at).toHaveAttribute('type', 'datetime-local')
    await expect(at).toHaveValue('2026-12-01T10:30')

    await page.locator('input[name="stops[0][label]"]').fill('Harbour wall')
    await edit.save()
    await expect(page).toHaveURL(/\/admin\/appointments$/)

    const stops = (await appointment(page, title)).stops as Array<{ label: string, at: string }>
    expect(stops[0]?.label).toBe('Harbour wall')
    expect(stops[0]?.at).toMatch(/Z$/)
    expect(new Date(stops[0]?.at ?? '').toISOString()).toBe('2026-12-01T10:30:00.000Z')
  })
})
