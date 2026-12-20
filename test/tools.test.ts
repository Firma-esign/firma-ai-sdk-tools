import {afterEach, describe, expect, it, vi} from "vitest"
import {FirmaApiError, firmaToolApproval, firmaTools} from "../src/index.js"
import {BASE, KEY, mockFetch, run, templateI9} from "./helpers.js"

const pagination = {current_page: 1, page_size: 20, total_count: 1, total_pages: 1}

afterEach(() => {
    vi.unstubAllEnvs()
})

describe("firmaTools setup", () => {
    it("exposes the eight tools", () => {
        const tools = firmaTools({apiKey: KEY})
        expect(Object.keys(tools).sort()).toEqual([
            "cancelSigningRequest",
            "downloadSignedDocument",
            "getSigningRequest",
            "getSigningRequestStatus",
            "getTemplate",
            "listSigningRequests",
            "listTemplates",
            "sendTemplateForSignature",
        ])
    })

    it("marks only the write tools as needing approval by default", () => {
        const tools = firmaTools({apiKey: KEY})
        expect(tools.sendTemplateForSignature.needsApproval).toBe(true)
        expect(tools.cancelSigningRequest.needsApproval).toBe(true)
        for (const name of [
            "listTemplates",
            "getTemplate",
            "listSigningRequests",
            "getSigningRequest",
            "getSigningRequestStatus",
            "downloadSignedDocument",
        ] as const) {
            expect(tools[name].needsApproval).toBeUndefined()
        }
    })

    it("drops the approval flag when requireApproval is false", () => {
        const tools = firmaTools({apiKey: KEY, requireApproval: false})
        expect(tools.sendTemplateForSignature.needsApproval).toBeUndefined()
        expect(tools.cancelSigningRequest.needsApproval).toBeUndefined()
    })

    it("exports a toolApproval map for the write tools", () => {
        expect(firmaToolApproval).toEqual({
            sendTemplateForSignature: "user-approval",
            cancelSigningRequest: "user-approval",
        })
    })

    it("describes every tool and every input property", () => {
        const tools = firmaTools({apiKey: KEY})
        for (const [name, t] of Object.entries(tools)) {
            expect(t.description, name).toBeTruthy()
            // Descriptions describe; they do not address the model.
            expect(t.description, name).not.toMatch(/\b(you|your|must|should|do not|don't)\b/i)
            expect(t.description, name).not.toMatch(/[\u2013\u2014]/)
            const shape = (t.inputSchema as unknown as {shape: Record<string, {description?: string}>}).shape
            for (const [key, field] of Object.entries(shape)) {
                expect(field.description, `${name}.${key}`).toBeTruthy()
                expect(field.description, `${name}.${key}`).not.toMatch(/\b(you|your|must|should)\b/i)
                expect(field.description, `${name}.${key}`).not.toMatch(/[\u2013\u2014]/)
            }
        }
    })

    it("reads FIRMA_API_KEY from the environment at call time", async () => {
        vi.stubEnv("FIRMA_API_KEY", "env-key")
        const m = mockFetch({status: 200, json: {results: [], pagination}})
        const tools = firmaTools({fetch: m.fetch})
        await run(tools.listTemplates, {})
        expect(m.calls[0]!.headers.authorization).toBe("env-key")
    })

    it("fails clearly without an API key and makes no call", async () => {
        vi.stubEnv("FIRMA_API_KEY", "")
        const m = mockFetch()
        const tools = firmaTools({fetch: m.fetch})
        await expect(run(tools.listTemplates, {})).rejects.toThrow(/FIRMA_API_KEY/)
        expect(m.calls).toHaveLength(0)
    })

    it("sends the raw key without a Bearer prefix and honours baseUrl", async () => {
        const m = mockFetch({status: 200, json: {results: [], pagination}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch, baseUrl: "https://example.test/api/"})
        await run(tools.listTemplates, {})
        expect(m.calls[0]!.headers.authorization).toBe(KEY)
        expect(m.calls[0]!.url.origin + m.calls[0]!.url.pathname).toBe(
            "https://example.test/api/templates"
        )
    })
})

describe("listTemplates", () => {
    it("GETs /templates with filters and returns a compact list with roles", async () => {
        const m = mockFetch({status: 200, json: {results: [templateI9], pagination}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<Record<string, unknown>>(tools.listTemplates, {
            name: "i-9",
            page: 2,
            pageSize: 5,
            sortBy: "name",
            sortOrder: "asc",
        })
        const call = m.calls[0]!
        expect(call.method).toBe("GET")
        expect(call.url.pathname).toBe("/functions/v1/signing-request-api/templates")
        expect(Object.fromEntries(call.url.searchParams)).toEqual({
            name: "i-9",
            page: "2",
            page_size: "5",
            sort_by: "name",
            sort_order: "asc",
        })
        expect(out).toEqual({
            templates: [
                {
                    id: templateI9.id,
                    name: "i-9",
                    createdDate: "2026-01-01T00:00:00Z",
                    roles: [
                        {templateUserId: "tu-1", designation: "Signer", order: 1},
                        {templateUserId: "tu-2", designation: "Approver", order: 2},
                    ],
                    ccRecipients: 1,
                },
            ],
            pagination: {page: 1, pageSize: 20, totalCount: 1, totalPages: 1},
        })
    })

    it("defaults to page 1 of 20, newest first, and omits an empty name", async () => {
        const m = mockFetch({status: 200, json: {results: [], pagination}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await run(tools.listTemplates, {name: "  "})
        expect(Object.fromEntries(m.calls[0]!.url.searchParams)).toEqual({
            page: "1",
            page_size: "20",
            sort_by: "created_on",
            sort_order: "desc",
        })
    })

    it("surfaces Firma's error code and message", async () => {
        const m = mockFetch({status: 401, json: {error: "Invalid API key", code: "UNAUTHORIZED"}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const error = await run(tools.listTemplates, {}).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(FirmaApiError)
        expect((error as FirmaApiError).status).toBe(401)
        expect((error as FirmaApiError).code).toBe("UNAUTHORIZED")
        expect((error as FirmaApiError).message).toContain("Invalid API key")
        expect((error as FirmaApiError).message).not.toContain(KEY)
    })

    it("reports an unreadable success body as INVALID_RESPONSE", async () => {
        const m = mockFetch({status: 200, text: "<html>"})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await expect(run(tools.listTemplates, {})).rejects.toMatchObject({code: "INVALID_RESPONSE"})
    })

    it("reports a network failure as NETWORK_ERROR", async () => {
        const m = mockFetch({throws: new TypeError("fetch failed")})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await expect(run(tools.listTemplates, {})).rejects.toMatchObject({
            code: "NETWORK_ERROR",
            status: 0,
        })
    })
})

describe("getTemplate", () => {
    it("GETs /templates/{id} with the id encoded", async () => {
        const m = mockFetch({status: 200, json: templateI9})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<Record<string, unknown>>(tools.getTemplate, {templateId: "a/b"})
        expect(m.calls[0]!.method).toBe("GET")
        expect(m.calls[0]!.url.pathname).toBe("/functions/v1/signing-request-api/templates/a%2Fb")
        expect(out).toMatchObject({
            id: templateI9.id,
            name: "i-9",
            pageCount: 4,
            expirationHours: 168,
            fieldCount: 1,
            roles: [
                {templateUserId: "tu-1", designation: "Signer", order: 1},
                {templateUserId: "tu-2", designation: "Approver", order: 2},
            ],
            ccRecipients: [{email: "cc@x.test", name: "C"}],
        })
    })

    it("throws a 404 as a FirmaApiError", async () => {
        const m = mockFetch({status: 404, json: {error: "Template not found", code: "NOT_FOUND"}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await expect(run(tools.getTemplate, {templateId: "x"})).rejects.toMatchObject({
            status: 404,
            code: "NOT_FOUND",
        })
    })
})

describe("listSigningRequests", () => {
    const row = {
        id: "sr-1",
        name: "NDA",
        status: "in_progress",
        template_id: "tpl",
        created_date: "2026-11-01T00:00:00Z",
        sent_date: "2026-11-01T00:01:00Z",
        finished_date: null,
        expires_at: "2026-11-08T00:01:00Z",
        recipients: [
            {
                id: "u1",
                name: "Ada Lovelace",
                email: "ada@x.test",
                designation: "Signer",
                order: 1,
                finished_date: null,
            },
        ],
        fields: [{id: "f"}],
    }

    it("GETs /signing-requests with every filter mapped to its query name", async () => {
        const m = mockFetch({status: 200, json: {results: [row], pagination}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<Record<string, unknown>>(tools.listSigningRequests, {
            status: "in_progress",
            name: "NDA",
            signerEmail: "ada@x.test",
            signerName: "Ada",
            createdAfter: "2026-11-01T00:00:00Z",
            createdBefore: "2026-11-30T00:00:00Z",
            sortBy: "sent_on",
            sortOrder: "asc",
            page: 3,
            pageSize: 50,
        })
        expect(m.calls[0]!.url.pathname).toBe("/functions/v1/signing-request-api/signing-requests")
        expect(Object.fromEntries(m.calls[0]!.url.searchParams)).toEqual({
            status: "in_progress",
            name: "NDA",
            signer_email: "ada@x.test",
            signer_name: "Ada",
            created_after: "2026-11-01T00:00:00Z",
            created_before: "2026-11-30T00:00:00Z",
            sort_by: "sent_on",
            sort_order: "asc",
            page: "3",
            page_size: "50",
            exclude_deleted: "true",
        })
        expect(out).toEqual({
            signingRequests: [
                {
                    id: "sr-1",
                    name: "NDA",
                    status: "in_progress",
                    templateId: "tpl",
                    createdDate: "2026-11-01T00:00:00Z",
                    sentDate: "2026-11-01T00:01:00Z",
                    finishedDate: null,
                    expiresAt: "2026-11-08T00:01:00Z",
                    recipients: [
                        {
                            name: "Ada Lovelace",
                            email: "ada@x.test",
                            designation: "Signer",
                            order: 1,
                            finishedDate: null,
                        },
                    ],
                },
            ],
            pagination: {page: 1, pageSize: 20, totalCount: 1, totalPages: 1},
        })
    })

    it("does not exclude deleted requests when filtering for deleted ones", async () => {
        const m = mockFetch({status: 200, json: {results: [], pagination}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await run(tools.listSigningRequests, {status: "deleted"})
        expect(m.calls[0]!.url.searchParams.has("exclude_deleted")).toBe(false)
        expect(m.calls[0]!.url.searchParams.get("sort_by")).toBe("created_on")
    })
})

describe("getSigningRequest", () => {
    const detail = {
        id: "sr-1",
        name: "NDA",
        template_description: null,
        companies_workspaces_id: "ws",
        expiration_hours: 168,
        expires_at: "2026-11-08T00:00:00Z",
        status: {sent: true, finished: false, cancelled: false, declined: false, expired: false},
        timestamps: {
            created_on: "2026-11-01T00:00:00Z",
            sent_on: "2026-11-01T00:01:00Z",
            finished_on: null,
            cancelled_on: null,
            declined_on: null,
        },
        certificate: {generated: false, generated_on: null, has_error: false},
        final_document_download_url: null,
    }
    const users = {
        results: [
            {
                id: "u2",
                name: "Bob B",
                email: "bob@x.test",
                designation: "Approver",
                order: 2,
                finished_on: null,
                declined_on: null,
            },
            {
                id: "u1",
                name: "Ada L",
                email: "ada@x.test",
                designation: "Signer",
                order: 1,
                finished_on: "2026-11-02T00:00:00Z",
                declined_on: null,
            },
        ],
    }

    it("GETs the request and its recipients and derives one status", async () => {
        const m = mockFetch({status: 200, json: detail}, {status: 200, json: users})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<Record<string, unknown>>(tools.getSigningRequest, {
            signingRequestId: "sr-1",
        })
        expect(m.calls.map((c) => [c.method, c.url.pathname])).toEqual([
            ["GET", "/functions/v1/signing-request-api/signing-requests/sr-1"],
            ["GET", "/functions/v1/signing-request-api/signing-requests/sr-1/users"],
        ])
        expect(out).toEqual({
            id: "sr-1",
            name: "NDA",
            status: "in_progress",
            createdOn: "2026-11-01T00:00:00Z",
            sentOn: "2026-11-01T00:01:00Z",
            finishedOn: null,
            cancelledOn: null,
            declinedOn: null,
            expiresAt: "2026-11-08T00:00:00Z",
            certificateGenerated: false,
            recipients: [
                {
                    name: "Ada L",
                    email: "ada@x.test",
                    designation: "Signer",
                    order: 1,
                    finishedOn: "2026-11-02T00:00:00Z",
                    declinedOn: null,
                },
                {
                    name: "Bob B",
                    email: "bob@x.test",
                    designation: "Approver",
                    order: 2,
                    finishedOn: null,
                    declinedOn: null,
                },
            ],
        })
    })

    it.each([
        [{sent: true, finished: true}, "finished"],
        [{sent: true, declined: true}, "declined"],
        [{sent: true, cancelled: true}, "cancelled"],
        [{sent: false, cancelled: true}, "cancelled"],
        [{sent: true, expired: true}, "expired"],
        [{sent: true}, "in_progress"],
        [{sent: false}, "not_sent"],
        // Two markers: the list endpoint's labelOf order (cancelled, declined, finished, expired).
        [{sent: true, cancelled: true, declined: true}, "cancelled"],
        [{sent: true, cancelled: true, finished: true}, "cancelled"],
        [{sent: true, declined: true, finished: true}, "declined"],
        [{sent: true, finished: true, expired: true}, "finished"],
    ])("status flags %j derive %s", async (flags, expected) => {
        const m = mockFetch({status: 200, json: {...detail, status: flags}}, {status: 200, json: {results: []}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<{status: string}>(tools.getSigningRequest, {signingRequestId: "sr-1"})
        expect(out.status).toBe(expected)
    })

    it("still answers when the recipients read fails", async () => {
        const m = mockFetch({status: 200, json: detail}, {status: 500, json: {error: "x", code: "INTERNAL"}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<{recipients: unknown}>(tools.getSigningRequest, {signingRequestId: "sr-1"})
        expect(out.recipients).toBeNull()
    })

    it("throws a 404 from the request read", async () => {
        const m = mockFetch({status: 404, json: {error: "Signing request not found", code: "NOT_FOUND"}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await expect(run(tools.getSigningRequest, {signingRequestId: "x"})).rejects.toMatchObject({
            status: 404,
        })
        expect(m.remaining()).toBe(0)
    })
})

describe("downloadSignedDocument", () => {
    it("GETs /download and returns the pre-signed URL", async () => {
        const m = mockFetch({
            status: 200,
            json: {
                status: "finished",
                is_partial: false,
                download_url: "https://files.test/doc.pdf?sig=1",
                generated_at: "2026-11-02T00:00:00Z",
                expires_at: "2026-11-02T01:00:00Z",
            },
        })
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.downloadSignedDocument, {signingRequestId: "sr-1"})
        expect(m.calls[0]!.method).toBe("GET")
        expect(m.calls[0]!.url.pathname).toBe(
            "/functions/v1/signing-request-api/signing-requests/sr-1/download"
        )
        expect(out).toEqual({
            available: true,
            status: "finished",
            isPartial: false,
            downloadUrl: "https://files.test/doc.pdf?sig=1",
            generatedAt: "2026-11-02T00:00:00Z",
            expiresAt: "2026-11-02T01:00:00Z",
        })
    })

    it("409 means no document yet", async () => {
        const m = mockFetch({
            status: 409,
            json: {error: "no_document_available", message: "Signing request has not been sent yet"},
        })
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.downloadSignedDocument, {signingRequestId: "sr-1"})
        expect(out).toEqual({
            available: false,
            reason: "no_document_available",
            message: "Signing request has not been sent yet",
            retryAfterSeconds: null,
        })
    })

    it("503 means the document is being generated, with Retry-After", async () => {
        const m = mockFetch({
            status: 503,
            json: {error: "generation_timeout"},
            headers: {"Retry-After": "7"},
        })
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.downloadSignedDocument, {signingRequestId: "sr-1"})
        expect(out).toEqual({
            available: false,
            reason: "generation_timeout",
            message: expect.stringContaining("being generated"),
            retryAfterSeconds: 7,
        })
    })

    it("other errors throw", async () => {
        const m = mockFetch({status: 404, json: {error: "not_found"}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await expect(run(tools.downloadSignedDocument, {signingRequestId: "x"})).rejects.toMatchObject({
            status: 404,
        })
    })
})

describe("cancelSigningRequest", () => {
    it("POSTs /cancel with the reason and notification choice", async () => {
        const m = mockFetch({
            status: 200,
            json: {
                message: "Signing request cancelled",
                signing_request_id: "sr-1",
                cancelled_on: "2026-11-03T00:00:00Z",
                notify_signers: false,
                emails_sent: 0,
            },
        })
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.cancelSigningRequest, {
            signingRequestId: "sr-1",
            reason: "Wrong version",
            notifySigners: false,
        })
        expect(m.calls[0]!.method).toBe("POST")
        expect(m.calls[0]!.url.pathname).toBe(
            "/functions/v1/signing-request-api/signing-requests/sr-1/cancel"
        )
        expect(m.calls[0]!.headers["content-type"]).toBe("application/json")
        expect(m.calls[0]!.body).toEqual({reason: "Wrong version", notify_signers: false})
        expect(out).toEqual({
            cancelled: true,
            signingRequestId: "sr-1",
            cancelledOn: "2026-11-03T00:00:00Z",
            notificationEmailsSent: 0,
        })
    })

    it("sends an empty body when no options are given", async () => {
        const m = mockFetch({
            status: 200,
            json: {message: "ok", signing_request_id: "sr-1", cancelled_on: "2026-11-03T00:00:00Z"},
        })
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<{notificationEmailsSent: unknown}>(tools.cancelSigningRequest, {
            signingRequestId: "sr-1",
        })
        expect(m.calls[0]!.body).toEqual({})
        expect(out.notificationEmailsSent).toBeNull()
    })

    it("a 409 (already finished or cancelled) throws with Firma's message", async () => {
        const m = mockFetch({
            status: 409,
            json: {error: "Signing request is already cancelled", code: "ALREADY_CANCELLED"},
        })
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await expect(run(tools.cancelSigningRequest, {signingRequestId: "sr-1"})).rejects.toThrow(
            /already cancelled/
        )
    })
})

describe("base URL", () => {
    it("defaults to the production signing-request-api", async () => {
        const m = mockFetch({status: 200, json: {results: [], pagination}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await run(tools.listTemplates, {})
        expect(m.calls[0]!.url.toString().startsWith(`${BASE}/templates?`)).toBe(true)
    })
})

describe("input schemas", () => {
    const tools = firmaTools({apiKey: KEY})
    const parse = (t: {inputSchema: unknown}, value: unknown) =>
        (t.inputSchema as {safeParse: (v: unknown) => {success: boolean}}).safeParse(value).success

    it("accepts the documented inputs", () => {
        expect(parse(tools.listTemplates, {})).toBe(true)
        expect(parse(tools.listSigningRequests, {status: "finished", pageSize: 200})).toBe(true)
        expect(
            parse(tools.sendTemplateForSignature, {
                templateId: "t",
                recipients: [{firstName: "Ada", email: "ada@x.test"}],
            })
        ).toBe(true)
    })

    it("refuses out-of-range and malformed inputs", () => {
        expect(parse(tools.listTemplates, {pageSize: 201})).toBe(false)
        expect(parse(tools.listTemplates, {sortBy: "created_at"})).toBe(false)
        expect(parse(tools.listSigningRequests, {status: "sent"})).toBe(false)
        expect(parse(tools.getSigningRequest, {signingRequestId: "  "})).toBe(false)
        expect(parse(tools.cancelSigningRequest, {signingRequestId: "x", reason: "r".repeat(501)})).toBe(false)
        expect(parse(tools.sendTemplateForSignature, {templateId: "t", recipients: []})).toBe(false)
        expect(
            parse(tools.sendTemplateForSignature, {
                templateId: "t",
                recipients: [{firstName: "Ada", email: "not-an-email"}],
            })
        ).toBe(false)
        expect(
            parse(tools.sendTemplateForSignature, {
                templateId: "t",
                recipients: [{firstName: "Ada", email: "ada@x.test"}],
                expirationHours: -1,
            })
        ).toBe(false)
    })
})
