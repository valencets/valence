import { test, expect } from '@playwright/test'

// The admin hides val-input and val-button until @valencets/ui registers them.
// When that lazy chunk failed to load, the error was dropped and the login form
// stayed invisible with no message. The bundler names the chunk after the ui
// package's dist/index.js, hence "dist-<hash>.js".

test.describe('Admin component load failure', () => {
  test.use({ storageState: { cookies: [], origins: [] } })

  test('the login page says so when the ui components fail to load', async ({ page }) => {
    const consoleErrors: string[] = []
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
    await page.route(/\/admin\/_assets\/dist-[A-Z0-9]+\.js$/, route => route.abort())

    await page.goto('/admin/login')

    await expect(page.getByRole('alert')).toContainText('could not load')
    expect(consoleErrors.join('\n')).toContain('UI components failed to load')
  })

  // admin-client.js imports @valencets/ui statically for the theme manager, so
  // esbuild puts the ui code in a shared chunk-<hash>.js. When that chunk fails,
  // admin-client.js itself never runs and cannot report anything.
  test('the login page says so when the shared admin chunk fails to load', async ({ page }) => {
    const consoleErrors: string[] = []
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
    await page.route(/\/admin\/_assets\/chunk-[A-Z0-9]+\.js$/, route => route.abort())

    await page.goto('/admin/login')

    await expect(page.getByRole('alert')).toContainText('could not load')
    await expect(page.locator('[data-admin-load-error]')).toHaveCount(1)
    expect(consoleErrors.join('\n')).toContain('admin script failed to load')
  })

  test('the login page says so when admin-client.js itself fails to load', async ({ page }) => {
    await page.route(/\/admin\/_assets\/admin-client\.js$/, route => route.abort())

    await page.goto('/admin/login')

    await expect(page.getByRole('alert')).toContainText('could not load')
  })

  test('no message when the ui components load', async ({ page }) => {
    await page.goto('/admin/login')
    await expect(page.locator('val-input[name="email"]')).toBeVisible()
    await expect(page.locator('[data-admin-load-error]')).toHaveCount(0)
  })
})

test.describe('Admin component load failure, signed in', () => {
  test('an admin page says so when the shared admin chunk fails to load', async ({ page }) => {
    await page.route(/\/admin\/_assets\/chunk-[A-Z0-9]+\.js$/, route => route.abort())

    await page.goto('/admin/posts/new')

    await expect(page.locator('[data-admin-load-error]')).toContainText('could not load')
  })
})
