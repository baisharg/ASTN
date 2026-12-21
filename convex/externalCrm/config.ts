/**
 * Where ASTN sends applications, read from the deployment's environment:
 *
 * - `EXTERNAL_CRM_INGEST_URL`: the CRM's ingest address (`https://…/ingest`).
 * - `EXTERNAL_CRM_INGEST_KEY`: an ingest key an admin made in the CRM. The
 *   key decides which CRM org the rows go to.
 * - `EXTERNAL_CRM_ORG_SLUG`: the slug of the one ASTN org whose applications
 *   are sent with that key.
 *
 * With any of the three missing, nothing is sent. The key lives only in the
 * environment: it is on no document and in no function's result.
 */
export type ExternalCrmConfig = {
  url: string
  key: string
  orgSlug: string
}

export function externalCrmConfig(): ExternalCrmConfig | null {
  const url = process.env.EXTERNAL_CRM_INGEST_URL?.trim()
  const key = process.env.EXTERNAL_CRM_INGEST_KEY?.trim()
  const orgSlug = process.env.EXTERNAL_CRM_ORG_SLUG?.trim().toLowerCase()
  if (!url || !key || !orgSlug) return null
  return { url, key, orgSlug }
}
