import type { ErrorResponseV2 } from '@cotta/shared/v2'
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

/**
 * An expected failure of an API operation: its HTTP status and a stable `code` (clients branch on it). Operations
 * shared by v1 and v2 throw it; each version's route renders it in its own error shape.
 */
export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message?: string,
    /** v1 only: fields its error bodies carried next to `error`. */
    readonly extra?: Record<string, unknown>,
  ) {
    super(message ?? code)
  }
}

/** The v2 error body: `{ error: { code, message } }`. */
export function v2Error(c: Context, status: ContentfulStatusCode, code: string, message?: string): Response {
  const body: ErrorResponseV2 = { error: { code, message: message ?? code.replaceAll('_', ' ') } }
  return c.json(body, status)
}

/** Runs a v2 handler: an ApiError becomes its error body; anything else is logged and answers 500 `internal_error`. */
export async function v2Handle(c: Context, name: string, run: () => Promise<Response> | Response): Promise<Response> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof ApiError) return v2Error(c, error.status, error.code, error.message === error.code ? undefined : error.message)
    console.error(`v2:${name} failed`, error)
    return v2Error(c, 500, 'internal_error', `${name} failed`)
  }
}

/** Runs a v1 handler over a shared operation: an ApiError becomes v1's `{ error: code, ...extra }`. */
export async function v1Handle(c: Context, run: () => Promise<Response> | Response, onUnexpected: (error: unknown) => Response): Promise<Response> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof ApiError) return c.json({ error: error.code, ...(error.extra ?? {}) }, error.status)
    return onUnexpected(error)
  }
}

/** A JSON body parsed against a schema, or a 400 with `code`. */
export async function parseBody<T>(c: Context, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, code: string): Promise<T> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) throw new ApiError(400, code)
  return parsed.data
}
