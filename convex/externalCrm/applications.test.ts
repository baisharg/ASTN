// What reaches the org's CRM, from which mutations, and what the sender does
// with each answer. Runs against the in-memory backend with `fetch` replaced,
// so nothing leaves the test.
import { api, internal } from '../_generated/api'
import {
  APPLICANT,
  SUBJECT,
  asActor,
  newBackend,
  registerRateLimiter,
  seed,
} from '../permissions/harness.helpers'
import { RETRY_DELAYS_MS, hashEmail } from './rows'
import type { Id } from '../_generated/dataModel'
import type { Backend, Fixture } from '../permissions/harness.helpers'

declare const describe: (name: string, fn: () => void) => void
declare const test: (name: string, fn: () => Promise<void>) => void
declare const expect: <T>(actual: T) => {
  toBe(expected: unknown): void
  toEqual(expected: unknown): void
}

const CRM_URL = 'https://crm.test/ingest'
const CRM_KEY = 'crm_ingest_test-key'
const ENV = [
  'EXTERNAL_CRM_INGEST_URL',
  'EXTERNAL_CRM_INGEST_KEY',
  'EXTERNAL_CRM_ORG_SLUG',
] as const

type Call = { url: string; authorization: string | null; body: any }
type Answer = { status: number; body?: unknown } | 'network error'

/**
 * Runs `run` on a seeded backend. `crm` sets the three variables (to the
 * fixture's org unless `orgSlug` says otherwise) and answers every call with
 * `answer`; without it the CRM is not configured. Returns the calls made.
 */
async function withBackend(
  options: { crm: false } | { crm: true; orgSlug?: string; answer?: Answer },
  run: (t: Backend, fx: Fixture, calls: Array<Call>) => Promise<void>,
): Promise<void> {
  const t = newBackend()
  await registerRateLimiter(t)
  const fx = await seed(t)
  const calls: Array<Call> = []
  const realFetch = globalThis.fetch
  const answer: Answer =
    options.crm && options.answer
      ? options.answer
      : { status: 200, body: { contacts: [], activities: [] } }
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    calls.push({
      url: String(url),
      authorization: new Headers(init?.headers).get('Authorization'),
      body: JSON.parse(init?.body as string),
    })
    if (answer === 'network error') throw new Error('network down')
    return new Response(JSON.stringify(answer.body ?? null), {
      status: answer.status,
    })
  }) as typeof fetch
  if (options.crm) {
    process.env.EXTERNAL_CRM_INGEST_URL = CRM_URL
    process.env.EXTERNAL_CRM_INGEST_KEY = CRM_KEY
    process.env.EXTERNAL_CRM_ORG_SLUG = options.orgSlug ?? fx.orgSlug
  }
  try {
    await run(t, fx, calls)
  } finally {
    // What the mutations scheduled for now runs here, inside its own test.
    // A retry scheduled for later finds no configuration and does nothing.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await t.finishInProgressScheduledFunctions()
    for (const name of ENV) delete process.env[name]
    globalThis.fetch = realFetch
  }
}

/** The sends scheduled so far, as their arguments. */
async function scheduledSends(
  t: Backend,
): Promise<Array<{ applicationId: string; attempt: number }>> {
  const jobs = await t.run(
    async (ctx) => await ctx.db.system.query('_scheduled_functions').collect(),
  )
  return jobs
    .filter((job) => job.name.includes('externalCrm/applications'))
    .map((job) => job.args[0] as { applicationId: string; attempt: number })
}

const guestApplication = (fx: Fixture) => ({
  opportunityId: fx.opp.taisActive,
  guestEmail: 'Guest@Example.org',
  responses: {
    firstName: 'Gui',
    lastName: 'Est',
    email: 'guest@example.org',
    motivation: 'private answer',
  },
  availability: { '0|540': 'available' as const },
})

/** A row the poll's generic link made: an availability and no application yet. */
async function availabilityOnlyRow(
  t: Backend,
  fx: Fixture,
  who: { guestEmail: string } | { userId: string },
): Promise<Id<'opportunityApplications'>> {
  return await t.run(
    async (ctx) =>
      await ctx.db.insert('opportunityApplications', {
        opportunityId: fx.opp.taisActive,
        orgId: fx.orgId,
        ...who,
        status: 'submitted',
        responses: { firstName: 'Gui', lastName: 'Est' },
        submittedAt: 1,
        availabilityOnly: true,
      }),
  )
}

describe('with the CRM not configured', () => {
  test('applying and deciding schedule nothing', async () => {
    await withBackend({ crm: false }, async (t, fx) => {
      await t.mutation(
        api.opportunityApplications.submitGuest,
        guestApplication(fx),
      )
      await asActor(t, 'admin').mutation(
        api.opportunityApplications.updateStatus,
        { applicationId: fx.app.taisActive, status: 'accepted' },
      )
      expect(await scheduledSends(t)).toEqual([])
    })
  })

  test('a send that was already scheduled calls nobody', async () => {
    await withBackend({ crm: false }, async (t, fx, calls) => {
      await t.action(internal.externalCrm.applications.send, {
        applicationId: fx.app.taisActive,
        attempt: 0,
      })
      expect(calls).toEqual([])
    })
  })
})

describe('each mutation that creates or decides an application schedules one send', () => {
  const cases: Array<
    [
      string,
      (t: Backend, fx: Fixture) => Promise<Id<'opportunityApplications'>>,
    ]
  > = [
    [
      'a guest applies',
      async (t, fx) =>
        await t.mutation(
          api.opportunityApplications.submitGuest,
          guestApplication(fx),
        ),
    ],
    [
      'a signed-in person applies',
      async (t, fx) =>
        await asActor(t, 'outsider').mutation(
          api.opportunityApplications.submit,
          {
            opportunityId: fx.opp.govActive,
            responses: { firstName: 'Out', lastName: 'Sider' },
            availability: { '0|540': 'available' },
          },
        ),
    ],
    [
      'a guest completes a row that only held their availability',
      async (t, fx) => {
        const applicationId = await availabilityOnlyRow(t, fx, {
          guestEmail: 'guest@example.org',
        })
        await t.mutation(
          api.opportunityApplications.submitGuest,
          guestApplication(fx),
        )
        return applicationId
      },
    ],
    [
      'a signed-in person completes a row that only held their availability',
      async (t, fx) => {
        const applicationId = await availabilityOnlyRow(t, fx, {
          userId: SUBJECT.outsider,
        })
        await asActor(t, 'outsider').mutation(
          api.opportunityApplications.submit,
          {
            opportunityId: fx.opp.taisActive,
            responses: { firstName: 'Out', lastName: 'Sider' },
            availability: { '0|540': 'available' },
          },
        )
        return applicationId
      },
    ],
    [
      'an admin changes the status',
      async (t, fx) => {
        await asActor(t, 'admin').mutation(
          api.opportunityApplications.updateStatus,
          { applicationId: fx.app.taisActive, status: 'accepted' },
        )
        return fx.app.taisActive
      },
    ],
    [
      'an admin changes the status through the MCP',
      async (t, fx) => {
        await t.mutation(internal.mcp.platform.update, {
          userId: SUBJECT.admin,
          orgSlug: fx.orgSlug,
          resource: 'applications',
          id: fx.app.taisActive,
          fields: { status: 'rejected' },
        })
        return fx.app.taisActive
      },
    ],
    [
      'an admin gives the applicant an address in the Outbox',
      async (t, fx) => {
        await asActor(t, 'admin').mutation(
          api.emails.outbox.setRecipientEmail,
          {
            draftId: fx.draft.taisActive,
            email: 'ana@example.org',
          },
        )
        return fx.app.taisActive
      },
    ],
  ]
  for (const [label, act] of cases) {
    test(label, async () => {
      await withBackend({ crm: true }, async (t, fx) => {
        const applicationId = await act(t, fx)
        expect(await scheduledSends(t)).toEqual([{ applicationId, attempt: 0 }])
      })
    })
  }

  test('a guest who signs up: each application they claim', async () => {
    await withBackend({ crm: true }, async (t, fx) => {
      const applicationId = await t.run(
        async (ctx) =>
          await ctx.db.insert('opportunityApplications', {
            opportunityId: fx.opp.govActive,
            orgId: fx.orgId,
            guestEmail: 'guest@example.org',
            status: 'submitted',
            responses: { firstName: 'Gui', lastName: 'Est' },
            submittedAt: 1,
          }),
      )
      const claimed = await t
        .withIdentity({ subject: 'user_guest', email: 'Guest@Example.org' })
        .mutation(api.opportunityApplications.claimGuestApplications, {})
      expect(claimed).toBe(1)
      expect(await scheduledSends(t)).toEqual([{ applicationId, attempt: 0 }])
    })
  })

  test('the automatic acceptance of a promised next edition', async () => {
    await withBackend({ crm: true }, async (t, fx) => {
      // The fixture's applicant was promised the next TAIS edition.
      await t.run(async (ctx) => {
        await ctx.db.patch('opportunityApplications', fx.app.taisDraft, {
          status: 'next_edition',
        })
        await ctx.db.delete('opportunityApplications', fx.app.taisActive)
      })
      const applicationId = await t
        .withIdentity({ subject: APPLICANT })
        .mutation(api.opportunityApplications.submit, {
          opportunityId: fx.opp.taisActive,
          responses: { firstName: 'Ana', lastName: 'Again' },
          availability: { '0|540': 'available' },
        })
      const application = await t.run(
        async (ctx) =>
          await ctx.db.get('opportunityApplications', applicationId),
      )
      expect(application?.status).toBe('accepted')
      // One for the acceptance and one for the new application; both read
      // the application when they run, so both carry the accepted status.
      expect(await scheduledSends(t)).toEqual([
        { applicationId, attempt: 0 },
        { applicationId, attempt: 0 },
      ])
    })
  })
})

describe('what is sent', () => {
  const snapshotOf = async (
    t: Backend,
    fx: Fixture,
    applicationId: Id<'opportunityApplications'>,
    orgSlug = fx.orgSlug,
  ) =>
    await t.query(internal.externalCrm.applications.snapshot, {
      applicationId,
      orgSlug,
    })

  test('the person, the opportunity and the status, and no answer or note', async () => {
    await withBackend({ crm: true }, async (t, fx) => {
      await t.run(async (ctx) => {
        await ctx.db.patch('opportunityApplications', fx.app.taisActive, {
          reviewNotes: 'private note',
        })
      })
      const application = await t.run(
        async (ctx) =>
          await ctx.db.get('opportunityApplications', fx.app.taisActive),
      )
      expect(await snapshotOf(t, fx, fx.app.taisActive)).toEqual({
        applicationId: fx.app.taisActive,
        contactId: null,
        userId: APPLICANT,
        name: APPLICANT,
        email: `${APPLICANT}@example.com`,
        opportunityTitle: 'TAIS active',
        course: 'TAIS Course',
        isEOI: false,
        status: 'submitted',
        submittedAt: application?.submittedAt,
      })
    })
  })

  test("the person's contact row is found by their account, then by an address", async () => {
    await withBackend({ crm: true }, async (t, fx) => {
      await t.run(async (ctx) => {
        await ctx.db.patch('crmContacts', fx.crm.contact2, {
          otherEmails: [`${APPLICANT}@example.com`],
        })
      })
      expect((await snapshotOf(t, fx, fx.app.taisActive))?.contactId).toBe(
        fx.crm.contact2,
      )
      await t.run(async (ctx) => {
        await ctx.db.patch('crmContacts', fx.crm.contact, { userId: APPLICANT })
      })
      expect((await snapshotOf(t, fx, fx.app.taisActive))?.contactId).toBe(
        fx.crm.contact,
      )
    })
  })

  test('nothing for another org, an unknown slug or an availability-only row', async () => {
    await withBackend({ crm: true }, async (t, fx) => {
      expect(await snapshotOf(t, fx, fx.app.taisActive, 'other-org')).toBe(null)
      expect(await snapshotOf(t, fx, fx.app.taisActive, 'no-such-org')).toBe(
        null,
      )
      await t.run(async (ctx) => {
        await ctx.db.patch('opportunityApplications', fx.app.taisActive, {
          availabilityOnly: true,
        })
      })
      expect(await snapshotOf(t, fx, fx.app.taisActive)).toBe(null)
    })
  })

  test('one call with the key, a contact row and an activity row', async () => {
    await withBackend({ crm: true }, async (t, fx, calls) => {
      const applicationId = await t.mutation(
        api.opportunityApplications.submitGuest,
        guestApplication(fx),
      )
      calls.length = 0
      await t.action(internal.externalCrm.applications.send, {
        applicationId,
        attempt: 0,
      })
      const id = `email:${await hashEmail('guest@example.org')}`
      const application = await t.run(
        async (ctx) =>
          await ctx.db.get('opportunityApplications', applicationId),
      )
      expect(calls).toEqual([
        {
          url: CRM_URL,
          authorization: `Bearer ${CRM_KEY}`,
          body: {
            contacts: [{ id, name: 'Gui Est', email: 'guest@example.org' }],
            activities: [
              {
                id: applicationId,
                contactId: id,
                kind: 'application',
                title: 'TAIS active',
                occurredAt: application?.submittedAt,
                data: { status: 'submitted', course: 'TAIS Course' },
              },
            ],
          },
        },
      ])
    })
  })

  test('an application of another org than the configured one calls nobody', async () => {
    await withBackend(
      { crm: true, orgSlug: 'other-org' },
      async (t, fx, calls) => {
        await t.action(internal.externalCrm.applications.send, {
          applicationId: fx.app.taisActive,
          attempt: 0,
        })
        expect(calls).toEqual([])
      },
    )
  })
})

describe('what the sender does with the answer', () => {
  const sendOnce = async (t: Backend, fx: Fixture, attempt = 0) =>
    await t.action(internal.externalCrm.applications.send, {
      applicationId: fx.app.taisActive,
      attempt,
    })

  const noRetry: Array<[string, Answer]> = [
    [
      'accepted rows',
      {
        status: 200,
        body: {
          contacts: [{ row: 0, outcome: 'accepted' }],
          activities: [{ row: 0, outcome: 'accepted' }],
        },
      },
    ],
    [
      'refused rows',
      {
        status: 200,
        body: {
          contacts: [{ row: 0, outcome: 'refused' }],
          activities: [{ row: 0, outcome: 'refused' }],
        },
      },
    ],
    ['a refused key', { status: 401, body: { error: 'No such ingest key.' } }],
    ['a refused body', { status: 400, body: { error: 'x' } }],
  ]
  for (const [label, answer] of noRetry) {
    test(`${label}: not sent again`, async () => {
      await withBackend({ crm: true, answer }, async (t, fx, calls) => {
        await sendOnce(t, fx)
        expect(calls.length).toBe(1)
        expect(await scheduledSends(t)).toEqual([])
      })
    })
  }

  const retried: Array<[string, Answer]> = [
    ['a server error', { status: 503 }],
    ['no answer at all', 'network error'],
  ]
  for (const [label, answer] of retried) {
    test(`${label}: sent again later, as the next try`, async () => {
      await withBackend({ crm: true, answer }, async (t, fx, calls) => {
        await sendOnce(t, fx)
        expect(calls.length).toBe(1)
        expect(await scheduledSends(t)).toEqual([
          { applicationId: fx.app.taisActive, attempt: 1 },
        ])
      })
    })
  }

  test('after the last try it gives up', async () => {
    await withBackend(
      { crm: true, answer: { status: 503 } },
      async (t, fx, calls) => {
        await sendOnce(t, fx, RETRY_DELAYS_MS.length)
        expect(calls.length).toBe(1)
        expect(await scheduledSends(t)).toEqual([])
      },
    )
  })
})
