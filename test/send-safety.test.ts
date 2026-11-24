import {describe, expect, it} from "vitest"
import {
    FirmaApiError,
    classifyCreateAndSendFailure,
    planTemplateRecipients,
    templateUsers,
} from "../src/index.js"

function apiError(status: number, code: string, hasFirmaBody: boolean, signingRequestId?: string) {
    return new FirmaApiError({
        status,
        code,
        message: `Firma API error ${status} (${code})`,
        hasFirmaBody,
        signingRequestId: signingRequestId ?? null,
    })
}

describe("classifyCreateAndSendFailure", () => {
    // Rule 1 (send-safety-rules.md): only 4xx (except the 409s), 429 and the two named 503 codes
    // with Firma's body prove nothing was created.
    it.each([400, 401, 402, 403, 404, 405, 413, 422, 429])(
        "%i with a Firma body is not-created",
        (status) => {
            expect(classifyCreateAndSendFailure(apiError(status, "X", true))).toEqual({
                kind: "not-created",
            })
        }
    )

    it.each([400, 404, 422, 429])("%i without a Firma body is still not-created", (status) => {
        expect(classifyCreateAndSendFailure(apiError(status, `HTTP_${status}`, false))).toEqual({
            kind: "not-created",
        })
    })

    it.each(["ANCHOR_DISABLED_EDGE", "SEALS_DISABLED"])(
        "503 %s with a Firma body is not-created",
        (code) => {
            expect(classifyCreateAndSendFailure(apiError(503, code, true))).toEqual({
                kind: "not-created",
            })
        }
    )

    it.each([
        [503, "ANCHOR_DISABLED_EDGE", false],
        [503, "SEALS_DISABLED", false],
        [503, "SOMETHING_ELSE", true],
        [500, "INTERNAL", true],
        [500, "HTTP_500", false],
        [502, "PROXY_ERROR", true],
        [502, "HTTP_502", false],
        [504, "HTTP_504", false],
        [546, "HTTP_546", false],
    ] as const)("%i %s (firma body %s) is unknown", (status, code, body) => {
        expect(classifyCreateAndSendFailure(apiError(status, code, body))).toEqual({
            kind: "unknown",
        })
    })

    it("a network error is unknown", () => {
        const error = new FirmaApiError({status: 0, code: "NETWORK_ERROR", message: "x"})
        expect(classifyCreateAndSendFailure(error)).toEqual({kind: "unknown"})
    })

    it("an unreadable 2xx is unknown", () => {
        const error = new FirmaApiError({status: 201, code: "INVALID_RESPONSE", message: "x"})
        expect(classifyCreateAndSendFailure(error)).toEqual({kind: "unknown"})
    })

    it("a non-Firma error is unknown", () => {
        expect(classifyCreateAndSendFailure(new Error("boom"))).toEqual({kind: "unknown"})
    })

    it("input refused before any call is not-created", () => {
        const error = new FirmaApiError({status: 0, code: "INVALID_INPUT", message: "x"})
        expect(classifyCreateAndSendFailure(error)).toEqual({kind: "not-created"})
    })

    // Rule 2: the 409s that carry the request they kept.
    it("409 ALREADY_SENT with an id is already-sent", () => {
        expect(classifyCreateAndSendFailure(apiError(409, "ALREADY_SENT", true, "sr-9"))).toEqual(
            {kind: "already-sent", signingRequestId: "sr-9"}
        )
    })

    it("409 SEND_EFFECTS_EXIST with an id is kept", () => {
        expect(
            classifyCreateAndSendFailure(apiError(409, "SEND_EFFECTS_EXIST", true, "sr-9"))
        ).toEqual({kind: "kept", signingRequestId: "sr-9"})
    })

    it("409 SEND_IN_PROGRESS is kept with or without an id", () => {
        expect(
            classifyCreateAndSendFailure(apiError(409, "SEND_IN_PROGRESS", true, "sr-9"))
        ).toEqual({kind: "kept", signingRequestId: "sr-9"})
        expect(classifyCreateAndSendFailure(apiError(409, "SEND_IN_PROGRESS", true))).toEqual({
            kind: "kept",
            signingRequestId: null,
        })
    })

    it("409 ALREADY_SENT or SEND_EFFECTS_EXIST without an id is unknown, never not-created", () => {
        expect(classifyCreateAndSendFailure(apiError(409, "ALREADY_SENT", true))).toEqual({
            kind: "unknown",
        })
        expect(classifyCreateAndSendFailure(apiError(409, "SEND_EFFECTS_EXIST", true))).toEqual({
            kind: "unknown",
        })
    })

    it("any other 409 is not-created", () => {
        expect(classifyCreateAndSendFailure(apiError(409, "CONFLICT", true))).toEqual({
            kind: "not-created",
        })
    })
})

describe("templateUsers", () => {
    it("drops CC rows and sorts by order; missing designation/order read as Signer at 1", () => {
        expect(
            templateUsers([
                {id: "b", designation: "Approver", order: 2},
                {id: "cc", designation: "cc", order: 0},
                {id: "a", designation: null, order: null},
            ])
        ).toEqual([
            {id: "a", designation: "Signer", order: 1},
            {id: "b", designation: "Approver", order: 2},
        ])
        expect(templateUsers(undefined)).toEqual([])
    })
})

describe("planTemplateRecipients", () => {
    const users = [
        {id: "tu-1", designation: "Signer", order: 1},
        {id: "tu-2", designation: "Approver", order: 2},
    ]
    const ada = {firstName: "Ada", lastName: "Lovelace", email: "ada@x.test"}
    const bob = {firstName: "Bob", email: "bob@x.test"}

    it("fills roles in signing order when no templateUserId is given", () => {
        expect(planTemplateRecipients(users, [ada, bob])).toEqual({
            ok: true,
            recipients: [
                {
                    template_user_id: "tu-1",
                    first_name: "Ada",
                    last_name: "Lovelace",
                    email: "ada@x.test",
                    designation: "Signer",
                    order: 1,
                },
                {
                    template_user_id: "tu-2",
                    first_name: "Bob",
                    email: "bob@x.test",
                    designation: "Approver",
                    order: 2,
                },
            ],
        })
    })

    it("honours templateUserId and fills the remaining roles in order", () => {
        const plan = planTemplateRecipients(users, [{...ada, templateUserId: "tu-2"}, bob])
        expect(plan.ok && plan.recipients.map((r) => [r.email, r.template_user_id])).toEqual([
            ["ada@x.test", "tu-2"],
            ["bob@x.test", "tu-1"],
        ])
    })

    it("refuses fewer recipients than roles", () => {
        const plan = planTemplateRecipients(users, [ada])
        expect(plan.ok).toBe(false)
        expect(!plan.ok && plan.message).toContain("2 signing roles")
        expect(!plan.ok && plan.message).toContain("Signer (order 1)")
        expect(!plan.ok && plan.message).toContain("Approver (order 2)")
    })

    it("refuses more recipients than roles", () => {
        expect(planTemplateRecipients(users, [ada, bob, {...bob, email: "c@x.test"}]).ok).toBe(
            false
        )
    })

    it("refuses an unknown templateUserId", () => {
        const plan = planTemplateRecipients(users, [{...ada, templateUserId: "nope"}, bob])
        expect(plan.ok).toBe(false)
        expect(!plan.ok && plan.message).toContain("nope")
    })

    it("refuses the same templateUserId twice", () => {
        const plan = planTemplateRecipients(users, [
            {...ada, templateUserId: "tu-1"},
            {...bob, templateUserId: "tu-1"},
        ])
        expect(plan.ok).toBe(false)
    })

    it("a template with no roles takes exactly one recipient as the Signer at order 1", () => {
        expect(planTemplateRecipients([], [ada])).toEqual({
            ok: true,
            recipients: [
                {
                    first_name: "Ada",
                    last_name: "Lovelace",
                    email: "ada@x.test",
                    designation: "Signer",
                    order: 1,
                },
            ],
        })
        expect(planTemplateRecipients([], [ada, bob]).ok).toBe(false)
        expect(planTemplateRecipients([], [{...ada, templateUserId: "tu-1"}]).ok).toBe(false)
    })

    it("trims names and emails and drops a blank last name", () => {
        const plan = planTemplateRecipients(
            [users[0]!],
            [{firstName: "  Ada ", lastName: "  ", email: " ada@x.test "}]
        )
        expect(plan.ok && plan.recipients[0]).toEqual({
            template_user_id: "tu-1",
            first_name: "Ada",
            email: "ada@x.test",
            designation: "Signer",
            order: 1,
        })
    })
})
