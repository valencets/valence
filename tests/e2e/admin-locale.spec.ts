import { test, expect, type Page } from '@playwright/test'

// #388 rewired the list's locale selector, but the admin never received the CMS localization
// setting, so neither the selector nor the edit form's locale tabs appeared in a running app.
// The localized `pages` collection and its rows are seeded in global-setup.ts.

async function cellTexts (page: Page): Promise<string> {
  return (await page.locator('table tbody td').allTextContents()).join('|')
}

test.describe('Admin localization', () => {
  test.use({ storageState: 'tests/e2e/.auth/user.json' })

  test('the locale selector switches the list and links keep the locale', async ({ page }) => {
    await page.goto('/admin/pages')
    const selector = page.locator('select.locale-selector')
    await expect(selector).toHaveValue('en')
    expect(await cellTexts(page)).toContain('Harbour guide')

    await selector.selectOption('es')

    await expect(page).toHaveURL(/locale=es/)
    await expect(page.locator('select.locale-selector')).toHaveValue('es')
    const spanish = await cellTexts(page)
    expect(spanish).toContain('Guía del puerto')
    // No Spanish title yet: the list falls back to English instead of a blank cell
    expect(spanish).toContain('Opening hours')

    await page.locator('table thead a', { hasText: 'title' }).click()
    await expect(page).toHaveURL(/sort=title/)
    await expect(page).toHaveURL(/locale=es/)
  })

  test('the edit form shows locale tabs, and a Spanish save keeps the English title', async ({ page }) => {
    await page.goto('/admin/pages?locale=es')
    await page.locator('table tbody tr', { hasText: 'Horarios del ferry' }).locator('.actions-cell .action-link').click()
    await expect(page).toHaveURL(/\/admin\/pages\/.*\/edit\?locale=es/)
    const editUrl = page.url().split('?')[0] ?? ''

    await expect(page.locator('.locale-tabs a')).toHaveText(['English', 'Español'])
    await expect(page.locator('.locale-tab-active')).toHaveText('Español')
    await expect(page.locator('input[name="title"]')).toHaveValue('Horarios del ferry')

    await page.locator('.locale-tabs a', { hasText: 'English' }).click()
    await expect(page.locator('.locale-tab-active')).toHaveText('English')
    await expect(page.locator('input[name="title"]')).toHaveValue('Ferry times')

    await page.locator('.locale-tabs a', { hasText: 'Español' }).click()
    await page.locator('input[name="title"]').fill('Horarios de verano')
    await page.getByRole('button', { name: 'Save', exact: true }).click()

    await expect(page).toHaveURL(/\/admin\/pages\?locale=es$/)
    expect(await cellTexts(page)).toContain('Horarios de verano')

    await page.goto(editUrl)
    await expect(page.locator('input[name="title"]')).toHaveValue('Ferry times')
    await page.goto(`${editUrl}?locale=es`)
    await expect(page.locator('input[name="title"]')).toHaveValue('Horarios de verano')
  })
})
