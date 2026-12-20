import {z} from "zod"
import {FirmaApiError} from "./client.js"

// Response shapes (Firma API 01.46.01). Only the fields the tools return are read; the rest are
// ignored (zod strips unknown keys), so additive API changes do not break parsing and fields the
// package does not use, such as the notary fields, never reach tool output.

export const PaginationSchema = z.object({
    current_page: z.number(),
    page_size: z.number(),
    total_count: z.number(),
    total_pages: z.number(),
})

export const TemplateRecipientSchema = z.object({
    id: z.string(),
    name: z.string().nullish(),
    first_name: z.string().nullish(),
    last_name: z.string().nullish(),
    email: z.string().nullish(),
    designation: z.string().nullish(),
    order: z.number().nullish(),
})

export const TemplateSchema = z.object({
    id: z.string(),
    name: z.string(),
    created_date: z.string().nullish(),
    page_count: z.number().nullish(),
    expiration_hours: z.number().nullish(),
    recipients: z.array(TemplateRecipientSchema).nullish(),
    fields: z.array(z.unknown()).nullish(),
})

export const TemplateListSchema = z.object({
    results: z.array(TemplateSchema),
    pagination: PaginationSchema.nullish(),
})

export const SigningRequestRowSchema = z.object({
    id: z.string(),
    name: z.string().nullish(),
    status: z.string().nullish(),
    template_id: z.string().nullish(),
    created_date: z.string().nullish(),
    sent_date: z.string().nullish(),
    finished_date: z.string().nullish(),
    expires_at: z.string().nullish(),
    recipients: z
        .array(
            z.object({
                name: z.string().nullish(),
                email: z.string().nullish(),
                designation: z.string().nullish(),
                order: z.number().nullish(),
                finished_date: z.string().nullish(),
            })
        )
        .nullish(),
})

export const SigningRequestListSchema = z.object({
    results: z.array(SigningRequestRowSchema),
    pagination: PaginationSchema.nullish(),
})

export const StatusFlagsSchema = z.object({
    sent: z.boolean().nullish(),
    finished: z.boolean().nullish(),
    declined: z.boolean().nullish(),
    cancelled: z.boolean().nullish(),
    expired: z.boolean().nullish(),
})

export const SigningRequestDetailSchema = z.object({
    id: z.string(),
    name: z.string().nullish(),
    expires_at: z.string().nullish(),
    status: StatusFlagsSchema.nullish(),
    timestamps: z
        .object({
            created_on: z.string().nullish(),
            sent_on: z.string().nullish(),
            finished_on: z.string().nullish(),
            cancelled_on: z.string().nullish(),
            declined_on: z.string().nullish(),
        })
        .nullish(),
    certificate: z.object({generated: z.boolean().nullish()}).nullish(),
})

/** GET /signing-requests/status (SigningRequestStatusBatch). */
export const SigningRequestStatusBatchSchema = z.object({
    results: z.array(
        z.object({
            id: z.string(),
            status: z.string(),
            sent_on: z.string().nullish(),
            finished_on: z.string().nullish(),
            cancelled_on: z.string().nullish(),
            declined_on: z.string().nullish(),
            expires_at: z.string().nullish(),
            certificate_ready: z.boolean().nullish(),
            recipients: z
                .array(
                    z.object({
                        designation: z.string().nullish(),
                        order: z.number().nullish(),
                        status: z.string(),
                    })
                )
                .nullish(),
            seals: z
                .array(
                    z.object({
                        order: z.number().nullish(),
                        status: z.string(),
                    })
                )
                .nullish(),
        })
    ),
    not_found: z.array(z.string()).nullish(),
})

export const SigningRequestUsersSchema = z.object({
    results: z.array(
        z.object({
            name: z.string().nullish(),
            email: z.string().nullish(),
            designation: z.string().nullish(),
            order: z.number().nullish(),
            finished_on: z.string().nullish(),
            declined_on: z.string().nullish(),
        })
    ),
})

export const DownloadSchema = z.object({
    status: z.string(),
    is_partial: z.boolean(),
    download_url: z.string(),
    generated_at: z.string().nullish(),
    expires_at: z.string(),
})

export const CancelSchema = z.object({
    signing_request_id: z.string(),
    cancelled_on: z.string().nullish(),
    emails_sent: z.number().nullish(),
})

export const CreateAndSendResponseSchema = z.object({
    id: z.string(),
    name: z.string().nullish(),
    settings: z.object({send_signing_email: z.boolean().nullish()}).nullish(),
    first_signer: z.object({signing_link: z.string().nullish()}).nullish(),
    recipients: z
        .array(
            z.object({
                name: z.string().nullish(),
                email: z.string().nullish(),
                designation: z.string().nullish(),
                order: z.number().nullish(),
            })
        )
        .nullish(),
})

export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
    const result = schema.safeParse(value)
    if (!result.success) {
        throw new FirmaApiError({
            status: 200,
            code: "INVALID_RESPONSE",
            message: "The Firma API returned a response in an unexpected shape.",
        })
    }
    return result.data
}
