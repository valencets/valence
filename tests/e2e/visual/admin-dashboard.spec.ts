import { fileURLToPath } from 'node:url'
import { test, expect } from '@playwright/test'
import { DashboardPage } from '../pages/dashboard.page.js'

test.describe('Visual: Dashboard', () => {
  test.use({ storageState: 'tests/e2e/.auth/user.json' })

  test('dashboard page matches snapshot', async ({ page }) => {
    const dashboard = new DashboardPage(page)
    await dashboard.goto()
    await expect(dashboard.heading).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    await expect(page).toHaveScreenshot('dashboard-page.png', {
      mask: [
        page.locator('.stat-count')
      ],
      // toHaveScreenshot has no `style` option (Playwright ignores unknown keys), so the
      // Recent Activity rows are hidden through a stylesheet; see the file for why
      stylePath: fileURLToPath(new URL('./hide-recent-activity.css', import.meta.url))
    })
  })
})
