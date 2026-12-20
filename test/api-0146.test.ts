import {describe, expect, it} from "vitest"
import {FirmaApiError, firmaTools} from "../src/index.js"
import {KEY, mockFetch, run, sentResponse} from "./helpers.js"

// Behavior added for Firma API 01.46.01: the batch status read, the 429 kinds, tolerance of notary
// fields in responses (parsing only), and the expiration hours bound. Fixtures follow the spec.

/** The error a call fails with; a call that succeeds fails the test. */
async function failure(call: Promise<unknown>): Promise<FirmaApiError> {
    try {
        await call
    } catch (error) {
        return error as FirmaApiError
    }
    throw new Error("expected the call to fail")
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

/** The 200 example of GET /signing-requests/status in the 01.46.01 spec. */
const statusExample = {
    results: [
        {
            id: "7b1c9d2e-3f4a-4b5c-8d6e-9f0a1b2c3d4e",
            status: "in_progress",
            sent_on: "2026-11-04T09:12:00.000Z",
            finished_on: null,
            cancelled_on: null,
            declined_on: null,
            expires_at: "2026-11-11T09:12:00.000Z",
            certificate_ready: false,
            recipients: [
                {id: "1a2b3c4d-0000-4000-8000-000000000001", designation: "signer", order: 1, status: "signed"},
                {id: "1a2b3c4d-0000-4000-8000-000000000002", designation: "approver", order: 3, status: "pending"},
            ],
            seals: [{id: "2b3c4d5e-0000-4000-8000-000000000001", order: 2, status: "pending"}],
        },
    ],
    not_found: ["9c8b7a6f-0000-4000-8000-000000000009"],
}

describe("getSigningRequestStatus", () => {
    it("is a read tool with no approval flag", () => {
        const tools = firmaTools({apiKey: KEY})
        expect(tools.getSigningRequestStatus).toBeDefined()
        expect(tools.getSigningRequestStatus.needsApproval).toBeUndefined()
    })

    it("GETs /signing-requests/status with the ids comma separated and returns a compact result", async () => {
        const m = mockFetch({status: 200, json: statusExample})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.getSigningRequestStatus, {
            signingRequestIds: ["7b1c9d2e-3f4a-4b5c-8d6e-9f0a1b2c3d4e", "9c8b7a6f-0000-4000-8000-000000000009"],
        })
        expect(m.calls).toHaveLength(1)
        const call = m.calls[0]!
        expect(call.method).toBe("GET")
        expect(call.url.pathname).toBe("/functions/v1/signing-request-api/signing-requests/status")
        expect([...call.url.searchParams.keys()]).toEqual(["ids"])
        expect(call.url.searchParams.get("ids")).toBe(
            "7b1c9d2e-3f4a-4b5c-8d6e-9f0a1b2c3d4e,9c8b7a6f-0000-4000-8000-000000000009"
        )
        expect(out).toEqual({
            signingRequests: [
                {
                    id: "7b1c9d2e-3f4a-4b5c-8d6e-9f0a1b2c3d4e",
                    status: "in_progress",
                    sentOn: "2026-11-04T09:12:00.000Z",
                    finishedOn: null,
                    cancelledOn: null,
                    declinedOn: null,
                    expiresAt: "2026-11-11T09:12:00.000Z",
                    certificateReady: false,
                    recipients: [
                        {designation: "signer", order: 1, status: "signed"},
                        {designation: "approver", order: 3, status: "pending"},
                    ],
                    seals: [{order: 2, status: "pending"}],
                },
            ],
            notFound: ["9c8b7a6f-0000-4000-8000-000000000009"],
        })
        // Recipient ids are signing credentials for signers and approvers; they stay out.
        expect(JSON.stringify(out)).not.toContain("1a2b3c4d-0000-4000-8000-000000000001")
    })

    it("de-duplicates ids (trimmed, case-insensitive) in first-occurrence order before the call", async () => {
        // Hex letters, so an id and its upper-case form differ unless compared without case.
        const a = "ab12cd34-0000-4000-8000-0000000000ef"
        const b = "fe98dc76-0000-4000-8000-0000000000ab"
        const m = mockFetch({status: 200, json: {results: [], not_found: [a, b]}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<{notFound: Array<string>}>(tools.getSigningRequestStatus, {
            signingRequestIds: [a, ` ${b} `, a.toUpperCase(), b.toUpperCase(), a],
        })
        expect(m.calls[0]!.url.searchParams.get("ids")).toBe(`${a},${b}`)
        expect(out.notFound).toEqual([a, b])
    })

    it("accepts 150 ids that reduce to 100 distinct ones", async () => {
        const m = mockFetch({status: 200, json: {results: [], not_found: []}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const ids = Array.from({length: 150}, (_, i) => uuid(i % 100))
        await run(tools.getSigningRequestStatus, {signingRequestIds: ids})
        expect(m.calls[0]!.url.searchParams.get("ids")!.split(",")).toHaveLength(100)
    })

    it("refuses 0 ids before any request", async () => {
        const m = mockFetch()
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await expect(run(tools.getSigningRequestStatus, {signingRequestIds: []})).rejects.toMatchObject({
            status: 0,
            code: "INVALID_INPUT",
        })
        await expect(run(tools.getSigningRequestStatus, {signingRequestIds: ["  "]})).rejects.toMatchObject({
            code: "INVALID_INPUT",
        })
        expect(m.calls).toHaveLength(0)
    })

    it("refuses 101 distinct ids before any request", async () => {
        const m = mockFetch()
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const ids = Array.from({length: 101}, (_, i) => uuid(i))
        await expect(run(tools.getSigningRequestStatus, {signingRequestIds: ids})).rejects.toThrow(
            /at most 100 distinct.*101/
        )
        expect(m.calls).toHaveLength(0)
    })

    it("refuses an id that holds a comma before any request", async () => {
        const m = mockFetch()
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await expect(
            run(tools.getSigningRequestStatus, {signingRequestIds: [`${uuid(1)},${uuid(2)}`]})
        ).rejects.toMatchObject({code: "INVALID_INPUT"})
        expect(m.calls).toHaveLength(0)
    })

    it("returns every id in notFound when none is readable", async () => {
        const m = mockFetch({status: 200, json: {results: [], not_found: [uuid(7)]}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.getSigningRequestStatus, {signingRequestIds: [uuid(7)]})
        expect(out).toEqual({signingRequests: [], notFound: [uuid(7)]})
    })

    it("parses a notary recipient and a settled request without seals", async () => {
        const m = mockFetch({
            status: 200,
            json: {
                results: [
                    {
                        ...statusExample.results[0],
                        status: "finished",
                        finished_on: "2026-11-05T10:00:00.000Z",
                        expires_at: null,
                        certificate_ready: true,
                        recipients: [
                            {id: uuid(1), designation: "signer", order: 1, status: "signed"},
                            {id: uuid(2), designation: "notary", order: 2, status: "signed"},
                            {id: uuid(3), designation: null, order: null, status: "pending"},
                        ],
                        seals: [],
                    },
                ],
                not_found: [],
            },
        })
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<{signingRequests: Array<Record<string, unknown>>}>(tools.getSigningRequestStatus, {
            signingRequestIds: [statusExample.results[0]!.id],
        })
        expect(out.signingRequests[0]).toMatchObject({
            status: "finished",
            expiresAt: null,
            certificateReady: true,
            recipients: [
                {designation: "signer", order: 1, status: "signed"},
                {designation: "notary", order: 2, status: "signed"},
                {designation: null, order: null, status: "pending"},
            ],
            seals: [],
        })
    })

    it("a 429 route limit surfaces Retry-After and is not retried", async () => {
        const m = mockFetch({
            status: 429,
            headers: {"Retry-After": "17"},
            json: {
                error: "Rate limit exceeded",
                code: "RATE_LIMIT_EXCEEDED",
                details: {limit: 60, window: "1 minute", current_count: 61, retry_after_seconds: 17, scope: "route"},
            },
        })
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const error = await failure(run(tools.getSigningRequestStatus, {signingRequestIds: [uuid(1)]}))
        expect(error).toBeInstanceOf(FirmaApiError)
        expect(error).toMatchObject({status: 429, code: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 17})
        expect(error.message).toMatch(/17 seconds/)
        expect(m.calls).toHaveLength(1)
    })
})

const settledDetail = {
    id: "7b1c9d2e-3f4a-4b5c-8d6e-9f0a1b2c3d4e",
    name: "NDA",
    expires_at: null,
    status: {sent: true, finished: true, cancelled: false, declined: false, expired: false},
    timestamps: {
        created_on: "2026-11-01T00:00:00Z",
        sent_on: "2026-11-01T00:01:00Z",
        finished_on: "2026-11-02T00:00:00Z",
        cancelled_on: null,
        declined_on: null,
    },
    certificate: {generated: true},
}

describe("getSigningRequest 429", () => {
    /** The settled_request_daily example of GET /signing-requests/{id} 429 in the spec. */
    const readLimit = {
        status: 429,
        headers: {"Retry-After": "41234"},
        json: {
            error: "Daily read limit exceeded for this settled signing request",
            code: "READ_LIMIT_EXCEEDED",
            details: {
                scope: "settled_request_daily",
                limit: 20,
                current_count: 21,
                signing_request_id: "7b1c9d2e-3f4a-4b5c-8d6e-9f0a1b2c3d4e",
                status: "expired",
                resets_at: "2026-11-06T00:00:00.000Z",
                retry_after_seconds: 41234,
                guidance: "This signing request is settled and will not change.",
            },
        },
    }

    it("READ_LIMIT_EXCEEDED becomes a clear error naming the alternatives, never retried", async () => {
        const m = mockFetch(readLimit)
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const error = await failure(run(tools.getSigningRequest, {
            signingRequestId: "7b1c9d2e-3f4a-4b5c-8d6e-9f0a1b2c3d4e",
        }))
        expect(error).toBeInstanceOf(FirmaApiError)
        expect(error).toMatchObject({status: 429, code: "READ_LIMIT_EXCEEDED", resetsAt: "2026-11-06T00:00:00.000Z"})
        expect(error.message).toMatch(/settled before today/)
        expect(error.message).toContain("2026-11-06T00:00:00.000Z")
        expect(error.message).toContain("getSigningRequestStatus")
        expect(error.message).toContain("downloadSignedDocument")
        expect(error.message).not.toMatch(/retry after/i)
        expect(error.message.length).toBeLessThanOrEqual(400)
        // One call: neither the detail read nor the users read is attempted again.
        expect(m.calls).toHaveLength(1)
    })

    it("any other 429 surfaces the Retry-After seconds", async () => {
        const m = mockFetch({
            status: 429,
            headers: {"Retry-After": "17"},
            json: {
                error: "Rate limit exceeded",
                code: "RATE_LIMIT_EXCEEDED",
                details: {limit: 200, window: "1 minute", current_count: 201, retry_after_seconds: 17, scope: "route"},
            },
        })
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const error = await failure(run(tools.getSigningRequest, {signingRequestId: "sr-1"}))
        expect(error).toMatchObject({status: 429, code: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 17})
        expect(error.message).toMatch(/Retry after 17 seconds/)
        expect(error.message).not.toContain("getSigningRequestStatus")
        expect(m.calls).toHaveLength(1)
    })

    it("a 429 without Retry-After falls back to details.retry_after_seconds", async () => {
        const m = mockFetch({
            status: 429,
            json: {error: "Rate limit exceeded", code: "RATE_LIMIT_EXCEEDED", details: {retry_after_seconds: 9}},
        })
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const error = await failure(run(tools.getSigningRequest, {signingRequestId: "sr-1"}))
        expect(error).toMatchObject({retryAfterSeconds: 9})
        expect(error.message).toMatch(/Retry after 9 seconds/)
    })
})

describe("getSigningRequest 429 on the recipients read", () => {
    const usersReadLimit = {
        status: 429,
        headers: {"Retry-After": "41234"},
        json: {
            error: "Daily read limit exceeded for this settled signing request",
            code: "READ_LIMIT_EXCEEDED",
            details: {
                scope: "settled_request_daily",
                limit: 20,
                current_count: 21,
                signing_request_id: "7b1c9d2e-3f4a-4b5c-8d6e-9f0a1b2c3d4e",
                status: "finished",
                resets_at: "2026-11-06T00:00:00.000Z",
                retry_after_seconds: 41234,
            },
        },
    }

    it("READ_LIMIT_EXCEEDED on /users throws the same settled read limit error, never retried", async () => {
        const m = mockFetch({status: 200, json: settledDetail}, usersReadLimit)
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const error = await failure(
            run(tools.getSigningRequest, {signingRequestId: "7b1c9d2e-3f4a-4b5c-8d6e-9f0a1b2c3d4e"})
        )
        expect(error).toBeInstanceOf(FirmaApiError)
        expect(error).toMatchObject({
            status: 429,
            code: "READ_LIMIT_EXCEEDED",
            resetsAt: "2026-11-06T00:00:00.000Z",
            retryAfterSeconds: null,
        })
        expect(error.message).toMatch(/settled before today/)
        expect(error.message).toContain("getSigningRequestStatus")
        expect(error.message).toContain("downloadSignedDocument")
        expect(m.calls.map((c) => c.url.pathname.split("/").pop())).toEqual([
            "7b1c9d2e-3f4a-4b5c-8d6e-9f0a1b2c3d4e",
            "users",
        ])
    })

    it("any other 429 on /users throws with its retryAfterSeconds", async () => {
        const m = mockFetch(
            {status: 200, json: settledDetail},
            {
                status: 429,
                headers: {"Retry-After": "17"},
                json: {
                    error: "Rate limit exceeded",
                    code: "RATE_LIMIT_EXCEEDED",
                    details: {limit: 200, window: "1 minute", retry_after_seconds: 17, scope: "route"},
                },
            }
        )
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const error = await failure(run(tools.getSigningRequest, {signingRequestId: "sr-1"}))
        expect(error).toMatchObject({status: 429, code: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 17})
        expect(error.message).toMatch(/Retry after 17 seconds/)
        expect(m.calls).toHaveLength(2)
    })

    it("other /users failures still give recipients null", async () => {
        const m = mockFetch({status: 200, json: settledDetail}, {status: 500, json: {error: "x", code: "INTERNAL"}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<{recipients: unknown}>(tools.getSigningRequest, {signingRequestId: "sr-1"})
        expect(out.recipients).toBeNull()
    })
})

describe("notary tolerance (parsing only; the package has no notary features)", () => {
    const notaryUsers = {
        results: [
            {
                id: "u1",
                name: "Ada L",
                email: "ada@x.test",
                designation: "Signer",
                order: 1,
                finished_on: "2026-11-02T00:00:00Z",
                declined_on: null,
            },
            {
                id: "u2",
                name: "Nora Notary",
                email: "nora@x.test",
                designation: "notary",
                order: 2,
                notary_id: "11111111-0000-4000-8000-000000000001",
                signing_url: "https://notary.firma.dev/notary/sign/abc",
                finished_on: null,
                declined_on: null,
            },
        ],
    }

    it("getSigningRequest parses notary fields and returns none of them", async () => {
        const m = mockFetch(
            {
                status: 200,
                json: {
                    ...settledDetail,
                    status: {sent: true},
                    timestamps: {...settledDetail.timestamps, finished_on: null},
                    certificate: {generated: false},
                    notary_status: "paused",
                    notary_status_reason: "notary_not_ready",
                },
            },
            {status: 200, json: notaryUsers}
        )
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<Record<string, unknown>>(tools.getSigningRequest, {signingRequestId: "sr-1"})
        expect(out).toMatchObject({status: "in_progress"})
        expect(out).not.toHaveProperty("notaryStatus")
        expect(out).not.toHaveProperty("notaryStatusReason")
        expect((out.recipients as Array<unknown>).length).toBe(2)
        const text = JSON.stringify(out)
        for (const hidden of ["notary_status", "notary_not_ready", "notary_id", "signing_url", "notary.firma.dev"]) {
            expect(text).not.toContain(hidden)
        }
    })

    it("listTemplates and getTemplate parse a template with a notary role", async () => {
        const notaryTemplate = {
            id: "tpl-notary",
            name: "Deed",
            created_date: "2026-01-01T00:00:00Z",
            recipients: [
                {id: "tu-s", email: "", first_name: null, designation: "Signer", order: 1},
                {
                    id: "tu-n",
                    email: "nora@x.test",
                    first_name: "Nora",
                    designation: "notary",
                    order: 2,
                    notary_id: "11111111-0000-4000-8000-000000000001",
                },
            ],
        }
        const m = mockFetch(
            {status: 200, json: {results: [notaryTemplate]}},
            {status: 200, json: notaryTemplate}
        )
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const list = await run<{templates: Array<{roles: unknown}>}>(tools.listTemplates, {})
        expect(list.templates[0]!.roles).toEqual([
            {templateUserId: "tu-s", designation: "Signer", order: 1},
            {templateUserId: "tu-n", designation: "notary", order: 2},
        ])
        const one = await run<{roles: unknown}>(tools.getTemplate, {templateId: "tpl-notary"})
        expect(one.roles).toEqual(list.templates[0]!.roles)
    })

    it("sendTemplateForSignature refuses a template with a notary role before any POST", async () => {
        const notaryTemplate = {
            id: "tpl-notary",
            name: "Deed",
            recipients: [
                {id: "tu-s", designation: "Signer", order: 1},
                {id: "tu-n", designation: "notary", order: 2, notary_id: "11111111-0000-4000-8000-000000000001"},
            ],
        }
        const m = mockFetch({status: 200, json: notaryTemplate})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.sendTemplateForSignature, {
            templateId: "tpl-notary",
            recipients: [
                {firstName: "Ada", email: "ada@x.test"},
                {firstName: "Nora", email: "nora@x.test"},
            ],
        })
        expect(out).toEqual({
            outcome: "not_sent",
            errorCode: "NOTARY_TEMPLATE_NOT_SUPPORTED",
            message: expect.stringMatching(/notary/),
        })
        expect(m.calls.map((c) => c.method)).toEqual(["GET"])
    })

    it("sendTemplateForSignature parses a sent response that carries notary fields", async () => {
        const single = {id: "tpl-single", name: "NDA", recipients: [{id: "tu-only", designation: "Signer", order: 1}]}
        const m = mockFetch(
            {status: 200, json: single},
            {status: 201, json: {...sentResponse, notary_status: "awaiting_signers", notary_status_reason: null}}
        )
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<{outcome: string}>(tools.sendTemplateForSignature, {
            templateId: "tpl-single",
            recipients: [{firstName: "Ada", email: "ada@x.test"}],
        })
        expect(out.outcome).toBe("sent")
    })

    it("downloadSignedDocument: a 409 with Firma's {error, code} body reports the code as reason", async () => {
        const m = mockFetch({status: 409, json: {error: "The document is not ready.", code: "SOME_STATE_CODE"}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.downloadSignedDocument, {signingRequestId: "sr-1"})
        expect(out).toEqual({
            available: false,
            reason: "SOME_STATE_CODE",
            message: "The document is not ready.",
            retryAfterSeconds: null,
        })
    })

    it("downloadSignedDocument sends no query for an ordinary request", async () => {
        const m = mockFetch({
            status: 200,
            json: {
                status: "finished",
                is_partial: false,
                download_url: "https://files.test/doc.pdf?sig=1",
                generated_at: null,
                expires_at: "2026-12-20T11:00:00.000Z",
            },
        })
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await run(tools.downloadSignedDocument, {signingRequestId: "sr-1"})
        expect(m.calls[0]!.url.search).toBe("")
    })

    it("downloadSignedDocument takes no artifact input", () => {
        const shape = (firmaTools({apiKey: KEY}).downloadSignedDocument.inputSchema as unknown as {
            shape: Record<string, unknown>
        }).shape
        expect(Object.keys(shape)).toEqual(["signingRequestId"])
    })
})

describe("description scope", () => {
    const tools = firmaTools({apiKey: KEY})

    it("template reads describe each role's designation generically", () => {
        for (const t of [tools.listTemplates, tools.getTemplate]) {
            expect(t.description).toContain("designation (such as Signer or Approver)")
            expect(t.description).not.toMatch(/notary/i)
        }
    })

    it("the download is scoped to e-signature requests", () => {
        expect(tools.downloadSignedDocument.description).toMatch(/finished e-signature signing request/)
        expect(tools.downloadSignedDocument.description).not.toMatch(/notary/i)
    })
})

describe("expirationHours bound", () => {
    const tools = firmaTools({apiKey: KEY})
    const parse = (value: unknown) =>
        (tools.sendTemplateForSignature.inputSchema as unknown as {safeParse: (v: unknown) => {success: boolean}}).safeParse({
            templateId: "t",
            recipients: [{firstName: "Ada", email: "ada@x.test"}],
            expirationHours: value,
        }).success

    it("accepts whole numbers 0 to 8760", () => {
        expect(parse(0)).toBe(true)
        expect(parse(1)).toBe(true)
        expect(parse(8760)).toBe(true)
    })

    it("refuses values outside 0 to 8760 and fractions", () => {
        expect(parse(-1)).toBe(false)
        expect(parse(8761)).toBe(false)
        expect(parse(1.5)).toBe(false)
    })

    it("says 0 means never expires", () => {
        const shape = (tools.sendTemplateForSignature.inputSchema as unknown as {
            shape: Record<string, {description?: string}>
        }).shape
        expect(shape.expirationHours!.description).toMatch(/0 means .*never expires/i)
    })

    it("sends expiration_hours 0 as 0", async () => {
        const single = {id: "tpl-single", name: "NDA", recipients: [{id: "tu-only", designation: "Signer", order: 1}]}
        const m = mockFetch({status: 200, json: single}, {status: 201, json: sentResponse})
        const t = firmaTools({apiKey: KEY, fetch: m.fetch})
        await run(t.sendTemplateForSignature, {
            templateId: "tpl-single",
            recipients: [{firstName: "Ada", email: "ada@x.test"}],
            expirationHours: 0,
        })
        expect(m.calls[1]!.body).toMatchObject({expiration_hours: 0})
    })
})
