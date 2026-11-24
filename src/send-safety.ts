import {FirmaApiError} from "./client.js"

/**
 * What a failed `POST /signing-requests/create-and-send` left behind (Firma API 01.45.00):
 *
 * - `not-created`: Firma answered and rolled back (any 4xx except the 409s below, 429, 503
 *   ANCHOR_DISABLED_EDGE or SEALS_DISABLED with Firma's `{error, code}` body), or the input was
 *   refused before any call. Sending again cannot duplicate anything.
 * - `already-sent`: 409 ALREADY_SENT with `signing_request_id`; that request was sent.
 * - `kept`: 409 SEND_EFFECTS_EXIST with `signing_request_id`, or SEND_IN_PROGRESS; the request
 *   exists and may be out. Sending again would create a second request.
 * - `unknown`: no usable answer (network error, aborted call, unreadable 2xx), a 5xx outside
 *   Firma's contract (502 PROXY_ERROR from the edge forwarder, 504, 546, any 5xx without Firma's
 *   body), and Firma's own 500 (its rollback can fail and keep the request). The request may have
 *   been sent.
 *
 * A 409 ALREADY_SENT or SEND_EFFECTS_EXIST without `signing_request_id` is also `unknown`. This is
 * a defensive choice for answers Firma does not currently give, not a description of Firma's
 * behavior: in the API's create/send-bridge.ts, ALREADY_SENT is always answered with the id
 * (`refusedWithId`), and an id-less SEND_EFFECTS_EXIST comes only from a send-step rejection after
 * the rollback answered `deleted`, so nothing would remain. It deliberately deviates from the
 * Attio reference, which reads such a 409 as not created. Keep it unless the API contract for
 * these codes is pinned down: the cost is one dashboard check, the alternative risks a second
 * send.
 */
export type CreateAndSendFailure =
    | {kind: "not-created"}
    | {kind: "already-sent"; signingRequestId: string}
    | {kind: "kept"; signingRequestId: string | null}
    | {kind: "unknown"}

const DEFINITE_503_CODES = new Set(["ANCHOR_DISABLED_EDGE", "SEALS_DISABLED"])
const REFUSED_BEFORE_CALL = new Set(["INVALID_INPUT", "MISSING_API_KEY"])

export function classifyCreateAndSendFailure(error: unknown): CreateAndSendFailure {
    if (!(error instanceof FirmaApiError)) return {kind: "unknown"}
    if (REFUSED_BEFORE_CALL.has(error.code)) return {kind: "not-created"}
    if (error.status === 0 || error.status < 400) return {kind: "unknown"}

    if (error.status === 409) {
        if (error.code === "ALREADY_SENT") {
            return error.signingRequestId
                ? {kind: "already-sent", signingRequestId: error.signingRequestId}
                : {kind: "unknown"}
        }
        if (error.code === "SEND_EFFECTS_EXIST") {
            return error.signingRequestId
                ? {kind: "kept", signingRequestId: error.signingRequestId}
                : {kind: "unknown"}
        }
        if (error.code === "SEND_IN_PROGRESS")
            return {kind: "kept", signingRequestId: error.signingRequestId}
        return {kind: "not-created"}
    }
    if (error.status < 500) return {kind: "not-created"}
    if (error.status === 503 && error.hasFirmaBody && DEFINITE_503_CODES.has(error.code))
        return {kind: "not-created"}
    return {kind: "unknown"}
}

/** A template user: a Signer or Approver role a recipient fills. CC rows are not users. */
export interface TemplateUser {
    id: string
    designation: string
    order: number
}

export interface TemplateRecipientRow {
    id: string
    designation?: string | null
    order?: number | null
}

/**
 * The template's Signer and Approver users by order, without CC rows. A user row with no
 * designation or order reads as a Signer at order 1.
 */
export function templateUsers(
    recipients: ReadonlyArray<TemplateRecipientRow> | null | undefined
): Array<TemplateUser> {
    return (recipients ?? [])
        .filter((recipient) => (recipient.designation ?? "").toUpperCase() !== "CC")
        .map(({id, designation, order}) => ({
            id,
            designation: designation ?? "Signer",
            order: order ?? 1,
        }))
        .sort((a, b) => a.order - b.order)
}

export interface RecipientInput {
    firstName: string
    lastName?: string | undefined
    email: string
    templateUserId?: string | undefined
}

export interface CreateAndSendRecipient {
    template_user_id?: string
    first_name: string
    last_name?: string
    email: string
    designation: string
    order: number
}

export type RecipientPlan =
    | {ok: true; recipients: Array<CreateAndSendRecipient>}
    | {ok: false; message: string}

function describeRoles(users: ReadonlyArray<TemplateUser>): string {
    return users.map((user) => `${user.designation} (order ${user.order}) with template user id ${user.id}`).join(", ")
}

function toBodyRecipient(
    input: RecipientInput,
    user: TemplateUser | null
): CreateAndSendRecipient {
    const lastName = input.lastName?.trim()
    return {
        ...(user ? {template_user_id: user.id} : {}),
        first_name: input.firstName.trim(),
        ...(lastName ? {last_name: lastName} : {}),
        email: input.email.trim(),
        designation: user?.designation ?? "Signer",
        order: user?.order ?? 1,
    }
}

/**
 * Maps recipients onto a template's roles for create-and-send. Firma needs a recipient for every
 * template user; each keeps the user's designation and order and is matched by
 * `template_user_id` (so duplicate-order rules never trip). Recipients that name a
 * `templateUserId` take that role; the rest fill the remaining roles in signing order. A template
 * with no users takes exactly one recipient, added as the Signer at order 1.
 */
export function planTemplateRecipients(
    users: ReadonlyArray<TemplateUser>,
    recipients: ReadonlyArray<RecipientInput>
): RecipientPlan {
    if (users.length === 0) {
        if (recipients.length !== 1) {
            return {
                ok: false,
                message: `This template has no signing roles, so it takes exactly one recipient (the Signer); ${recipients.length} were given.`,
            }
        }
        if (recipients[0]!.templateUserId) {
            return {
                ok: false,
                message: `This template has no signing roles; template user "${recipients[0]!.templateUserId}" does not exist on it.`,
            }
        }
        return {ok: true, recipients: [toBodyRecipient(recipients[0]!, null)]}
    }

    if (recipients.length !== users.length) {
        return {
            ok: false,
            message:
                `This template has ${users.length} signing role${users.length === 1 ? "" : "s"} ` +
                `(${describeRoles(users)}) and needs one recipient per role; ${recipients.length} ` +
                `${recipients.length === 1 ? "was" : "were"} given.`,
        }
    }

    const byId = new Map(users.map((user) => [user.id, user]))
    const assigned = new Map<number, TemplateUser>()
    const taken = new Set<string>()
    for (const [index, recipient] of recipients.entries()) {
        const wanted = recipient.templateUserId?.trim()
        if (!wanted) continue
        const user = byId.get(wanted)
        if (!user) {
            return {
                ok: false,
                message: `Template user "${wanted}" is not a signing role on this template. Roles: ${describeRoles(users)}.`,
            }
        }
        if (taken.has(wanted)) {
            return {ok: false, message: `Template user "${wanted}" is assigned to more than one recipient.`}
        }
        taken.add(wanted)
        assigned.set(index, user)
    }

    const free = users.filter((user) => !taken.has(user.id))
    const planned = recipients.map((recipient, index) => {
        const user = assigned.get(index) ?? free.shift()!
        return toBodyRecipient(recipient, user)
    })
    return {ok: true, recipients: planned}
}
