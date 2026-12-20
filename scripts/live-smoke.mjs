// Live smoke test against the Firma API, using the built package (run `npm run build` first).
//
// Reads the API key from FIRMA_API_KEY only; never prints it. Exercises the read tools (including
// the batch status read), the send tool's pre-flight refusal (which stops before any send), and
// one draft create plus delete. It never calls create-and-send and never prints signing links,
// download URLs or recipient ids.
//
// Usage: FIRMA_API_KEY=... FIRMA_SMOKE_TEMPLATE_ID=<template id> node scripts/live-smoke.mjs
// FIRMA_SMOKE_SKIP_DRAFT=1 skips the draft create and delete.
import {FirmaClient, firmaTools} from "../dist/index.js"

const templateId = process.env.FIRMA_SMOKE_TEMPLATE_ID
if (!process.env.FIRMA_API_KEY) {
    console.error("FIRMA_API_KEY is not set")
    process.exit(2)
}
if (!templateId) {
    console.error("FIRMA_SMOKE_TEMPLATE_ID is not set")
    process.exit(2)
}

const tools = firmaTools()
const client = new FirmaClient()
const options = {toolCallId: "smoke", messages: [], context: {}}
const call = (name, input) => tools[name].execute(input, options)

let failures = 0
async function step(label, fn) {
    try {
        const detail = await fn()
        console.log(`PASS ${label}${detail ? `: ${detail}` : ""}`)
    } catch (error) {
        failures += 1
        console.log(`FAIL ${label}: ${error?.code ?? ""} ${error?.message ?? error}`)
    }
}
function expect(condition, message) {
    if (!condition) throw new Error(message)
}

let roleCount = 0
await step("listTemplates", async () => {
    const out = await call("listTemplates", {pageSize: 5})
    expect(Array.isArray(out.templates), "templates is not an array")
    expect(out.pagination && typeof out.pagination.totalCount === "number", "no pagination")
    return `${out.templates.length} on page 1 of ${out.pagination.totalCount} total`
})

await step("getTemplate", async () => {
    const out = await call("getTemplate", {templateId})
    expect(out.id === templateId, "id mismatch")
    roleCount = out.roles.length
    return `"${out.name}", ${out.roles.length} signing role(s) [${out.roles.map((r) => `${r.designation}#${r.order}`).join(", ")}], ${out.ccRecipients.length} CC, ${out.fieldCount} field(s)`
})

let anyRequestId = null
let listedIds = []
await step("listSigningRequests", async () => {
    const out = await call("listSigningRequests", {pageSize: 3})
    expect(Array.isArray(out.signingRequests), "signingRequests is not an array")
    anyRequestId = out.signingRequests[0]?.id ?? null
    listedIds = out.signingRequests.map((r) => r.id)
    return `${out.signingRequests.length} on page 1 of ${out.pagination.totalCount} total; statuses [${out.signingRequests.map((r) => r.status).join(", ")}]`
})

await step("getSigningRequest (first listed)", async () => {
    if (!anyRequestId) return "skipped, no requests"
    const out = await call("getSigningRequest", {signingRequestId: anyRequestId})
    expect(out.id === anyRequestId, "id mismatch")
    return `status ${out.status}, ${out.recipients === null ? "recipients unreadable" : `${out.recipients.length} recipient(s)`}`
})

await step("getSigningRequestStatus (listed ids, one repeated, one unknown)", async () => {
    if (listedIds.length === 0) return "skipped, no requests"
    const unknownId = "00000000-0000-4000-8000-000000000000"
    const out = await call("getSigningRequestStatus", {
        signingRequestIds: [...listedIds, listedIds[0], unknownId],
    })
    expect(Array.isArray(out.signingRequests), "signingRequests is not an array")
    expect(out.signingRequests.length === listedIds.length, `${out.signingRequests.length} results for ${listedIds.length} ids`)
    expect(out.notFound.includes(unknownId), "unknown id not in notFound")
    for (const row of out.signingRequests) {
        expect(listedIds.includes(row.id), "result for an id that was not asked")
        expect(typeof row.certificateReady === "boolean", "certificateReady is not a boolean")
        expect(row.recipients.every((r) => !("id" in r)), "a recipient id reached the result")
    }
    return `${out.signingRequests.length} found, ${out.notFound.length} not found; statuses [${out.signingRequests.map((r) => r.status).join(", ")}]`
})

await step("listSigningRequests status=finished + downloadSignedDocument", async () => {
    const list = await call("listSigningRequests", {status: "finished", pageSize: 1})
    const finished = list.signingRequests[0]
    if (!finished) return "skipped, no finished requests"
    const out = await call("downloadSignedDocument", {signingRequestId: finished.id})
    if (!out.available) return `not available: ${out.reason}`
    expect(out.downloadUrl.startsWith("https://"), "download URL is not https")
    return `available, status ${out.status}, isPartial ${out.isPartial}, URL host ${new URL(out.downloadUrl).host}, expires ${out.expiresAt}`
})

await step("sendTemplateForSignature refuses a role mismatch before sending", async () => {
    const recipients = Array.from({length: roleCount + 1}, (_, i) => ({
        firstName: "Smoke",
        lastName: `Test ${i + 1}`,
        email: `smoke-test@example.com`,
    }))
    const out = await call("sendTemplateForSignature", {templateId, recipients})
    expect(out.outcome === "not_sent", `outcome ${out.outcome}`)
    expect(out.errorCode === "RECIPIENTS_DO_NOT_MATCH_TEMPLATE", `code ${out.errorCode}`)
    return `not_sent ${out.errorCode}`
})

await step("invalid key surfaces Firma's 401", async () => {
    const bad = firmaTools({apiKey: "not-a-real-key"})
    try {
        await bad.listTemplates.execute({}, options)
    } catch (error) {
        expect(error.status === 401, `status ${error.status}`)
        return `401 ${error.code}`
    }
    throw new Error("no error")
})

let draftId = null
if (process.env.FIRMA_SMOKE_SKIP_DRAFT === "1") console.log("SKIP draft create and delete (FIRMA_SMOKE_SKIP_DRAFT=1)")
else try {
    await step("draft create (POST /signing-requests, not sent)", async () => {
        const created = await client.request({
            method: "POST",
            path: "/signing-requests",
            body: {template_id: templateId, name: "AI SDK tools smoke draft (delete me)"},
        })
        draftId = created.id
        expect(typeof draftId === "string", "no id")
        return "created"
    })
    await step("getSigningRequest (draft) is not_sent", async () => {
        const out = await call("getSigningRequest", {signingRequestId: draftId})
        expect(out.status === "not_sent", `status ${out.status}`)
        return `status ${out.status}`
    })
    await step("downloadSignedDocument (draft) is not available", async () => {
        const out = await call("downloadSignedDocument", {signingRequestId: draftId})
        expect(out.available === false, "draft had a document")
        return `available false, reason ${out.reason}`
    })
} finally {
    if (draftId) {
        await step("draft delete (DELETE /signing-requests/{id})", async () => {
            const out = await client.request({
                method: "DELETE",
                path: `/signing-requests/${encodeURIComponent(draftId)}`,
            })
            expect(out.signing_request_id === draftId, "delete did not confirm the id")
            return "deleted"
        })
    }
}

console.log(failures === 0 ? "SMOKE OK" : `SMOKE FAILED (${failures})`)
process.exit(failures === 0 ? 0 : 1)
