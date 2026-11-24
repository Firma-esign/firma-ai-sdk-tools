import {vi} from "vitest"

export const BASE = "https://api.firma.dev/functions/v1/signing-request-api"
export const KEY = "test-key-not-real"

export interface RecordedCall {
    url: URL
    method: string
    headers: Record<string, string>
    body: unknown
}

export type Reply =
    | {status: number; json?: unknown; text?: string; headers?: Record<string, string>}
    | {throws: Error}

/**
 * A fetch stand-in that answers each call with the next reply in order and records what was
 * sent. Calls beyond the scripted replies fail the test.
 */
export function mockFetch(...replies: Array<Reply>) {
    const calls: Array<RecordedCall> = []
    const queue = [...replies]
    const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const headers: Record<string, string> = {}
        new Headers(init?.headers).forEach((value, key) => {
            headers[key] = value
        })
        const rawBody = init?.body
        calls.push({
            url: new URL(String(input)),
            method: init?.method ?? "GET",
            headers,
            body: typeof rawBody === "string" ? JSON.parse(rawBody) : undefined,
        })
        const reply = queue.shift()
        if (!reply) throw new Error(`Unexpected extra fetch call: ${String(input)}`)
        if ("throws" in reply) throw reply.throws
        const text = reply.text ?? (reply.json === undefined ? "" : JSON.stringify(reply.json))
        return new Response(text === "" ? null : text, {
            status: reply.status,
            headers: {"Content-Type": "application/json", ...(reply.headers ?? {})},
        })
    })
    return {fetch: fn as unknown as typeof fetch, calls, remaining: () => queue.length}
}

/** Runs a tool's execute function the way the AI SDK does, outside a model call. */
export async function run<T>(
    tool: {execute?: (input: never, options: never) => unknown},
    input: unknown
): Promise<T> {
    if (!tool.execute) throw new Error("tool has no execute")
    const options = {toolCallId: "call-1", messages: [], context: {}}
    return (await (tool.execute as (i: unknown, o: unknown) => unknown)(input, options)) as T
}

export const templateI9 = {
    id: "a12a33db-4d52-41ad-a66b-b45f6dc2830a",
    name: "i-9",
    created_date: "2026-01-01T00:00:00Z",
    page_count: 4,
    expiration_hours: 168,
    recipients: [
        {id: "tu-cc", email: "cc@x.test", first_name: "C", designation: "CC", order: 3},
        {id: "tu-2", email: "", first_name: null, designation: "Approver", order: 2},
        {id: "tu-1", email: "", first_name: null, designation: "Signer", order: 1},
    ],
    fields: [{id: "f1", type: "signature", page_number: 1}],
}

/** Two Signers at the same order plus a CC: the handler refuses any actor recipient without template_user_id. */
export const templateDupOrder = {
    id: "tpl-dup-order",
    name: "Joint lease",
    created_date: "2026-01-01T00:00:00Z",
    recipients: [
        {id: "tu-dup-cc", email: "cc@x.test", first_name: "C", designation: "CC", order: 2},
        {id: "tu-dup-a", email: "", first_name: null, designation: "Signer", order: 1},
        {id: "tu-dup-b", email: "", first_name: null, designation: "Signer", order: 1},
    ],
}

export const templateSingle = {
    id: "tpl-single",
    name: "NDA",
    created_date: "2026-01-01T00:00:00Z",
    recipients: [{id: "tu-only", email: "", first_name: null, designation: "Signer", order: 1}],
}

export const sentResponse = {
    id: "sr-1",
    name: "NDA",
    status: "sent",
    settings: {send_signing_email: true},
    first_signer: {
        id: "u1",
        name: "Ada Lovelace",
        email: "ada@x.test",
        signing_link: "https://app.firma.dev/signing/u1",
    },
    recipients: [
        {
            id: "u1",
            first_name: "Ada",
            last_name: "Lovelace",
            name: "Ada Lovelace",
            email: "ada@x.test",
            designation: "Signer",
            order: 1,
        },
    ],
    credits_remaining: 10,
}
