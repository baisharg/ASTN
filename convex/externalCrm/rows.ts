/**
 * The rows ASTN sends to the org's CRM for one application: the person as a
 * contact row and the application as an activity row. Pure: no database and
 * no network. The receiving side is the CRM's ingest endpoint (`POST
 * /ingest`), which matches a contact by its IDs, then by email.
 */

/** What ASTN knows about one application, as far as the CRM is told. */
export type ApplicationSnapshot = {
  applicationId: string
  /** The org's `crmContacts` row for the person, when there is one. */
  contactId: string | null
  /** The person's account, when they applied signed in or claimed it later. */
  userId: string | null
  /** '' when no name is known. */
  name: string
  /** Lowercased; '' when no address is known. */
  email: string
  opportunityTitle: string
  /** The opportunity's course tag, when it has one. */
  course: string | null
  isEOI: boolean
  status: string
  submittedAt: number
}

export type CrmContactRow = {
  id: string
  otherIds?: Array<string>
  name: string
  email?: string
}

export type CrmActivityRow = {
  id: string
  contactId: string
  kind: 'application'
  title: string
  occurredAt: number
  data: Record<string, string | boolean>
}

/** The body of one call to the CRM's ingest endpoint. */
export type CrmRows = {
  contacts: Array<CrmContactRow>
  activities: Array<CrmActivityRow>
}

/**
 * Every ID the person has in ASTN, most stable first: their contact row (the
 * ID the CRM's import of ASTN's contacts used), their account, and a hash of
 * their address for someone who has neither. The CRM keeps a deleted
 * person's IDs, so the address itself is never part of one.
 */
export function personIds(
  snapshot: Pick<ApplicationSnapshot, 'contactId' | 'userId'>,
  emailHash: string | null,
): Array<string> {
  const ids: Array<string> = []
  if (snapshot.contactId) ids.push(snapshot.contactId)
  if (snapshot.userId) ids.push(`account:${snapshot.userId}`)
  if (emailHash) ids.push(`email:${emailHash}`)
  return ids
}

/** The SHA-256 of an address in hex: what `personIds` takes as `emailHash`. */
export async function hashEmail(email: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(email.trim().toLowerCase()),
  )
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * The contact and activity rows for one application, or null when the person
 * cannot be named to the CRM: no ID at all, or neither a name nor an address.
 * `emailHash` is `hashEmail(snapshot.email)`, or null without an address.
 *
 * The form answers and the review notes are not part of a snapshot, so they
 * cannot be sent. The title is shown to the person in the CRM, so it is the
 * opportunity's title only; the decision goes in `data`, which staff see.
 */
export function buildApplicationRows(
  snapshot: ApplicationSnapshot,
  emailHash: string | null,
): CrmRows | null {
  const [id, ...otherIds] = personIds(snapshot, emailHash)
  if (id === undefined) return null
  const name = snapshot.name.trim() || snapshot.email
  if (!name) return null

  const contact: CrmContactRow = { id, name }
  if (otherIds.length > 0) contact.otherIds = otherIds
  if (snapshot.email) contact.email = snapshot.email

  const data: Record<string, string | boolean> = { status: snapshot.status }
  if (snapshot.course) data.course = snapshot.course
  if (snapshot.isEOI) data.expressionOfInterest = true

  return {
    contacts: [contact],
    activities: [
      {
        id: snapshot.applicationId,
        contactId: id,
        kind: 'application',
        title: snapshot.opportunityTitle,
        occurredAt: snapshot.submittedAt,
        data,
      },
    ],
  }
}

/**
 * What the CRM's answer means for the sender.
 * - `done`: the call was answered; `refused` rows are the CRM's decision
 *   (a person staff deleted, for one) and sending them again changes nothing.
 * - `stop`: the CRM will not take this call however often it is sent (the
 *   key is unknown or revoked, or the body is malformed).
 * - `retry`: the CRM did not answer properly; the same call may work later.
 */
export type SendResult =
  | { kind: 'done'; accepted: number; refused: number }
  | { kind: 'stop'; status: number }
  | { kind: 'retry'; status: number }

/** Reads the status and JSON body of the CRM's answer. */
export function readCrmAnswer(status: number, body: unknown): SendResult {
  if (status >= 500 || status === 408 || status === 429) {
    return { kind: 'retry', status }
  }
  if (status !== 200) return { kind: 'stop', status }
  const outcomes = [
    ...rowOutcomes(body, 'contacts'),
    ...rowOutcomes(body, 'activities'),
  ]
  return {
    kind: 'done',
    accepted: outcomes.filter((o) => o === 'accepted').length,
    refused: outcomes.filter((o) => o !== 'accepted').length,
  }
}

function rowOutcomes(
  body: unknown,
  key: 'contacts' | 'activities',
): Array<unknown> {
  if (typeof body !== 'object' || body === null) return []
  const rows = (body as Record<string, unknown>)[key]
  if (!Array.isArray(rows)) return []
  return rows.map((row) =>
    typeof row === 'object' && row !== null
      ? (row as Record<string, unknown>).outcome
      : undefined,
  )
}

/** How long to wait before each further try of a call the CRM did not answer. */
export const RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
] as const

/** The wait before try number `attempt + 1`, or null when no try is left. */
export function retryDelayMs(attempt: number): number | null {
  return RETRY_DELAYS_MS[attempt] ?? null
}
