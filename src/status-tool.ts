import {tool} from "ai"
import {z} from "zod"
import {FirmaApiError, type FirmaClient} from "./client.js"
import {SigningRequestStatusBatchSchema, parseOrThrow} from "./schemas.js"

/** Most distinct ids `GET /signing-requests/status` reads in one call. */
export const MAX_STATUS_IDS = 100

function refuse(message: string): never {
    throw new FirmaApiError({status: 0, code: "INVALID_INPUT", message})
}

/**
 * The trimmed, distinct ids in first-occurrence order. Ids compare without case, as the API
 * compares them. Refuses (before any request) no ids, an id holding a comma, and more than 100
 * distinct ids.
 */
export function distinctStatusIds(ids: ReadonlyArray<string>): Array<string> {
    const seen = new Set<string>()
    const distinct: Array<string> = []
    for (const raw of ids) {
        const id = raw.trim()
        if (!id) continue
        if (id.includes(",")) refuse(`Signing request id "${id.slice(0, 80)}" holds a comma.`)
        const key = id.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        distinct.push(id)
    }
    if (distinct.length === 0) refuse("At least one signing request id is required.")
    if (distinct.length > MAX_STATUS_IDS) {
        refuse(`The status read takes at most ${MAX_STATUS_IDS} distinct signing request ids; ${distinct.length} were given.`)
    }
    return distinct
}

/** The read-only getSigningRequestStatus tool (GET /signing-requests/status). */
export function createSigningRequestStatusTool(client: FirmaClient) {
    return tool({
        description:
            "Returns the current state of 1 to 100 Firma signing requests in one call: each " +
            "request's status (not_sent, in_progress, finished, cancelled, declined or expired), " +
            "sent, finished, cancelled and declined dates, expiry time (null when it never " +
            "expires), whether the completion certificate is ready, and the status of each " +
            "recipient (pending, signed or declined, with role and signing order) and organization " +
            "seal (pending, applied or paused). Duplicate ids are read once. Ids that are unknown " +
            "or not readable with the API key are listed in notFound. Unlike getSigningRequest, it " +
            "has no daily read limit for requests that settled before today (60 calls per minute).",
        inputSchema: z.object({
            signingRequestIds: z
                .array(z.string().trim().min(1))
                .min(1)
                .describe("The signing request ids (UUIDs), 1 to 100 distinct ids."),
        }),
        execute: async ({signingRequestIds}, {abortSignal}) => {
            const ids = distinctStatusIds(signingRequestIds)
            const body = await client.request({
                method: "GET",
                path: "/signing-requests/status",
                query: {ids: ids.join(",")},
                abortSignal,
            })
            const parsed = parseOrThrow(SigningRequestStatusBatchSchema, body)
            return {
                signingRequests: parsed.results.map((row) => ({
                    id: row.id,
                    status: row.status,
                    sentOn: row.sent_on ?? null,
                    finishedOn: row.finished_on ?? null,
                    cancelledOn: row.cancelled_on ?? null,
                    declinedOn: row.declined_on ?? null,
                    expiresAt: row.expires_at ?? null,
                    certificateReady: row.certificate_ready ?? false,
                    // Recipient ids are left out: for a signer or approver the id opens the signing page.
                    recipients: (row.recipients ?? []).map((recipient) => ({
                        designation: recipient.designation ?? null,
                        order: recipient.order ?? null,
                        status: recipient.status,
                    })),
                    seals: (row.seals ?? []).map((seal) => ({
                        order: seal.order ?? null,
                        status: seal.status,
                    })),
                })),
                notFound: parsed.not_found ?? [],
            }
        },
    })
}

/**
 * The getSigningRequest error for a 429 READ_LIMIT_EXCEEDED (scope settled_request_daily). It is
 * never retried: the request settled before today and will not change until the limit resets.
 */
export function settledReadLimitError(error: FirmaApiError, signingRequestId: string): FirmaApiError {
    const status = typeof error.details?.status === "string" ? ` (status ${error.details.status})` : ""
    const limit = typeof error.details?.limit === "number" ? `${error.details.limit} ` : ""
    return new FirmaApiError({
        status: error.status,
        code: error.code,
        message:
            `Signing request ${signingRequestId.slice(0, 64)} settled before today${status} and reached its ` +
            `daily limit of ${limit}reads per API key; it will not change. The limit resets at ` +
            `${error.resetsAt ?? "00:00 UTC"}. getSigningRequestStatus and downloadSignedDocument read ` +
            "it without this limit. Not retried.",
        hasFirmaBody: error.hasFirmaBody,
        firmaError: error.firmaError,
        firmaMessage: error.firmaMessage,
        firmaCode: error.firmaCode,
        details: error.details,
        resetsAt: error.resetsAt,
    })
}
