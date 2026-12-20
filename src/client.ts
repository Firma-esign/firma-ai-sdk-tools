/**
 * Minimal Firma REST API client used by the tools.
 *
 * Contract: Firma API 01.46.01 (https://app.firma.dev/openapi.json), servers[0]. Authentication is
 * the raw API key in the Authorization header (no "Bearer" prefix). The client never retries: a
 * repeated write could send a legal document twice, and a 429 READ_LIMIT_EXCEEDED must never be
 * retried.
 */
export const FIRMA_BASE_URL = "https://api.firma.dev/functions/v1/signing-request-api"

const MAX_MESSAGE_LENGTH = 400

export class FirmaApiError extends Error {
    /** HTTP status, or 0 when no response arrived (network error, missing key, refused input). */
    readonly status: number
    readonly code: string
    /** True when the error body had Firma's own `{error, code}` shape. */
    readonly hasFirmaBody: boolean
    /** `signing_request_id` from a create-and-send 409 that kept the request it created. */
    readonly signingRequestId: string | null
    /** Seconds from a `Retry-After` header, when present. */
    readonly retryAfterSeconds: number | null
    /** Firma's `error` value (some endpoints use it as a short code, such as `no_document_available`). */
    readonly firmaError: string | null
    /** Firma's `message` value, when the body has one. */
    readonly firmaMessage: string | null
    /** Firma's `code` value, when the body has one (unlike `code`, never an `HTTP_<status>` fallback). */
    readonly firmaCode: string | null
    /** Firma's `details` object, when the body has one. */
    readonly details: Record<string, unknown> | null
    /** `details.resets_at` of a 429 READ_LIMIT_EXCEEDED: when the daily read limit resets (00:00 UTC). */
    readonly resetsAt: string | null

    constructor({
        status,
        code,
        message,
        hasFirmaBody = false,
        signingRequestId = null,
        retryAfterSeconds = null,
        firmaError = null,
        firmaMessage = null,
        firmaCode = null,
        details = null,
        resetsAt = null,
    }: {
        status: number
        code: string
        message: string
        hasFirmaBody?: boolean
        signingRequestId?: string | null
        retryAfterSeconds?: number | null
        firmaError?: string | null
        firmaMessage?: string | null
        firmaCode?: string | null
        details?: Record<string, unknown> | null
        resetsAt?: string | null
    }) {
        super(
            message.length > MAX_MESSAGE_LENGTH
                ? `${message.slice(0, MAX_MESSAGE_LENGTH - 3)}...`
                : message
        )
        this.name = "FirmaApiError"
        this.status = status
        this.code = code
        this.hasFirmaBody = hasFirmaBody
        this.signingRequestId = signingRequestId
        this.retryAfterSeconds = retryAfterSeconds
        this.firmaError = firmaError
        this.firmaMessage = firmaMessage
        this.firmaCode = firmaCode
        this.details = details
        this.resetsAt = resetsAt
    }
}

export type Query = Record<string, string | number | boolean | undefined>

export interface FirmaClientOptions {
    /** Firma API key. Defaults to the `FIRMA_API_KEY` environment variable, read on each call. */
    apiKey?: string
    /** API base URL. Defaults to the production Firma API. */
    baseUrl?: string
    /** A fetch implementation. Defaults to the global fetch. */
    fetch?: typeof fetch
}

export interface FirmaRequest {
    method: "GET" | "POST" | "DELETE"
    path: string
    query?: Query
    body?: unknown
    abortSignal?: AbortSignal
}

function readEnvKey(): string | undefined {
    const env = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process?.env
    return env?.FIRMA_API_KEY
}

function stringOrNull(value: unknown): string | null {
    return typeof value === "string" && value !== "" ? value : null
}

function secondsOrNull(value: unknown): number | null {
    const seconds = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10)
    return Number.isFinite(seconds) && seconds >= 0 ? Math.trunc(seconds) : null
}

/** The daily read limit of a signing request that settled before the current UTC day. */
export function isSettledReadLimit(error: unknown): error is FirmaApiError {
    return (
        error instanceof FirmaApiError &&
        error.status === 429 &&
        error.code === "READ_LIMIT_EXCEEDED" &&
        error.details?.scope === "settled_request_daily"
    )
}

export class FirmaClient {
    readonly #apiKey: string | undefined
    readonly #baseUrl: string
    readonly #fetch: typeof fetch | undefined

    constructor(options: FirmaClientOptions = {}) {
        this.#apiKey = options.apiKey
        this.#baseUrl = (options.baseUrl ?? FIRMA_BASE_URL).replace(/\/+$/, "")
        this.#fetch = options.fetch
    }

    #resolveKey(): string {
        const key = (this.#apiKey ?? readEnvKey())?.trim()
        if (!key) {
            throw new FirmaApiError({
                status: 0,
                code: "MISSING_API_KEY",
                message:
                    "No Firma API key: pass apiKey to firmaTools() or set the FIRMA_API_KEY environment variable.",
            })
        }
        return key
    }

    /** Sends one request and returns the parsed JSON body. Throws FirmaApiError on any failure. */
    async request({method, path, query, body, abortSignal}: FirmaRequest): Promise<unknown> {
        const apiKey = this.#resolveKey()
        const url = new URL(`${this.#baseUrl}${path}`)
        for (const [key, value] of Object.entries(query ?? {})) {
            if (value !== undefined) url.searchParams.set(key, String(value))
        }

        const headers: Record<string, string> = {Authorization: apiKey, Accept: "application/json"}
        if (body !== undefined) headers["Content-Type"] = "application/json"

        const doFetch = this.#fetch ?? globalThis.fetch
        let response: Response
        try {
            response = await doFetch(url.toString(), {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: abortSignal,
            })
        } catch (_error) {
            throw new FirmaApiError({
                status: 0,
                code: "NETWORK_ERROR",
                message: "Could not reach the Firma API.",
            })
        }

        let parsed: unknown = undefined
        let text = ""
        try {
            text = await response.text()
        } catch (_error) {
            text = ""
        }
        if (text) {
            try {
                parsed = JSON.parse(text)
            } catch (_error) {
                parsed = undefined
            }
        }

        if (!response.ok) {
            const errorBody =
                parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
            const firmaError = stringOrNull(errorBody.error)
            const firmaCode = stringOrNull(errorBody.code)
            const firmaMessage = stringOrNull(errorBody.message)
            const code = firmaCode ?? `HTTP_${response.status}`
            const detail = firmaError ?? firmaMessage ?? (response.statusText || "Request failed")
            const details =
                errorBody.details && typeof errorBody.details === "object" && !Array.isArray(errorBody.details)
                    ? (errorBody.details as Record<string, unknown>)
                    : null
            let retryAfterSeconds = secondsOrNull(response.headers.get("Retry-After"))
            if (retryAfterSeconds === null && response.status === 429) {
                retryAfterSeconds = secondsOrNull(details?.retry_after_seconds)
            }
            const settledReadLimit =
                response.status === 429 &&
                code === "READ_LIMIT_EXCEEDED" &&
                details?.scope === "settled_request_daily"
            const resetsAt = settledReadLimit ? stringOrNull(details?.resets_at) : null
            let message = `Firma API error ${response.status} (${code}): ${detail}`
            if (settledReadLimit) {
                // Never retried: the request will not change, and the limit resets at 00:00 UTC.
                message += `. The daily read limit resets at ${resetsAt ?? "00:00 UTC"}; this is not retried.`
            } else if (response.status === 429 && retryAfterSeconds !== null) {
                message += `. Retry after ${retryAfterSeconds} seconds.`
            }
            throw new FirmaApiError({
                status: response.status,
                code,
                message,
                hasFirmaBody: Boolean(firmaError && firmaCode),
                signingRequestId: stringOrNull(errorBody.signing_request_id),
                // A settled read limit is never retried, so it carries no retry delay.
                retryAfterSeconds: settledReadLimit ? null : retryAfterSeconds,
                firmaError,
                firmaMessage,
                firmaCode,
                details,
                resetsAt,
            })
        }

        if (parsed === undefined) {
            throw new FirmaApiError({
                status: response.status,
                code: "INVALID_RESPONSE",
                message: "The Firma API returned a response that is not JSON.",
            })
        }
        return parsed
    }
}

/** Percent-encodes one path segment. */
export function segment(id: string): string {
    return encodeURIComponent(id)
}
