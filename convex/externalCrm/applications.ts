/**
 * Sends an application to the org's CRM (see config.ts for what turns it on
 * and rows.ts for what is sent).
 *
 * A mutation that creates an application, or changes its status or who its
 * applicant is, calls `sendApplicationToCrm`. That only schedules `send`,
 * which reads the application as it is then and posts it, so a call that is
 * tried again later carries the current status. The CRM treats a repeated
 * row as no change.
 */
import { v } from 'convex/values'
import { internal } from '../_generated/api'
import { internalAction, internalQuery } from '../_generated/server'
import { findContactByEmail } from '../contacts/people'
import { resolveApplicantContact } from '../lib/applicantContact'
import { courseOf } from '../lib/courses'
import { log } from '../lib/logging'
import { normalizeEmail } from '../social/lib'
import { externalCrmConfig } from './config'
import {
  buildApplicationRows,
  hashEmail,
  readCrmAnswer,
  retryDelayMs,
} from './rows'
import type { Id } from '../_generated/dataModel'
import type { MutationCtx } from '../_generated/server'
import type { FormField } from '../lib/formFields'
import type { ApplicationSnapshot, SendResult } from './rows'

/**
 * Schedules sending this application to the CRM. Does nothing, and writes
 * nothing, unless the CRM is configured.
 */
export async function sendApplicationToCrm(
  ctx: MutationCtx,
  applicationId: Id<'opportunityApplications'>,
): Promise<void> {
  if (externalCrmConfig() === null) return
  await ctx.scheduler.runAfter(0, internal.externalCrm.applications.send, {
    applicationId,
    attempt: 0,
  })
}

const snapshotValidator = v.object({
  applicationId: v.string(),
  contactId: v.union(v.string(), v.null()),
  userId: v.union(v.string(), v.null()),
  name: v.string(),
  email: v.string(),
  opportunityTitle: v.string(),
  course: v.union(v.string(), v.null()),
  isEOI: v.boolean(),
  status: v.string(),
  submittedAt: v.number(),
})

/**
 * The application as the CRM is told about it, or null when it is not sent:
 * it no longer exists, it belongs to another org than `orgSlug`, or it is a
 * row that only holds someone's availability for a poll.
 */
export const snapshot = internalQuery({
  args: {
    applicationId: v.id('opportunityApplications'),
    orgSlug: v.string(),
  },
  returns: v.union(v.null(), snapshotValidator),
  handler: async (
    ctx,
    { applicationId, orgSlug },
  ): Promise<ApplicationSnapshot | null> => {
    const application = await ctx.db.get(
      'opportunityApplications',
      applicationId,
    )
    if (!application || application.availabilityOnly) return null

    // A slug that names no org, or more than one, sends nothing.
    const orgs = await ctx.db
      .query('organizations')
      .withIndex('by_slug', (q) => q.eq('slug', orgSlug))
      .take(2)
    if (orgs.length !== 1 || orgs[0]._id !== application.orgId) return null

    const opportunity = await ctx.db.get(
      'orgOpportunities',
      application.opportunityId,
    )
    if (!opportunity) return null

    const person = await resolveApplicantContact(
      ctx,
      application,
      opportunity.formFields as Array<FormField> | undefined,
      '',
    )
    const email = normalizeEmail(person.email)

    const userId = application.userId
    const byAccount = userId
      ? await ctx.db
          .query('crmContacts')
          .withIndex('by_orgId_and_userId', (q) =>
            q.eq('orgId', application.orgId).eq('userId', userId),
          )
          .first()
      : null
    const contact =
      byAccount ??
      (email ? await findContactByEmail(ctx, application.orgId, email) : null)

    return {
      applicationId: application._id,
      contactId: contact?._id ?? null,
      userId: userId ?? null,
      name: person.name,
      email,
      opportunityTitle: opportunity.title,
      course: courseOf(opportunity.tags) ?? null,
      isEOI: opportunity.isEOI === true,
      status: application.status,
      submittedAt: application.submittedAt,
    }
  },
})

/**
 * Posts one application to the CRM. `attempt` counts the tries before this
 * one; a call the CRM did not answer is scheduled again a few times, further
 * apart each time. Logs counts and the application's id, never a person.
 */
export const send = internalAction({
  args: {
    applicationId: v.id('opportunityApplications'),
    attempt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { applicationId, attempt }) => {
    const config = externalCrmConfig()
    if (config === null) return null

    const application: ApplicationSnapshot | null = await ctx.runQuery(
      internal.externalCrm.applications.snapshot,
      { applicationId, orgSlug: config.orgSlug },
    )
    if (application === null) return null

    const rows = buildApplicationRows(
      application,
      application.email ? await hashEmail(application.email) : null,
    )
    if (rows === null) {
      log('warn', 'externalCrm: application has no one to name, not sent', {
        applicationId,
      })
      return null
    }

    const result = await post(config.url, config.key, rows)
    if (result.kind === 'done') {
      log('info', 'externalCrm: application sent', {
        applicationId,
        accepted: result.accepted,
        refused: result.refused,
      })
      return null
    }
    if (result.kind === 'stop') {
      log('error', 'externalCrm: the CRM refused the call, not tried again', {
        applicationId,
        status: result.status,
      })
      return null
    }

    const delay = retryDelayMs(attempt)
    if (delay === null) {
      log('error', 'externalCrm: the CRM did not answer, gave up', {
        applicationId,
        status: result.status,
        attempts: attempt + 1,
      })
      return null
    }
    await ctx.scheduler.runAfter(
      delay,
      internal.externalCrm.applications.send,
      { applicationId, attempt: attempt + 1 },
    )
    return null
  },
})

/** One call to the ingest endpoint. A network failure counts as no answer. */
async function post(
  url: string,
  key: string,
  rows: unknown,
): Promise<SendResult> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(rows),
    })
    const body: unknown = await response.json().catch(() => null)
    return readCrmAnswer(response.status, body)
  } catch {
    return { kind: 'retry', status: 0 }
  }
}
