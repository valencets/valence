import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { renderListView } from '../admin/list-view.js'
import { renderDashboard } from '../admin/dashboard.js'
import { renderRevisionList, renderRevisionDiff } from '../admin/revision-view.js'
import { renderEditView } from '../admin/edit-view.js'
import { renderFieldInput } from '../admin/field-renderers.js'
import { decodeAdminForm, toFormValue } from '../admin/form-body.js'
import { formatDateValue } from '../admin/format-date.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { generateZodSchema } from '../validation/zod-generator.js'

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

  it('revision diff prints a date field the way the list does, and leaves other fields as stored', () => {
    const html = renderRevisionDiff('events', 'a1', 2,
      { title: '2026-12-01T03:30:00.000Z', starts: '2026-12-01T03:30:00.000Z' },
      { title: 'Launch', starts: '2026-12-02T00:00:00.000Z' },
      eventsCol().fields)
    const rows = html.split('</tr>').map(r => visibleText(r).trim())
    expect(rows).toContain('starts2026-12-01 03:30 UTC2026-12-02')
    expect(rows).toContain('title2026-12-01T03:30:00.000ZLaunch')
  })

  it('revision diff prints an array, group or JSON value as JSON, not [object Object]', () => {
    const html = renderRevisionDiff('events', 'a1', 2,
      { items: [{ label: 'A' }] as never },
      { items: [{ label: 'B' }] as never })
    const rows = html.split('</tr>').map(r => visibleText(r).trim().replaceAll('&quot;', '"'))
    expect(rows).toContain('items[{"label":"A"}][{"label":"B"}]')
    expect(html).not.toContain('[object Object]')
  })

  it('revision diff without the fields prints values as stored', () => {
    const html = renderRevisionDiff('events', 'a1', 2, { starts: '2026-12-01T03:30:00.000Z' }, { starts: null })
    expect(html.split('</tr>').map(r => visibleText(r).trim())).toContain('starts2026-12-01T03:30:00.000Z')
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

  it('a value with milliseconds keeps them in the form value and lets the input hold them', () => {
    expect(toFormValue(new Date('2026-12-01T03:30:15.123Z'))).toBe('2026-12-01T03:30:15.123')
    expect(toFormValue(new Date('2026-12-01T03:30:00.500Z'))).toBe('2026-12-01T03:30:00.500')
    const html = renderFieldInput(starts, '2026-12-01T03:30:15.123')
    expect(html).toContain('type="datetime-local"')
    expect(html).toContain('value="2026-12-01T03:30:15.123"')
    expect(html).toContain('step="0.001"')
  })

  it('the post reads a zone-less time with milliseconds as UTC', () => {
    const data = decodeAdminForm([starts], new URLSearchParams({ starts: '2026-12-01T03:30:15.123' }))
    expect(data.starts).toBe('2026-12-01T03:30:15.123Z')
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

// The array and blocks editors post their rows as JSON built from each input's value, so a
// date with a time arrives zone-less ("2026-12-01T10:30"). The decoded form keeps it as sent;
// validation, which every admin write runs before storing, must turn it into UTC.
describe('admin date inside array and blocks rows is stored in UTC', () => {
  const items = field.array({
    name: 'items',
    fields: [
      field.text({ name: 'label' }),
      field.date({ name: 'when' }),
      field.group({ name: 'meta', fields: [field.date({ name: 'due' })] })
    ]
  })
  const content = field.blocks({
    name: 'content',
    blocks: [
      { slug: 'ev', fields: [field.text({ name: 'title' }), field.date({ name: 'when' })] },
      { slug: 'list', fields: [field.array({ name: 'stops', fields: [field.date({ name: 'at' })] })] }
    ]
  })

  function stored (f: typeof items | typeof content, rows: unknown): unknown {
    const decoded = decodeAdminForm([f], new URLSearchParams({ [f.name]: JSON.stringify(rows) }))
    const result = generateZodSchema([f]).safeParse(decoded)
    expect(result.success).toBe(true)
    return result.success ? (result.data as Record<string, unknown>)[f.name] : undefined
  }

  it('an array row date and time is stored as UTC, a day and a zoned time as sent', () => {
    expect(stored(items, [
      { label: '2026-12-01T10:30', when: '2026-12-01T10:30' },
      { label: 'B', when: '2026-12-01' },
      { label: 'C', when: '2026-12-01T10:30:00.000Z' }
    ])).toEqual([
      { label: '2026-12-01T10:30', when: '2026-12-01T10:30Z' },
      { label: 'B', when: '2026-12-01' },
      { label: 'C', when: '2026-12-01T10:30:00.000Z' }
    ])
  })

  it('a date in a group inside an array row is stored as UTC', () => {
    expect(stored(items, [{ label: 'A', meta: { due: '2026-12-01T10:30:15' } }]))
      .toEqual([{ label: 'A', meta: { due: '2026-12-01T10:30:15Z' } }])
  })

  it('a block date, and a date in an array inside a block, are stored as UTC', () => {
    expect(stored(content, [
      { blockType: 'ev', title: 'T', when: '2026-12-01T10:30' },
      { blockType: 'list', stops: [{ at: '2026-12-02T08:00' }] }
    ])).toEqual([
      { blockType: 'ev', title: 'T', when: '2026-12-01T10:30Z' },
      { blockType: 'list', stops: [{ at: '2026-12-02T08:00Z' }] }
    ])
  })
})
