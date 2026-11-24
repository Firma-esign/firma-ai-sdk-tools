import {describe, expect, it} from "vitest"
import {firmaTools} from "../src/index.js"
import {KEY, mockFetch, run, sentResponse, templateDupOrder, templateI9, templateSingle} from "./helpers.js"

describe("sendTemplateForSignature", () => {
    const ada = {firstName: "Ada", lastName: "Lovelace", email: "ada@x.test"}

    it("reads the template, then POSTs create-and-send with the role filled", async () => {
        const m = mockFetch({status: 200, json: templateSingle}, {status: 201, json: sentResponse})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.sendTemplateForSignature, {
            templateId: "tpl-single",
            recipients: [ada],
            name: "NDA for Ada",
            expirationHours: 72,
        })
        expect(m.calls.map((c) => [c.method, c.url.pathname])).toEqual([
            ["GET", "/functions/v1/signing-request-api/templates/tpl-single"],
            ["POST", "/functions/v1/signing-request-api/signing-requests/create-and-send"],
        ])
        expect(m.calls[1]!.body).toEqual({
            template_id: "tpl-single",
            name: "NDA for Ada",
            expiration_hours: 72,
            recipients: [
                {
                    template_user_id: "tu-only",
                    first_name: "Ada",
                    last_name: "Lovelace",
                    email: "ada@x.test",
                    designation: "Signer",
                    order: 1,
                },
            ],
        })
        expect(out).toEqual({
            outcome: "sent",
            signingRequestId: "sr-1",
            name: "NDA",
            invitationEmailSent: true,
            recipients: [{name: "Ada Lovelace", email: "ada@x.test", designation: "Signer", order: 1}],
        })
        // The signing link is the first signer's credential; it stays out of the model's context.
        expect(out).not.toHaveProperty("signingLink")
        expect(JSON.stringify(out)).not.toContain("/signing/")
    })

    it("returns the signing link only when includeSigningLink is true", async () => {
        const m = mockFetch({status: 200, json: templateSingle}, {status: 201, json: sentResponse})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch, includeSigningLink: true})
        const out = await run<Record<string, unknown>>(tools.sendTemplateForSignature, {
            templateId: "tpl-single",
            recipients: [ada],
        })
        expect(out).toMatchObject({outcome: "sent", signingLink: "https://app.firma.dev/signing/u1"})
    })

    it("includeSigningLink false keeps the link out", async () => {
        const m = mockFetch({status: 200, json: templateSingle}, {status: 201, json: sentResponse})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch, includeSigningLink: false})
        const out = await run<Record<string, unknown>>(tools.sendTemplateForSignature, {
            templateId: "tpl-single",
            recipients: [ada],
        })
        expect(out).not.toHaveProperty("signingLink")
    })

    it("names the request after the template when no name is given", async () => {
        const m = mockFetch({status: 200, json: templateSingle}, {status: 201, json: sentResponse})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await run(tools.sendTemplateForSignature, {templateId: "tpl-single", recipients: [ada]})
        expect(m.calls[1]!.body).toMatchObject({name: "NDA"})
        expect(m.calls[1]!.body).not.toHaveProperty("expiration_hours")
    })

    it("reports invitationEmailSent false when Firma sent no invitation", async () => {
        const m = mockFetch(
            {status: 200, json: templateSingle},
            {status: 201, json: {...sentResponse, settings: {send_signing_email: false}}}
        )
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<{invitationEmailSent: boolean}>(tools.sendTemplateForSignature, {
            templateId: "tpl-single",
            recipients: [ada],
        })
        expect(out.invitationEmailSent).toBe(false)
    })

    it("refuses a multi-role template that is not fully covered, without sending", async () => {
        const m = mockFetch({status: 200, json: templateI9})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<Record<string, unknown>>(tools.sendTemplateForSignature, {
            templateId: templateI9.id,
            recipients: [ada],
        })
        expect(m.calls).toHaveLength(1)
        expect(out).toEqual({
            outcome: "not_sent",
            errorCode: "RECIPIENTS_DO_NOT_MATCH_TEMPLATE",
            message: expect.stringContaining("2 signing roles"),
        })
    })

    it("covers every role of a multi-role template", async () => {
        const m = mockFetch({status: 200, json: templateI9}, {status: 201, json: sentResponse})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        await run(tools.sendTemplateForSignature, {
            templateId: templateI9.id,
            recipients: [ada, {firstName: "Bob", email: "bob@x.test", templateUserId: "tu-1"}],
        })
        const body = m.calls[1]!.body as {recipients: Array<Record<string, unknown>>}
        expect(body.recipients.map((r) => [r.email, r.template_user_id, r.designation, r.order])).toEqual([
            ["ada@x.test", "tu-2", "Approver", 2],
            ["bob@x.test", "tu-1", "Signer", 1],
        ])
    })

    describe("a template with two roles at the same order (the handler needs template_user_id on every actor)", () => {
        const userIds = templateDupOrder.recipients
            .filter((r) => r.designation !== "CC")
            .map((r) => r.id)
            .sort()
        const people = [
            {firstName: "Ada", email: "ada@x.test"},
            {firstName: "Bob", email: "bob@x.test"},
        ]

        it.each([
            ["no templateUserId given", people],
            ["one templateUserId given", [people[0]!, {...people[1]!, templateUserId: "tu-dup-a"}]],
            [
                "both templateUserIds given",
                [
                    {...people[0]!, templateUserId: "tu-dup-b"},
                    {...people[1]!, templateUserId: "tu-dup-a"},
                ],
            ],
        ])("%s: every POSTed recipient names a distinct template user", async (_label, recipients) => {
            const m = mockFetch({status: 200, json: templateDupOrder}, {status: 201, json: sentResponse})
            const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
            const out = await run<{outcome: string}>(tools.sendTemplateForSignature, {
                templateId: templateDupOrder.id,
                recipients,
            })
            expect(out.outcome).toBe("sent")
            const body = m.calls[1]!.body as {recipients: Array<Record<string, unknown>>}
            expect(body.recipients).toHaveLength(userIds.length)
            for (const recipient of body.recipients) {
                expect(typeof recipient.template_user_id).toBe("string")
                expect(recipient).toMatchObject({designation: "Signer", order: 1})
            }
            // The multiset of ids equals the template's non-CC user ids: each used once, the CC never.
            expect(body.recipients.map((r) => r.template_user_id as string).sort()).toEqual(userIds)
        })

        it("keeps a named role on the recipient who named it", async () => {
            const m = mockFetch({status: 200, json: templateDupOrder}, {status: 201, json: sentResponse})
            const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
            await run(tools.sendTemplateForSignature, {
                templateId: templateDupOrder.id,
                recipients: [people[0]!, {...people[1]!, templateUserId: "tu-dup-a"}],
            })
            const body = m.calls[1]!.body as {recipients: Array<Record<string, unknown>>}
            expect(body.recipients.map((r) => [r.email, r.template_user_id])).toEqual([
                ["ada@x.test", "tu-dup-b"],
                ["bob@x.test", "tu-dup-a"],
            ])
        })

        it("refuses a templateUserId that names the CC row, without sending", async () => {
            const m = mockFetch({status: 200, json: templateDupOrder})
            const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
            const out = await run(tools.sendTemplateForSignature, {
                templateId: templateDupOrder.id,
                recipients: [{...people[0]!, templateUserId: "tu-dup-cc"}, people[1]!],
            })
            expect(out).toEqual({
                outcome: "not_sent",
                errorCode: "RECIPIENTS_DO_NOT_MATCH_TEMPLATE",
                message: expect.stringContaining('"tu-dup-cc" is not a signing role'),
            })
            expect(m.calls).toHaveLength(1)
        })
    })

    it("a template read failure is not_sent and makes no send call", async () => {
        const m = mockFetch({status: 404, json: {error: "Template not found", code: "NOT_FOUND"}})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.sendTemplateForSignature, {templateId: "x", recipients: [ada]})
        expect(out).toEqual({
            outcome: "not_sent",
            errorCode: "NOT_FOUND",
            message: expect.stringContaining("Template not found"),
        })
        expect(m.calls).toHaveLength(1)
    })

    it("a template read network failure is not_sent (nothing was sent yet)", async () => {
        const m = mockFetch({throws: new TypeError("fetch failed")})
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<{outcome: string}>(tools.sendTemplateForSignature, {
            templateId: "x",
            recipients: [ada],
        })
        expect(out.outcome).toBe("not_sent")
    })

    it("a definite refusal (400) is not_sent with Firma's code", async () => {
        const m = mockFetch(
            {status: 200, json: templateSingle},
            {status: 400, json: {error: "Recipient email is invalid", code: "VALIDATION_ERROR"}}
        )
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.sendTemplateForSignature, {templateId: "tpl-single", recipients: [ada]})
        expect(out).toEqual({
            outcome: "not_sent",
            errorCode: "VALIDATION_ERROR",
            message: expect.stringContaining("Recipient email is invalid"),
        })
        expect(m.calls).toHaveLength(2)
    })

    it.each([
        ["502 PROXY_ERROR", {status: 502, json: {error: "Upstream failed", code: "PROXY_ERROR"}}],
        ["504 without a body", {status: 504, text: ""}],
        ["500 with Firma's body", {status: 500, json: {error: "Internal error", code: "INTERNAL"}}],
        ["546", {status: 546, text: "worker limit"}],
        ["an unreadable 201", {status: 201, text: "not json"}],
        ["a network error", {throws: new TypeError("socket hang up")}],
    ] as const)("%s may have been sent, is never retried", async (_label, reply) => {
        const m = mockFetch({status: 200, json: templateSingle}, reply)
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run<Record<string, unknown>>(tools.sendTemplateForSignature, {
            templateId: "tpl-single",
            recipients: [ada],
        })
        expect(out).toMatchObject({outcome: "may_have_been_sent", signingRequestId: null})
        expect(out.message).toMatch(/may have been created and sent/)
        expect(m.calls).toHaveLength(2)
        expect(m.remaining()).toBe(0)
    })

    it("409 ALREADY_SENT recovers the request it names instead of sending again", async () => {
        const m = mockFetch(
            {status: 200, json: templateSingle},
            {
                status: 409,
                json: {error: "Already sent", code: "ALREADY_SENT", signing_request_id: "sr-7"},
            },
            {
                status: 200,
                json: {id: "sr-7", name: "Earlier NDA", status: {sent: true, finished: true}},
            }
        )
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.sendTemplateForSignature, {templateId: "tpl-single", recipients: [ada]})
        expect(m.calls.map((c) => [c.method, c.url.pathname.split("/").slice(-2).join("/")])).toEqual([
            ["GET", "templates/tpl-single"],
            ["POST", "signing-requests/create-and-send"],
            ["GET", "signing-requests/sr-7"],
        ])
        expect(out).toEqual({
            outcome: "already_sent",
            signingRequestId: "sr-7",
            name: "Earlier NDA",
            status: "finished",
            message: expect.stringContaining("sr-7"),
        })
    })

    it("409 ALREADY_SENT still reports the request when the recovery read fails", async () => {
        const m = mockFetch(
            {status: 200, json: templateSingle},
            {status: 409, json: {error: "x", code: "ALREADY_SENT", signing_request_id: "sr-7"}},
            {throws: new TypeError("fetch failed")}
        )
        const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
        const out = await run(tools.sendTemplateForSignature, {templateId: "tpl-single", recipients: [ada]})
        expect(out).toMatchObject({outcome: "already_sent", signingRequestId: "sr-7", name: null, status: "sent"})
    })

    it.each(["SEND_EFFECTS_EXIST", "SEND_IN_PROGRESS"])(
        "409 %s reports the kept request as may_have_been_sent",
        async (code) => {
            const m = mockFetch(
                {status: 200, json: templateSingle},
                {status: 409, json: {error: "x", code, signing_request_id: "sr-8"}}
            )
            const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
            const out = await run(tools.sendTemplateForSignature, {
                templateId: "tpl-single",
                recipients: [ada],
            })
            expect(out).toMatchObject({
                outcome: "may_have_been_sent",
                signingRequestId: "sr-8",
                errorCode: code,
            })
            expect(m.calls).toHaveLength(2)
        }
    )
})
