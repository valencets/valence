import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { renderListView } from '../admin/list-view.js'
import { renderDashboard } from '../admin/dashboard.js'
import { renderRevisionList } from '../admin/revision-view.js'
import { renderEditView } from '../admin/edit-view.js'
import { renderFieldInput } from '../admin/field-renderers.js'
import { decodeAdminForm, toFormValue } from '../admin/form-body.js'
import { formatDateValue } from '../admin/format-date.js'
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
    expect(text).not.toContain('00:00')
    expect(text).not.toContain('Nov 30')
    expect(text).not.toContain('GMT')
  })

  it('a date field at UTC midnight prints as the bare day; one second later it prints the time', () => {
    expect(formatDateValue(new Date('2026-12-01T00:00:00Z'))).toBe('2026-12-01')
    expect(formatDateValue('2026-12-01T00:00:00.000Z')).toBe('2026-12-01')
    expect(formatDateValue(new Date('2026-12-01T00:00:01Z'))).toBe('2026-12-01 00:00:01 UTC')
    expect(formatDateValue(new Date('2026-12-01T00:00:00.001Z'))).not.toBe('2026-12-01')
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
    expect(text).not.toContain('00:00 UTC')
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

// The date input holds only a day, so a stored time of day was dropped on the next save.
describe('admin date form keeps a time of day', () => {
  const starts = field.date({ name: 'starts' })

  it('form value of a date-only Date is the day', () => {
    expect(toFormValue(new Date('2026-12-01T00:00:00Z'))).toBe('2026-12-01')
  })

  it('form value of a Date with a time is its UTC date and time', () => {
    expect(toFormValue(new Date('2026-12-01T03:30:00Z'))).toBe('2026-12-01T03:30')
    expect(toFormValue(new Date('2026-12-01T03:30:15Z'))).toBe('2026-12-01T03:30:15')
  })

  it('a value with a time renders a datetime-local input labelled UTC', () => {
    const html = renderFieldInput(starts, '2026-12-01T03:30')
    expect(html).toContain('type="datetime-local"')
    expect(html).toContain('value="2026-12-01T03:30"')
    expect(html).toContain('(UTC)')
    expect(html).not.toContain('step=')
  })

  it('a value with seconds lets the input keep them', () => {
    expect(renderFieldInput(starts, '2026-12-01T03:30:15')).toContain('step="1"')
  })

  it('a zoned value (a default, a localized map entry) is shown in UTC', () => {
    expect(renderFieldInput(starts, '2026-12-01T09:30:00+06:00')).toContain('value="2026-12-01T03:30"')
    expect(renderFieldInput(starts, '2026-12-01T00:00:00.000Z')).toMatch(/type="date"[^>]*value="2026-12-01"/)
  })

  it('a day still renders a date input', () => {
    expect(renderFieldInput(starts, '2026-12-01')).toMatch(/type="date"[^>]*value="2026-12-01"/)
    expect(renderFieldInput(starts, '')).toContain('type="date"')
  })

  it('the post reads a zone-less date and time as UTC, like publish at', () => {
    const data = decodeAdminForm([starts], new URLSearchParams({ starts: '2026-12-01T03:30' }))
    expect(data.starts).toBe('2026-12-01T03:30Z')
  })

  it('the post leaves a day, a zoned time and a blank as sent', () => {
    for (const sent of ['2026-12-01', '2026-12-01T03:30:00+02:00', '', 'soon']) {
      expect(decodeAdminForm([starts], new URLSearchParams({ starts: sent })).starts).toBe(sent)
    }
  })
})
