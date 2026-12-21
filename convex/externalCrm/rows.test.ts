import {
  RETRY_DELAYS_MS,
  buildApplicationRows,
  hashEmail,
  personIds,
  readCrmAnswer,
  retryDelayMs,
} from './rows'
import type { ApplicationSnapshot } from './rows'

declare const describe: (name: string, fn: () => void) => void
declare const test: (name: string, fn: () => void | Promise<void>) => void
declare const expect: <T>(actual: T) => {
  toBe(expected: unknown): void
  toEqual(expected: unknown): void
}

const HASH = 'a'.repeat(64)

function snapshot(
  over: Partial<ApplicationSnapshot> = {},
): ApplicationSnapshot {
  return {
    applicationId: 'app1',
    contactId: 'contact1',
    userId: 'user_1',
    name: 'Ana Example',
    email: 'ana@example.org',
    opportunityTitle: 'Curso de prueba',
    course: 'TAIS Course',
    isEOI: false,
    status: 'submitted',
    submittedAt: 1_700_000_000_000,
    ...over,
  }
}

describe('personIds', () => {
  test('lists the contact row, the account and the address hash, in that order', () => {
    expect(personIds({ contactId: 'c1', userId: 'u1' }, HASH)).toEqual([
      'c1',
      'account:u1',
      `email:${HASH}`,
    ])
  })

  test('leaves out what the person does not have', () => {
    expect(personIds({ contactId: null, userId: 'u1' }, null)).toEqual([
      'account:u1',
    ])
    expect(personIds({ contactId: null, userId: null }, HASH)).toEqual([
      `email:${HASH}`,
    ])
    expect(personIds({ contactId: null, userId: null }, null)).toEqual([])
  })
})

describe('hashEmail', () => {
  test('is the SHA-256 of the lowercased, trimmed address in hex', async () => {
    // printf 'ana@example.org' | sha256sum
    expect(await hashEmail('  Ana@Example.org ')).toBe(
      '86b9260a115ceac89a9738af23696ce3a5d70449de8d95ef28bd754bb80196b9',
    )
  })
})

describe('buildApplicationRows', () => {
  test('sends the person under their contact row, with their other IDs', () => {
    expect(buildApplicationRows(snapshot(), HASH)).toEqual({
      contacts: [
        {
          id: 'contact1',
          otherIds: ['account:user_1', `email:${HASH}`],
          name: 'Ana Example',
          email: 'ana@example.org',
        },
      ],
      activities: [
        {
          id: 'app1',
          contactId: 'contact1',
          kind: 'application',
          title: 'Curso de prueba',
          occurredAt: 1_700_000_000_000,
          data: { status: 'submitted', course: 'TAIS Course' },
        },
      ],
    })
  })

  test('a guest with no contact row goes under the hash of their address', () => {
    const rows = buildApplicationRows(
      snapshot({ contactId: null, userId: null }),
      HASH,
    )
    expect(rows?.contacts).toEqual([
      { id: `email:${HASH}`, name: 'Ana Example', email: 'ana@example.org' },
    ])
    expect(rows?.activities[0].contactId).toBe(`email:${HASH}`)
  })

  test('the address is never part of an ID', () => {
    const rows = buildApplicationRows(snapshot(), HASH)
    const ids = [
      rows?.contacts[0].id,
      ...(rows?.contacts[0].otherIds ?? []),
      rows?.activities[0].contactId,
    ]
    expect(ids.some((id) => id?.includes('ana@example.org'))).toBe(false)
  })

  test('the status and an expression of interest go in data, not the title', () => {
    const rows = buildApplicationRows(
      snapshot({ status: 'rejected', isEOI: true, course: null }),
      HASH,
    )
    expect(rows?.activities[0].title).toBe('Curso de prueba')
    expect(rows?.activities[0].data).toEqual({
      status: 'rejected',
      expressionOfInterest: true,
    })
  })

  test('a person without a name is named by their address', () => {
    const rows = buildApplicationRows(snapshot({ name: '  ' }), HASH)
    expect(rows?.contacts[0].name).toBe('ana@example.org')
  })

  test('a person with an account and no address has no email column', () => {
    const rows = buildApplicationRows(
      snapshot({ contactId: null, email: '' }),
      null,
    )
    expect(rows?.contacts).toEqual([
      { id: 'account:user_1', name: 'Ana Example' },
    ])
  })

  test('nothing is sent for someone with no ID, or with no name and no address', () => {
    expect(
      buildApplicationRows(
        snapshot({ contactId: null, userId: null, email: '' }),
        null,
      ),
    ).toBe(null)
    expect(buildApplicationRows(snapshot({ name: '', email: '' }), null)).toBe(
      null,
    )
  })
})

describe('readCrmAnswer', () => {
  test('counts accepted and refused rows of an answered call', () => {
    expect(
      readCrmAnswer(200, {
        contacts: [{ row: 0, outcome: 'refused' }],
        activities: [{ row: 0, outcome: 'accepted' }],
      }),
    ).toEqual({ kind: 'done', accepted: 1, refused: 1 })
  })

  test('an answered call with an unreadable body counts no rows', () => {
    expect(readCrmAnswer(200, null)).toEqual({
      kind: 'done',
      accepted: 0,
      refused: 0,
    })
  })

  test('a refused key or a malformed body is not tried again', () => {
    expect(readCrmAnswer(401, { error: 'x' })).toEqual({
      kind: 'stop',
      status: 401,
    })
    expect(readCrmAnswer(400, { error: 'x' })).toEqual({
      kind: 'stop',
      status: 400,
    })
  })

  test('a server error, a timeout and a rate limit are tried again', () => {
    for (const status of [500, 502, 503, 408, 429]) {
      expect(readCrmAnswer(status, null)).toEqual({ kind: 'retry', status })
    }
  })
})

describe('retryDelayMs', () => {
  test('gives each wait in turn and then none', () => {
    expect(RETRY_DELAYS_MS.map((_, i) => retryDelayMs(i))).toEqual([
      ...RETRY_DELAYS_MS,
    ])
    expect(retryDelayMs(RETRY_DELAYS_MS.length)).toBe(null)
  })
})
