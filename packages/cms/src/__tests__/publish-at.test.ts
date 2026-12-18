import { describe, it, expect } from 'vitest'
import { resolvePublishAt, publishAtFromAdminInput, toPublishAtInputValue, PublishAtErrorCode } from '../api/publish-at.js'

// publish_at could only be set through the Local API. REST and the admin now
// accept it, and these rules decide what a request may do with it.

const NOW = new Date('2027-01-15T12:00:00.000Z')

function codeOf (result: ReturnType<typeof resolvePublishAt>): string | undefined {
  return result.isErr() ? result.error.code : undefined
}

describe('resolvePublishAt', () => {
  it('stores a future ISO time on a draft save, normalised to UTC', () => {
    const result = resolvePublishAt({ drafts: true, intent: 'draft', value: '2027-01-16T09:30:00+02:00', now: NOW })
    expect(result.isOk() && result.value).toBe('2027-01-16T07:30:00.000Z')
  })

  it('leaves the column alone when the request has no publish_at', () => {
    const result = resolvePublishAt({ drafts: true, intent: 'draft', value: undefined, now: NOW })
    expect(result.isOk() && result.value).toBeUndefined()
  })

  it('clears a schedule with null', () => {
    const draft = resolvePublishAt({ drafts: true, intent: 'draft', value: null, now: NOW })
    const keep = resolvePublishAt({ drafts: true, intent: 'keep', value: null, now: NOW })
    expect(draft.isOk() && draft.value).toBeNull()
    expect(keep.isOk() && keep.value).toBeNull()
  })

  it('clears any schedule when the document is published by hand', () => {
    const result = resolvePublishAt({ drafts: true, intent: 'publish', value: undefined, now: NOW })
    expect(result.isOk() && result.value).toBeNull()
  })

  it('rejects publish_at on a collection without drafts', () => {
    const result = resolvePublishAt({ drafts: false, intent: 'keep', value: '2027-01-16T09:30:00Z', now: NOW })
    expect(codeOf(result)).toBe(PublishAtErrorCode.NOT_VERSIONED)
  })

  it('ignores a missing publish_at on a collection without drafts', () => {
    const result = resolvePublishAt({ drafts: false, intent: 'publish', value: undefined, now: NOW })
    expect(result.isOk() && result.value).toBeUndefined()
  })

  it.each([
    ['a date without a time', '2027-01-16'],
    ['a time without a zone', '2027-01-16T09:30:00'],
    ['an impossible day', '2027-02-30T09:30:00Z'],
    ['free text', 'next tuesday'],
    ['a number', 1800000000000],
    ['an object', { at: '2027-01-16T09:30:00Z' }]
  ])('rejects %s', (_label, value) => {
    const result = resolvePublishAt({ drafts: true, intent: 'draft', value, now: NOW })
    expect(codeOf(result)).toBe(PublishAtErrorCode.INVALID_DATE)
  })

  // A past time would publish on the next scheduler tick, up to a minute
  // later, which is almost always a time zone mistake rather than intent.
  it.each([
    ['a past time', '2027-01-15T11:59:59Z'],
    ['the current time', '2027-01-15T12:00:00Z']
  ])('rejects %s', (_label, value) => {
    const result = resolvePublishAt({ drafts: true, intent: 'draft', value, now: NOW })
    expect(codeOf(result)).toBe(PublishAtErrorCode.NOT_FUTURE)
  })

  it('rejects a schedule on a request that publishes now', () => {
    const result = resolvePublishAt({ drafts: true, intent: 'publish', value: '2027-01-16T09:30:00Z', now: NOW })
    expect(codeOf(result)).toBe(PublishAtErrorCode.CONFLICTS_WITH_PUBLISH)
  })

  it('rejects a schedule on an update that does not say it saves a draft', () => {
    const result = resolvePublishAt({ drafts: true, intent: 'keep', value: '2027-01-16T09:30:00Z', now: NOW })
    expect(codeOf(result)).toBe(PublishAtErrorCode.NEEDS_DRAFT)
  })

  // The admin form sends the stored time back on every save. Once it has passed,
  // the future-only check refused every Save Draft until the editor cleared it.
  describe('the stored schedule sent back unchanged', () => {
    const STORED = new Date('2027-01-10T09:00:30.000Z')

    it('keeps a passed schedule on a draft save, to the second', () => {
      const result = resolvePublishAt({ drafts: true, intent: 'draft', value: '2027-01-10T09:00:00Z', stored: STORED, now: NOW })
      expect(result.isOk() && result.value).toBe('2027-01-10T09:00:30.000Z')
    })

    it('reads a stored ISO string the same way', () => {
      const result = resolvePublishAt({ drafts: true, intent: 'draft', value: '2027-01-10T09:00:00Z', stored: '2027-01-10T09:00:30.000Z', now: NOW })
      expect(result.isOk() && result.value).toBe('2027-01-10T09:00:30.000Z')
    })

    it('still refuses a different time that has passed', () => {
      const result = resolvePublishAt({ drafts: true, intent: 'draft', value: '2027-01-10T09:01:00Z', stored: STORED, now: NOW })
      expect(codeOf(result)).toBe(PublishAtErrorCode.NOT_FUTURE)
    })

    it('still refuses it alongside a publish, so a misclick never publishes early', () => {
      const result = resolvePublishAt({ drafts: true, intent: 'publish', value: '2027-01-10T09:00:00Z', stored: STORED, now: NOW })
      expect(codeOf(result)).toBe(PublishAtErrorCode.CONFLICTS_WITH_PUBLISH)
    })
  })

  it('names publish_at in every message', () => {
    const results = [
      resolvePublishAt({ drafts: false, intent: 'keep', value: '2027-01-16T09:30:00Z', now: NOW }),
      resolvePublishAt({ drafts: true, intent: 'draft', value: 'x', now: NOW }),
      resolvePublishAt({ drafts: true, intent: 'draft', value: '2020-01-01T00:00:00Z', now: NOW }),
      resolvePublishAt({ drafts: true, intent: 'publish', value: '2027-01-16T09:30:00Z', now: NOW }),
      resolvePublishAt({ drafts: true, intent: 'keep', value: '2027-01-16T09:30:00Z', now: NOW })
    ]
    for (const r of results) {
      expect(r.isErr() && r.error.message).toContain('publish_at')
    }
  })
})

describe('publishAtFromAdminInput', () => {
  it('reads a datetime-local value as UTC', () => {
    expect(publishAtFromAdminInput('2027-01-16T09:30')).toBe('2027-01-16T09:30:00Z')
    expect(publishAtFromAdminInput('2027-01-16T09:30:15')).toBe('2027-01-16T09:30:15Z')
  })

  it('turns an empty input into null and a missing one into undefined', () => {
    expect(publishAtFromAdminInput('')).toBeNull()
    expect(publishAtFromAdminInput(undefined)).toBeUndefined()
  })

  it('passes anything else through for resolvePublishAt to reject', () => {
    expect(publishAtFromAdminInput('soon')).toBe('soon')
  })
})

describe('toPublishAtInputValue', () => {
  it('renders a stored time as a UTC datetime-local value', () => {
    expect(toPublishAtInputValue(new Date('2027-01-16T07:30:00.000Z'))).toBe('2027-01-16T07:30')
    expect(toPublishAtInputValue('2027-01-16T09:30:00+02:00')).toBe('2027-01-16T07:30')
  })

  it('keeps what the editor typed when a form is shown again', () => {
    expect(toPublishAtInputValue('2027-01-16T09:30')).toBe('2027-01-16T09:30')
  })

  it('renders nothing for no schedule', () => {
    expect(toPublishAtInputValue(null)).toBe('')
    expect(toPublishAtInputValue(undefined)).toBe('')
  })
})
