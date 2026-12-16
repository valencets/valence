import { test, expect } from '@playwright/test'
import { EditPage } from './pages/edit.page.js'

// The admin form posts '' for an empty input: clearing an optional field must clear
// the stored value, and a required text of only spaces must be refused.

test.describe('Blank form values', () => {
  test('clearing an optional date in the edit form leaves the post with no date', async ({ page }) => {
    const edit = new EditPage(page)
    await edit.gotoNew('posts')
    await edit.fillField('title', 'Blank Date Post')
    await edit.fillField('slug', 'blank-date-post')
    await edit.fillField('publishedAt', '2026-12-01')
    await edit.save()
    await expect(page).toHaveURL(/\/admin\/posts$/)

    const editLink = page.locator('table tbody tr', { hasText: 'Blank Date Post' }).locator('.action-link')
    await editLink.click()
    await expect(page).toHaveURL(/\/admin\/posts\/.*\/edit/)
    const editUrl = page.url()
    expect(await edit.getFieldValue('publishedAt')).toBe('2026-12-01')

    await edit.fillField('publishedAt', '')
    await edit.save()
    await expect(page).toHaveURL(/\/admin\/posts$/)

    await page.goto(editUrl)
    expect(await edit.getFieldValue('publishedAt')).toBe('')
    expect(await edit.getFieldValue('title')).toBe('Blank Date Post')

    await edit.confirmDelete()
    await expect(page).toHaveURL(/\/admin\/posts/)
  })

  test('a title of only spaces is refused with a field message', async ({ page }) => {
    const edit = new EditPage(page)
    await edit.gotoNew('posts')
    await edit.fillField('title', '   ')
    await edit.fillField('slug', 'spaces-only-title')
    await edit.save()

    await expect(page.locator('.toast-error, .toast')).toContainText('title: Required')
    await page.goto('/admin/posts')
    await expect(page.locator('table')).not.toContainText('spaces-only-title')
  })

  test('an optional select offers None and starts on it for a new document', async ({ page }) => {
    await page.goto('/admin/tasks/new')
    const select = page.locator('select[name="priority"]')
    await expect(select).toHaveValue('')
    await expect(select.locator('option').first()).toHaveText('\u2014 None \u2014')
  })
})
