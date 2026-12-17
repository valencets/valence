import { test, expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { EditPage } from './pages/edit.page.js'

// The admin printed a stored date with Date#toString in the server's zone: with the
// server in Chicago (global-setup.ts sets it) 2026-12-01 showed as Nov 30, and saving
// a date that had a time of day cut it to midnight. Works on the hidden `appointments`
// collection, which no other spec touches; each test finds its own row by title.

async function appointment (page: Page, title: string): Promise<Record<string, unknown>> {
  const res = await page.request.get('/api/appointments?limit=100')
  expect(res.status()).toBe(200)
  const body = await res.json() as { docs: Array<Record<string, unknown>> }
  const doc = body.docs.find(d => d.title === title)
  expect(doc).toBeDefined()
  return doc!
}

test.describe('Admin dates', () => {
  test('a date picked in the form shows as that day in the list', async ({ page }) => {
    const edit = new EditPage(page)
    await edit.gotoNew('appointments')
    await edit.fillField('title', 'Haircut on the first')
    await page.locator('input[type="date"][name="startsAt"]').fill('2026-12-01')
    await edit.save()
    await expect(page).toHaveURL(/\/admin\/appointments$/)

    const row = page.locator('tr', { hasText: 'Haircut on the first' })
    await expect(row).toContainText('2026-12-01')
    await expect(row).not.toContainText('Nov 30')
    expect((await appointment(page, 'Haircut on the first')).startsAt).toBe('2026-12-01T00:00:00.000Z')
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
})
