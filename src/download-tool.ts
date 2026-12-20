import {tool} from "ai"
import {z} from "zod"
import {FirmaApiError, segment, type FirmaClient} from "./client.js"
import {DownloadSchema, parseOrThrow} from "./schemas.js"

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

/** The read-only downloadSignedDocument tool (GET /signing-requests/{id}/download). */
export function createDownloadTool(client: FirmaClient) {
    return tool({
        description:
            "Returns a temporary pre-signed URL for the PDF of a sent Firma e-signature signing " +
            "request, with its expiry time. For a finished e-signature signing request it is the " +
            "final signed PDF with the completion certificate; for an unfinished one (in progress, cancelled, declined or " +
            "expired) it is a partial snapshot (isPartial true). available is false when no " +
            "document exists yet: the request was never sent, or it just finished and the " +
            "certificate is still being generated (retryAfterSeconds, when Firma gives one).",
        inputSchema: z.object({
            signingRequestId: z.string().trim().min(1).describe("The signing request id (UUID)."),
        }),
        execute: async ({signingRequestId}, {abortSignal}): Promise<DownloadResult> => {
            let body: unknown
            try {
                body = await client.request({
                    method: "GET",
                    path: `/signing-requests/${segment(signingRequestId)}/download`,
                    abortSignal,
                })
            } catch (error) {
                if (error instanceof FirmaApiError && (error.status === 409 || error.status === 503)) {
                    // Firma's code comes first when the body has one (its error is then readable
                    // text); otherwise error holds a short code (no_document_available).
                    const reason = error.firmaCode ?? error.firmaError ?? error.code
                    const message =
                        error.firmaMessage ??
                        (error.firmaCode ? error.firmaError : null) ??
                        (error.status === 503
                            ? "The document is still being generated."
                            : "No document is available for this signing request yet.")
                    return {available: false, reason, message, retryAfterSeconds: error.retryAfterSeconds}
                }
                throw error
            }
            const parsed = parseOrThrow(DownloadSchema, body)
            return {
                available: true,
                status: parsed.status,
                isPartial: parsed.is_partial,
                downloadUrl: parsed.download_url,
                generatedAt: parsed.generated_at ?? null,
                expiresAt: parsed.expires_at,
            }
        },
    })
}
