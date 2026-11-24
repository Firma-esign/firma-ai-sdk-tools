import {tool} from "ai"
import {z} from "zod"
import {FirmaApiError, FirmaClient, segment, type FirmaClientOptions} from "./client.js"
import {
    CancelSchema,
    CreateAndSendResponseSchema,
    DownloadSchema,
    PaginationSchema,
    SigningRequestDetailSchema,
    SigningRequestListSchema,
    SigningRequestRowSchema,
    SigningRequestUsersSchema,
    StatusFlagsSchema,
    TemplateListSchema,
    TemplateRecipientSchema,
    TemplateSchema,
    parseOrThrow,
} from "./schemas.js"
import {
    classifyCreateAndSendFailure,
    planTemplateRecipients,
    templateUsers,
} from "./send-safety.js"

export interface FirmaToolsOptions extends FirmaClientOptions {
    /**
     * Marks the tools that send or cancel signing requests as needing approval
     * (`needsApproval: true`), so the AI SDK asks before running them. Defaults to true.
     * A `toolApproval` setting on `generateText` / `streamText` takes precedence.
     */
    requireApproval?: boolean
    /**
     * Adds the first signer's `signingLink` to a `sent` result. Defaults to false.
     *
     * The link is a credential: anyone who has it can open the signing page as that signer
     * (unless the request requires a one-time code). With this on, the link enters the model's
     * context, the provider's logs and the chat transcript. Turn it on only for embedded-signing
     * apps that hand the link to the signer themselves.
     */
    includeSigningLink?: boolean
}

/**
 * Approval settings for the tools that send or cancel signing requests, in the shape of the
 * `toolApproval` option of `generateText` / `streamText`.
 */
export const firmaToolApproval = {
    sendTemplateForSignature: "user-approval",
    cancelSigningRequest: "user-approval",
} as const

const MAX_NAME_LENGTH = 255

function pagination(value: z.infer<typeof PaginationSchema> | null | undefined) {
    if (!value) return null
    return {
        page: value.current_page,
        pageSize: value.page_size,
        totalCount: value.total_count,
        totalPages: value.total_pages,
    }
}

function roles(template: z.infer<typeof TemplateSchema>) {
    return templateUsers(template.recipients).map((user) => ({
        templateUserId: user.id,
        designation: user.designation,
        order: user.order,
    }))
}

function ccRows(template: z.infer<typeof TemplateSchema>) {
    return (template.recipients ?? []).filter(
        (recipient) => (recipient.designation ?? "").toUpperCase() === "CC"
    )
}

function personName(row: {
    name?: string | null
    first_name?: string | null
    last_name?: string | null
}): string | null {
    if (row.name) return row.name
    const joined = [row.first_name, row.last_name].filter(Boolean).join(" ")
    return joined || null
}

/**
 * One status word from the detail endpoint's flags, in the list endpoint's vocabulary and
 * precedence (`labelOf` in the API's signing-requests-list-status.ts): cancelled, declined,
 * finished, expired, then in_progress or not_sent. So a row carrying two markers reads the same
 * in getSigningRequest and listSigningRequests. The detail flags carry no deleted marker.
 */
function deriveStatus(flags: z.infer<typeof StatusFlagsSchema> | null | undefined): string {
    if (flags?.cancelled) return "cancelled"
    if (flags?.declined) return "declined"
    if (flags?.finished) return "finished"
    if (flags?.expired) return "expired"
    if (flags?.sent) return "in_progress"
    return "not_sent"
}

const idSchema = (what: string) => z.string().trim().min(1).describe(`The ${what} id (UUID).`)

const pageSchema = z.number().int().min(1).optional().describe("Page number, starting at 1. Default 1.")
const pageSizeSchema = z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Results per page, 1 to 200. Default 20.")

export type SendTemplateResult =
    | {
          outcome: "sent"
          signingRequestId: string
          name: string | null
          /** Present only with `includeSigningLink: true`. A signing credential; see that option. */
          signingLink?: string | null
          invitationEmailSent: boolean
          recipients: Array<{
              name: string | null
              email: string | null
              designation: string | null
              order: number | null
          }>
      }
    | {
          outcome: "already_sent"
          signingRequestId: string
          name: string | null
          status: string
          message: string
      }
    | {
          outcome: "may_have_been_sent"
          signingRequestId: string | null
          errorCode: string
          message: string
      }
    | {outcome: "not_sent"; errorCode: string; message: string}

export type DownloadResult =
    | {
          available: true
          status: string
          isPartial: boolean
          downloadUrl: string
          generatedAt: string | null
          expiresAt: string
      }
    | {available: false; reason: string; message: string; retryAfterSeconds: number | null}

function errorCodeOf(error: unknown): string {
    return error instanceof FirmaApiError ? error.code : "UNEXPECTED_ERROR"
}

function errorMessageOf(error: unknown): string {
    return error instanceof Error ? error.message : "Unexpected error."
}

/**
 * Creates the Firma tools for the Vercel AI SDK.
 *
 * Read tools: listTemplates, getTemplate, listSigningRequests, getSigningRequest,
 * downloadSignedDocument. Write tools (marked as needing approval unless `requireApproval` is
 * false): sendTemplateForSignature, cancelSigningRequest.
 */
export function firmaTools(options: FirmaToolsOptions = {}) {
    const client = new FirmaClient(options)
    const approval = options.requireApproval === false ? {} : {needsApproval: true as const}
    const includeSigningLink = options.includeSigningLink === true

    async function fetchTemplate(templateId: string, abortSignal?: AbortSignal) {
        const body = await client.request({
            method: "GET",
            path: `/templates/${segment(templateId)}`,
            abortSignal,
        })
        return parseOrThrow(TemplateSchema, body)
    }

    const listTemplates = tool({
        description:
            "Lists the Firma document templates in the workspace of the API key, with each " +
            "template's signing roles (template user id, Signer or Approver, signing order) and " +
            "number of CC recipients. Results are paginated.",
        inputSchema: z.object({
            name: z.string().optional().describe("Matches templates whose name contains this text."),
            sortBy: z
                .enum(["name", "created_on", "last_changed_on"])
                .optional()
                .describe("Sort field. Default created_on."),
            sortOrder: z.enum(["asc", "desc"]).optional().describe("Sort direction. Default desc."),
            page: pageSchema,
            pageSize: pageSizeSchema,
        }),
        execute: async (input, {abortSignal}) => {
            const name = input.name?.trim()
            const body = await client.request({
                method: "GET",
                path: "/templates",
                query: {
                    ...(name ? {name} : {}),
                    page: input.page ?? 1,
                    page_size: input.pageSize ?? 20,
                    sort_by: input.sortBy ?? "created_on",
                    sort_order: input.sortOrder ?? "desc",
                },
                abortSignal,
            })
            const parsed = parseOrThrow(TemplateListSchema, body)
            return {
                templates: parsed.results.map((template) => ({
                    id: template.id,
                    name: template.name,
                    createdDate: template.created_date ?? null,
                    roles: roles(template),
                    ccRecipients: ccRows(template).length,
                })),
                pagination: pagination(parsed.pagination),
            }
        },
    })

    const getTemplate = tool({
        description:
            "Returns one Firma template: name, page count, default expiration in hours, number " +
            "of fields, its signing roles (template user id, Signer or Approver, signing order) " +
            "and its CC recipients. A signing request sent from the template needs one " +
            "recipient per signing role.",
        inputSchema: z.object({templateId: idSchema("template")}),
        execute: async ({templateId}, {abortSignal}) => {
            const template = await fetchTemplate(templateId, abortSignal)
            return {
                id: template.id,
                name: template.name,
                createdDate: template.created_date ?? null,
                pageCount: template.page_count ?? null,
                expirationHours: template.expiration_hours ?? null,
                fieldCount: template.fields?.length ?? 0,
                roles: roles(template),
                ccRecipients: ccRows(template).map((row) => ({
                    email: row.email ?? null,
                    name: personName(row),
                })),
            }
        },
    })

    const listSigningRequests = tool({
        description:
            "Lists Firma signing requests in the workspace of the API key, filtered by status, " +
            "name, signer email or name, and creation date, with each request's recipients and " +
            "their completion dates. Deleted requests are left out unless the status filter is " +
            "deleted. Results are paginated.",
        inputSchema: z.object({
            status: z
                .enum([
                    "not_sent",
                    "in_progress",
                    "finished",
                    "cancelled",
                    "declined",
                    "deleted",
                    "expired",
                ])
                .optional()
                .describe("Only requests in this status."),
            name: z.string().optional().describe("Matches requests whose name contains this text."),
            signerEmail: z.string().optional().describe("Only requests with a signer at this email address."),
            signerName: z.string().optional().describe("Only requests with a signer whose name contains this text."),
            createdAfter: z.string().optional().describe("ISO 8601 date-time; only requests created after it."),
            createdBefore: z.string().optional().describe("ISO 8601 date-time; only requests created before it."),
            sortBy: z
                .enum(["name", "created_on", "expiration_hours", "sent_on", "finished_on"])
                .optional()
                .describe("Sort field. Default created_on."),
            sortOrder: z.enum(["asc", "desc"]).optional().describe("Sort direction. Default desc."),
            page: pageSchema,
            pageSize: pageSizeSchema,
        }),
        execute: async (input, {abortSignal}) => {
            const text = (value: string | undefined) => {
                const trimmed = value?.trim()
                return trimmed ? trimmed : undefined
            }
            const body = await client.request({
                method: "GET",
                path: "/signing-requests",
                query: {
                    status: input.status,
                    name: text(input.name),
                    signer_email: text(input.signerEmail),
                    signer_name: text(input.signerName),
                    created_after: text(input.createdAfter),
                    created_before: text(input.createdBefore),
                    sort_by: input.sortBy ?? "created_on",
                    sort_order: input.sortOrder ?? "desc",
                    page: input.page ?? 1,
                    page_size: input.pageSize ?? 20,
                    exclude_deleted: input.status === "deleted" ? undefined : true,
                },
                abortSignal,
            })
            const parsed = parseOrThrow(SigningRequestListSchema, body)
            return {
                signingRequests: parsed.results.map((row) => ({
                    id: row.id,
                    name: row.name ?? null,
                    status: row.status ?? null,
                    templateId: row.template_id ?? null,
                    createdDate: row.created_date ?? null,
                    sentDate: row.sent_date ?? null,
                    finishedDate: row.finished_date ?? null,
                    expiresAt: row.expires_at ?? null,
                    recipients: (row.recipients ?? []).map((recipient) => ({
                        name: recipient.name ?? null,
                        email: recipient.email ?? null,
                        designation: recipient.designation ?? null,
                        order: recipient.order ?? null,
                        finishedDate: recipient.finished_date ?? null,
                    })),
                })),
                pagination: pagination(parsed.pagination),
            }
        },
    })

    const getSigningRequest = tool({
        description:
            "Returns one Firma signing request: its status (not_sent, in_progress, finished, " +
            "declined, cancelled or expired), key dates, whether the completion certificate is " +
            "generated, and each recipient's role, signing order and finished or declined date. " +
            "recipients is null when the recipient list could not be read.",
        inputSchema: z.object({signingRequestId: idSchema("signing request")}),
        execute: async ({signingRequestId}, {abortSignal}) => {
            const path = `/signing-requests/${segment(signingRequestId)}`
            const detail = parseOrThrow(
                SigningRequestDetailSchema,
                await client.request({method: "GET", path, abortSignal})
            )
            let recipients: Array<{
                name: string | null
                email: string | null
                designation: string | null
                order: number | null
                finishedOn: string | null
                declinedOn: string | null
            }> | null = null
            try {
                const users = parseOrThrow(
                    SigningRequestUsersSchema,
                    await client.request({method: "GET", path: `${path}/users`, abortSignal})
                )
                recipients = users.results
                    .map((user) => ({
                        name: user.name ?? null,
                        email: user.email ?? null,
                        designation: user.designation ?? null,
                        order: user.order ?? null,
                        finishedOn: user.finished_on ?? null,
                        declinedOn: user.declined_on ?? null,
                    }))
                    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
            } catch (_error) {
                recipients = null
            }
            const timestamps = detail.timestamps
            return {
                id: detail.id,
                name: detail.name ?? null,
                status: deriveStatus(detail.status),
                createdOn: timestamps?.created_on ?? null,
                sentOn: timestamps?.sent_on ?? null,
                finishedOn: timestamps?.finished_on ?? null,
                cancelledOn: timestamps?.cancelled_on ?? null,
                declinedOn: timestamps?.declined_on ?? null,
                expiresAt: detail.expires_at ?? null,
                certificateGenerated: detail.certificate?.generated ?? false,
                recipients,
            }
        },
    })

    const downloadSignedDocument = tool({
        description:
            "Returns a temporary pre-signed URL for the PDF of a sent Firma signing request, with " +
            "its expiry time. For a finished request it is the final signed PDF with the " +
            "completion certificate; for an unfinished one (in progress, cancelled, declined or " +
            "expired) it is a partial snapshot (isPartial true). available is false when no " +
            "document exists yet: the request was never sent, or it just finished and the " +
            "certificate is still being generated (retryAfterSeconds, when Firma gives one).",
        inputSchema: z.object({signingRequestId: idSchema("signing request")}),
        execute: async ({signingRequestId}, {abortSignal}): Promise<DownloadResult> => {
            try {
                const body = await client.request({
                    method: "GET",
                    path: `/signing-requests/${segment(signingRequestId)}/download`,
                    abortSignal,
                })
                const parsed = parseOrThrow(DownloadSchema, body)
                return {
                    available: true,
                    status: parsed.status,
                    isPartial: parsed.is_partial,
                    downloadUrl: parsed.download_url,
                    generatedAt: parsed.generated_at ?? null,
                    expiresAt: parsed.expires_at,
                }
            } catch (error) {
                if (error instanceof FirmaApiError && (error.status === 409 || error.status === 503)) {
                    const reason = error.firmaError ?? error.code
                    const message =
                        error.firmaMessage ??
                        (error.status === 503
                            ? "The document is still being generated."
                            : "No document is available for this signing request yet.")
                    return {
                        available: false,
                        reason,
                        message,
                        retryAfterSeconds: error.retryAfterSeconds,
                    }
                }
                throw error
            }
        },
    })

    const cancelSigningRequest = tool({
        description:
            "Cancels a sent Firma signing request that is not finished, so its recipients can no " +
            "longer sign. Firma emails the recipients about the cancellation when the request's " +
            "cancellation email setting is on (notifySigners false turns it off). A " +
            "finished, declined or already cancelled request cannot be cancelled.",
        inputSchema: z.object({
            signingRequestId: idSchema("signing request"),
            reason: z
                .string()
                .max(500)
                .optional()
                .describe("Cancellation reason, up to 500 characters."),
            notifySigners: z
                .boolean()
                .optional()
                .describe(
                    "Whether Firma emails the recipients about the cancellation, when the request's " +
                        "cancellation email setting is on. Default true; false never emails."
                ),
        }),
        ...approval,
        execute: async ({signingRequestId, reason, notifySigners}, {abortSignal}) => {
            const trimmedReason = reason?.trim()
            const body = await client.request({
                method: "POST",
                path: `/signing-requests/${segment(signingRequestId)}/cancel`,
                body: {
                    ...(trimmedReason ? {reason: trimmedReason} : {}),
                    ...(notifySigners === undefined ? {} : {notify_signers: notifySigners}),
                },
                abortSignal,
            })
            const parsed = parseOrThrow(CancelSchema, body)
            return {
                cancelled: true as const,
                signingRequestId: parsed.signing_request_id,
                cancelledOn: parsed.cancelled_on ?? null,
                notificationEmailsSent: parsed.emails_sent ?? null,
            }
        },
    })

    const sendTemplateForSignature = tool({
        description:
            "Creates a Firma signing request from a template and sends it to the recipients " +
            "for signature in one step (POST /signing-requests/create-and-send). The template's " +
            "fields, settings and CC recipients are kept. Each recipient fills one of the " +
            "template's signing roles: the one named by templateUserId, otherwise the next free " +
            "role in signing order. Firma requires exactly one recipient per role. " +
            "The call is never repeated automatically. outcome is sent, not_sent (nothing was " +
            "created), already_sent (Firma reports an earlier send of this request), or " +
            "may_have_been_sent (Firma did not confirm the result; the request may exist and " +
            "may have been emailed, so a second send could duplicate it).",
        inputSchema: z.object({
            templateId: idSchema("template"),
            recipients: z
                .array(
                    z.object({
                        firstName: z.string().trim().min(1).describe("Recipient first name."),
                        lastName: z.string().optional().describe("Recipient last name."),
                        email: z.string().trim().email().describe("Recipient email address."),
                        templateUserId: z
                            .string()
                            .optional()
                            .describe(
                                "The template role this recipient fills (templateUserId from getTemplate or listTemplates)."
                            ),
                    })
                )
                .min(1)
                .describe("One recipient per signing role of the template."),
            name: z
                .string()
                .max(MAX_NAME_LENGTH)
                .optional()
                .describe("Name of the signing request. Defaults to the template name."),
            expirationHours: z
                .number()
                .int()
                .min(1)
                .optional()
                .describe("Hours until the request expires. Defaults to the template's setting."),
        }),
        ...approval,
        execute: async (input, {abortSignal}): Promise<SendTemplateResult> => {
            // Nothing is sent before the create-and-send call, so any failure up to it is not_sent.
            let template: z.infer<typeof TemplateSchema>
            try {
                template = await fetchTemplate(input.templateId, abortSignal)
            } catch (error) {
                return {
                    outcome: "not_sent",
                    errorCode: errorCodeOf(error),
                    message: `The template could not be read: ${errorMessageOf(error)}`,
                }
            }

            const plan = planTemplateRecipients(templateUsers(template.recipients), input.recipients)
            if (!plan.ok) {
                return {
                    outcome: "not_sent",
                    errorCode: "RECIPIENTS_DO_NOT_MATCH_TEMPLATE",
                    message: plan.message,
                }
            }

            const name = (input.name?.trim() || template.name).slice(0, MAX_NAME_LENGTH)
            const requestBody = {
                template_id: template.id,
                name,
                ...(input.expirationHours === undefined
                    ? {}
                    : {expiration_hours: input.expirationHours}),
                recipients: plan.recipients,
            }

            let sent: z.infer<typeof CreateAndSendResponseSchema>
            try {
                const body = await client.request({
                    method: "POST",
                    path: "/signing-requests/create-and-send",
                    body: requestBody,
                    abortSignal,
                })
                const parsed = CreateAndSendResponseSchema.safeParse(body)
                if (!parsed.success) {
                    throw new FirmaApiError({
                        status: 201,
                        code: "INVALID_RESPONSE",
                        message: "The Firma API answered the send with a response in an unexpected shape.",
                    })
                }
                sent = parsed.data
            } catch (error) {
                return describeSendFailure(error)
            }

            return {
                outcome: "sent",
                signingRequestId: sent.id,
                name: sent.name ?? null,
                ...(includeSigningLink ? {signingLink: sent.first_signer?.signing_link ?? null} : {}),
                invitationEmailSent: sent.settings?.send_signing_email !== false,
                recipients: (sent.recipients ?? []).map((recipient) => ({
                    name: recipient.name ?? null,
                    email: recipient.email ?? null,
                    designation: recipient.designation ?? null,
                    order: recipient.order ?? null,
                })),
            }
        },
    })

    async function describeSendFailure(error: unknown): Promise<SendTemplateResult> {
        const failure = classifyCreateAndSendFailure(error)
        const code = errorCodeOf(error)
        switch (failure.kind) {
            case "not-created":
                return {outcome: "not_sent", errorCode: code, message: errorMessageOf(error)}
            case "already-sent": {
                const recovered = await recoverRequest(failure.signingRequestId)
                return {
                    outcome: "already_sent",
                    signingRequestId: failure.signingRequestId,
                    name: recovered.name,
                    status: recovered.status,
                    message: `Firma reports this request was already sent as signing request ${failure.signingRequestId}; no new request was sent.`,
                }
            }
            case "kept":
                return {
                    outcome: "may_have_been_sent",
                    signingRequestId: failure.signingRequestId,
                    errorCode: code,
                    message:
                        `Firma kept the signing request${failure.signingRequestId ? ` ${failure.signingRequestId}` : ""} ` +
                        "from this send; it may have been created and sent. Sending again would create a second request.",
                }
            case "unknown":
                return {
                    outcome: "may_have_been_sent",
                    signingRequestId: null,
                    errorCode: code,
                    message:
                        `Firma did not confirm the result (${errorMessageOf(error)}). The signing request ` +
                        "may have been created and sent; listSigningRequests or the Firma dashboard shows " +
                        "whether it exists. Sending again could create a duplicate.",
                }
        }
    }

    /** Best-effort read of a request Firma named in a 409; it was sent either way. */
    async function recoverRequest(
        signingRequestId: string
    ): Promise<{name: string | null; status: string}> {
        try {
            const detail = parseOrThrow(
                SigningRequestDetailSchema,
                await client.request({
                    method: "GET",
                    path: `/signing-requests/${segment(signingRequestId)}`,
                })
            )
            const status = deriveStatus(detail.status)
            return {name: detail.name ?? null, status: status === "in_progress" || status === "not_sent" ? "sent" : status}
        } catch (_error) {
            return {name: null, status: "sent"}
        }
    }

    return {
        listTemplates,
        getTemplate,
        listSigningRequests,
        getSigningRequest,
        downloadSignedDocument,
        sendTemplateForSignature,
        cancelSigningRequest,
    }
}

export type FirmaTools = ReturnType<typeof firmaTools>
