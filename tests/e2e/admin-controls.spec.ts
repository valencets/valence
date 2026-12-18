import { test, expect, type Page } from '@playwright/test'
import { ListPage } from './pages/list.page.js'

// #388: list controls and array rows that rendered but did nothing in a real browser.
// The admin CSP allows scripts by nonce only, so these run through admin-client listeners.
// The `tasks` collection and its rows are seeded in global-setup.ts. Assertions name rows
// instead of counting them where another test may change a row's status.

async function rowTitles (page: Page): Promise<string[]> {
  const cells = page.locator('table tbody tr')
  return (await cells.allTextContents()).map(t => t.replace(/\s+/g, ' ').trim())
}

function hasTitle (titles: readonly string[], title: string): boolean {
  return titles.some(t => t.includes(title))
}

test.describe('Admin list controls (#388)', () => {
  test.use({ storageState: 'tests/e2e/.auth/user.json' })

  test('status filter shows only drafts and marks the active link', async ({ page }) => {
    const list = new ListPage(page)
    await list.goto('tasks')
    await page.locator('.list-filters a.filter-link', { hasText: 'Draft' }).click()

    await expect(page).toHaveURL(/filter_status=draft/)
    await expect(page.locator('.list-filters a.filter-link.filter-active')).toHaveText('Draft')
    const titles = await rowTitles(page)
    expect(hasTitle(titles, 'Draft low')).toBe(true)
    expect(hasTitle(titles, 'Draft high')).toBe(true)
    expect(hasTitle(titles, 'Published high')).toBe(false)
  })

  test('select filter submits on change and keeps its value', async ({ page }) => {
    const list = new ListPage(page)
    await list.goto('tasks')
    await page.locator('select[name="filter_priority"]').selectOption('high')

    await expect(page).toHaveURL(/filter_priority=high/)
    await expect(page.locator('select[name="filter_priority"]')).toHaveValue('high')
    const titles = await rowTitles(page)
    expect(hasTitle(titles, 'Draft high')).toBe(true)
    expect(hasTitle(titles, 'Published high')).toBe(true)
    expect(hasTitle(titles, 'Draft low')).toBe(false)
  })

  test('status and select filters combine', async ({ page }) => {
    await page.goto('/admin/tasks?filter_priority=high')
    await page.locator('.list-filters a.filter-link', { hasText: 'Published' }).click()

    await expect(page).toHaveURL(/filter_status=published/)
    await expect(page).toHaveURL(/filter_priority=high/)
    const titles = await rowTitles(page)
    expect(hasTitle(titles, 'Published high')).toBe(true)
    expect(hasTitle(titles, 'Draft high')).toBe(false)
  })

  test('select all checks every row and the bulk bar counts them', async ({ page }) => {
    const list = new ListPage(page)
    await list.goto('tasks')
    const rows = page.locator('.bulk-row-check')
    const total = await rows.count()
    expect(total).toBeGreaterThanOrEqual(4)

    const all = page.locator('.bulk-select-all')
    await all.check()
    for (let i = 0; i < total; i++) await expect(rows.nth(i)).toBeChecked()
    await expect(page.locator('val-bulk-bar .count')).toHaveText(`${total} selected`)

    await rows.first().uncheck()
    await expect(all).not.toBeChecked()
    expect(await all.evaluate(el => (el as HTMLInputElement).indeterminate)).toBe(true)
    await expect(page.locator('val-bulk-bar .count')).toHaveText(`${total - 1} selected`)

    // A mixed box checks every row on the next click, then clears them all
    await all.click()
    for (let i = 0; i < total; i++) await expect(rows.nth(i)).toBeChecked()
    await expect(page.locator('val-bulk-bar .count')).toHaveText(`${total} selected`)
    await all.click()
    for (let i = 0; i < total; i++) await expect(rows.nth(i)).not.toBeChecked()
  })
})

test.describe('Admin array rows (#388)', () => {
  test.use({ storageState: 'tests/e2e/.auth/user.json' })

  test('array rows render, add, remove and save', async ({ page }) => {
    await page.goto('/admin/tasks')
    await page.locator('table tbody tr', { hasText: 'Array task' }).locator('.actions-cell .action-link').click()
    await expect(page).toHaveURL(/\/admin\/tasks\/.*\/edit/)
    const editUrl = page.url()

    const field = page.locator('.array-field[data-field="steps"]')
    const rows = field.locator('.array-rows > .array-row')
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0).locator('input[name="steps[0][label]"]')).toHaveValue('Plan')
    await expect(rows.nth(0).locator('input[type="checkbox"][name="steps[0][done]"]')).toBeChecked()
    await expect(rows.nth(1).locator('input[name="steps[1][label]"]')).toHaveValue('Build')

    // Add a row, fill it, tick it, then remove the first row
    await field.locator('.array-add').click()
    await expect(rows).toHaveCount(3)
    await rows.nth(2).locator('input[name="steps[2][label]"]').fill('Ship')
    await rows.nth(2).locator('input[type="checkbox"][name="steps[2][done]"]').check()
    await rows.nth(0).locator('.array-remove').click()
    await expect(rows).toHaveCount(2)

    const hidden = field.locator(':scope > input[type="hidden"][name="steps"]')
    const saved = JSON.parse(await hidden.inputValue()) as Array<{ label?: string, done?: string }>
    expect(saved.map(r => r.label)).toEqual(['Build', 'Ship'])

    // Let autosave post the form first: it shares the page's CSRF token with Publish
    await expect(page.locator('val-autosave .status')).toHaveText(/Saved at/, { timeout: 10_000 })
    await page.getByRole('button', { name: 'Publish', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/tasks(\?|$)/)
    await expect(page.locator('.toast-message')).toContainText('updated successfully')

    await page.goto(editUrl)
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0).locator('input[name="steps[0][label]"]')).toHaveValue('Build')
    await expect(rows.nth(0).locator('input[type="checkbox"][name="steps[0][done]"]')).not.toBeChecked()
    await expect(rows.nth(1).locator('input[name="steps[1][label]"]')).toHaveValue('Ship')
    await expect(rows.nth(1).locator('input[type="checkbox"][name="steps[1][done]"]')).toBeChecked()
  })
})

test.describe('Admin grid view (#388)', () => {
  test.use({ storageState: 'tests/e2e/.auth/user.json' })

  // global-setup seeds 27 rows in the `files` upload collection, so the list has two pages
  test('grid toggle shows the grid and paging keeps it', async ({ page }) => {
    await page.goto('/admin/files')
    await expect(page.locator('table tbody tr')).toHaveCount(25)
    await page.locator('.view-toggle a', { hasText: 'Grid' }).click()

    await expect(page).toHaveURL(/view=grid/)
    await expect(page.locator('.view-toggle a.view-toggle-active')).toHaveText('Grid')
    await expect(page.locator('.grid-view .grid-card')).toHaveCount(25)
    await expect(page.locator('table tbody tr')).toHaveCount(0)

    await page.locator('nav.pagination a.pagination-link', { hasText: 'Next' }).click()
    await expect(page).toHaveURL(/page=2/)
    await expect(page).toHaveURL(/view=grid/)
    await expect(page.locator('.grid-view .grid-card')).toHaveCount(2)

    await page.locator('.view-toggle a', { hasText: 'Table' }).click()
    await expect(page).toHaveURL(/view=table/)
    await expect(page.locator('.grid-view')).toHaveCount(0)
    await expect(page.locator('table tbody tr').first()).toBeVisible()
  })
})

test.describe('Admin controls under the nonce-only CSP (#388)', () => {
  test.use({ storageState: 'tests/e2e/.auth/user.json' })

  // Inline on* attributes are blocked by the admin CSP: they render, but the browser
  // refuses to run them. Count both the attributes and the browser's refusals.
  async function inlineHandlers (page: Page): Promise<string[]> {
    return page.evaluate(() => {
      const found: string[] = []
      for (const el of document.querySelectorAll('*')) {
        for (const attr of el.getAttributeNames()) {
          if (attr.startsWith('on')) found.push(`${el.tagName.toLowerCase()}[${attr}]`)
        }
      }
      return found
    })
  }

  test('list and edit pages carry no inline handlers and the browser blocks nothing', async ({ page }) => {
    const violations: string[] = []
    await page.exposeFunction('reportCspViolation', (v: string) => { violations.push(v) })
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => {
        const report = (window as unknown as { reportCspViolation: (v: string) => void }).reportCspViolation
        report(`${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`)
      })
    })

    await page.goto('/admin/tasks')
    expect(await inlineHandlers(page)).toEqual([])
    await page.locator('.bulk-select-all').check()
    await page.locator('.bulk-select-all').uncheck()
    await page.locator('select[name="filter_priority"]').selectOption('low')
    await expect(page).toHaveURL(/filter_priority=low/)
    expect(await inlineHandlers(page)).toEqual([])

    await page.goto('/admin/files?view=grid')
    expect(await inlineHandlers(page)).toEqual([])

    await page.goto('/admin/tasks/new')
    await expect(page.locator('.array-field[data-field="steps"]')).toBeVisible()
    expect(await inlineHandlers(page)).toEqual([])

    expect(violations).toEqual([])
  })
})
