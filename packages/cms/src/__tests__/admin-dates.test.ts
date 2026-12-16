import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { renderListView } from '../admin/list-view.js'
import { renderDashboard } from '../admin/dashboard.js'
import { renderRevisionList } from '../admin/revision-view.js'
import { renderEditView } from '../admin/edit-view.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'

// Postgres hands back a date field (TIMESTAMPTZ) as a Date. Printing it with
// Date#toString or toLocaleString uses the server's zone: a server in Chicago
// showed 2026-12-01 as Nov 30. Every admin view must print the stored value.
const WEST = 'America/Chicago'
let previousTz: string | undefined

beforeAll(() => {
  previousTz = process.env.TZ
  process.env.TZ = WEST
})

afterAll(() => {
  if (previousTz === undefined) delete process.env.TZ
  else process.env.TZ = previousTz
})

function eventsCol () {
  return collection({
    slug: 'events',
    fields: [
      field.text({ name: 'title', required: true }),
      field.date({ name: 'starts' })
    ]
  })
}

function visibleText (html: string): string {
  return html.split(/<[^>]*>/).join('')
}

describe('admin dates with the server west of UTC', () => {
  it('the zone took effect: UTC midnight on Dec 1 is Nov 30 here', () => {
    expect(new Date('2026-12-01T00:00:00Z').getDate()).toBe(30)
  })

  it('list shows a date-only value as the stored day', () => {
    const docs = [{ id: 'a1', title: 'Launch', starts: new Date('2026-12-01T00:00:00Z') }]
    const text = visibleText(renderListView({ col: eventsCol(), docs: docs as never[] }))
    expect(text).toContain('2026-12-01')
    expect(text).not.toContain('Nov 30')
    expect(text).not.toContain('GMT')
  })

  it('list shows a value with a time as UTC, the zone the admin labels', () => {
    const docs = [{ id: 'a1', title: 'Launch', starts: new Date('2026-12-01T03:30:00Z') }]
    const text = visibleText(renderListView({ col: eventsCol(), docs: docs as never[] }))
    expect(text).toContain('2026-12-01 03:30 UTC')
  })

  it('list keeps seconds when the stored time has them', () => {
    const docs = [{ id: 'a1', title: 'Launch', starts: new Date('2026-12-01T03:30:15Z') }]
    const text = visibleText(renderListView({ col: eventsCol(), docs: docs as never[] }))
    expect(text).toContain('2026-12-01 03:30:15 UTC')
  })

  it('list shows a localized date the same way', () => {
    const col = collection({
      slug: 'events',
      fields: [field.text({ name: 'title', required: true }), field.date({ name: 'starts', localized: true })]
    })
    const docs = [{ id: 'a1', title: 'Launch', starts: JSON.stringify({ en: '2026-12-01T00:00:00+00:00' }) }]
    const html = renderListView({
      col,
      docs: docs as never[],
      localeConfig: { currentLocale: 'en', defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }] }
    })
    expect(visibleText(html)).toContain('2026-12-01')
    expect(visibleText(html)).not.toContain('T00:00')
  })

  it('dashboard shows when an item was created in UTC', () => {
    const html = renderDashboard({
      stats: [{
        slug: 'events',
        label: 'Events',
        count: 1,
        recent: [{ id: 'a1', title: 'Launch', created_at: new Date('2026-12-01T02:05:00Z') as never }]
      }]
    })
    const text = visibleText(html)
    expect(text).toContain('2026-12-01 02:05 UTC')
    expect(text).not.toContain('GMT')
  })

  it('dashboard keeps a timestamp at UTC midnight as a time, not a bare day', () => {
    const html = renderDashboard({
      stats: [{
        slug: 'events',
        label: 'Events',
        count: 1,
        recent: [{ id: 'a1', title: 'Launch', created_at: new Date('2026-12-01T00:00:00Z') as never }]
      }]
    })
    expect(visibleText(html)).toContain('2026-12-01 00:00 UTC')
  })

  it('dashboard item label that is a date shows the stored day', () => {
    const html = renderDashboard({
      stats: [{
        slug: 'events',
        label: 'Events',
        count: 1,
        recent: [{ id: 'a1', starts: new Date('2026-12-01T00:00:00Z') as never, created_at: null }]
      }]
    })
    const text = visibleText(html)
    expect(text).toContain('2026-12-01')
    expect(text).not.toContain('GMT')
  })

  it('revision history shows each revision time in UTC', () => {
    const html = renderRevisionList('events', 'a1', [
      { id: 'r1', revision_number: 1, created_at: new Date('2026-12-01T02:05:00Z') as never }
    ])
    const text = visibleText(html)
    expect(text).toContain('2026-12-01 02:05 UTC')
    expect(text).not.toContain('11/30')
  })

  it('edit form puts the stored day in the date input', () => {
    const html = renderEditView(eventsCol(), { id: 'a1', title: 'Launch', starts: new Date('2026-12-01T00:00:00Z') })
    expect(html).toMatch(/type="date" name="starts" value="2026-12-01"/)
  })
})
