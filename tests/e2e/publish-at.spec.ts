import { test, expect } from '@playwright/test'

// The admin edit form had no input for publish_at, so an editor could not
// schedule a draft. In a real browser: set the time, save the draft, see it
// stored and shown; Publish with a time set is refused; clearing it publishes.

interface ArticleDoc { readonly id: string, readonly title: string, readonly _status: string, readonly publish_at: string | null }

test.describe('Scheduled publish in the admin', () => {
  test.use({ storageState: 'tests/e2e/.auth/user.json' })

  test('an editor schedules a draft, and Publish waits for the time to be cleared', async ({ page }) => {
    const title = `Scheduled ${Date.now()}`
    await page.goto('/admin/articles/new')
    const when = page.locator('input[type="datetime-local"][name="publish_at"]')
    await expect(when).toBeVisible()
    await expect(page.locator('form.admin-form')).toContainText('UTC')

    await page.locator('input.form-input[name="title"]').fill(title)
    await when.fill('2099-01-01T09:00')
    await page.getByRole('button', { name: 'Save Draft' }).click()
    await expect(page).toHaveURL(/\/admin\/articles$/)

    const list = await page.request.get('/api/articles?draft=true&limit=100')
    expect(list.ok()).toBe(true)
    const body: { docs: ArticleDoc[] } = await list.json()
    const doc = body.docs.find(d => d.title === title)
    expect(doc?._status).toBe('draft')
    expect(new Date(doc?.publish_at ?? '').toISOString()).toBe('2099-01-01T09:00:00.000Z')

    await page.goto(`/admin/articles/${doc!.id}/edit`)
    await expect(when).toHaveValue('2099-01-01T09:00')
    await expect(page.locator('.status-badge')).toContainText('Scheduled')
    await expect(page.locator('.status-badge')).toContainText('2099-01-01 09:00 UTC')

    // Publish with a time still set would skip the schedule: refused, nothing saved.
    await page.getByRole('button', { name: 'Publish', exact: true }).click()
    await expect(page.locator('.toast-message')).toContainText('publish_at')
    await expect(when).toHaveValue('2099-01-01T09:00')

    await page.goto(`/admin/articles/${doc!.id}/edit`)
    await when.fill('')
    await page.getByRole('button', { name: 'Publish', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/articles$/)

    await page.goto(`/admin/articles/${doc!.id}/edit`)
    await expect(page.locator('.status-badge')).toHaveText('Published')
    await expect(when).toHaveCount(0)
  })
})
