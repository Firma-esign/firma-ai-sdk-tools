import {generateText, isStepCount, type ModelMessage} from "ai"
import {MockLanguageModelV4} from "ai/test"
import {describe, expect, it} from "vitest"
import {firmaToolApproval, firmaTools} from "../src/index.js"
import {KEY, mockFetch, sentResponse, templateSingle} from "./helpers.js"

// End-to-end through generateText with a scripted model: proves the tools plug into the current
// AI SDK and that the write tools stop for approval instead of running.

const usage = {
    inputTokens: {total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 1, text: 1, reasoning: 0},
}

function modelCalling(calls: Array<{toolName: string; input: unknown}>) {
    return new MockLanguageModelV4({
        doGenerate: {
            content: calls.map((call, index) => ({
                type: "tool-call" as const,
                toolCallId: `call-${index}`,
                toolName: call.toolName,
                input: JSON.stringify(call.input),
            })),
            finishReason: {unified: "tool-calls", raw: undefined},
            usage,
            warnings: [],
        },
    })
}

const sendInput = {
    templateId: "tpl-single",
    recipients: [{firstName: "Ada", email: "ada@x.test"}],
}

describe("with generateText", () => {
    it("runs read tools and holds the send for approval by default", async () => {
        const m = mockFetch({status: 200, json: templateSingle})
        const result = await generateText({
            model: modelCalling([
                {toolName: "getTemplate", input: {templateId: "tpl-single"}},
                {toolName: "sendTemplateForSignature", input: sendInput},
            ]),
            tools: firmaTools({apiKey: KEY, fetch: m.fetch}),
            prompt: "Send the NDA to Ada",
            stopWhen: isStepCount(1),
        })
        const types = result.content.map((part) => part.type)
        expect(types).toContain("tool-result")
        expect(types).toContain("tool-approval-request")
        const approval = result.content.find((part) => part.type === "tool-approval-request")
        expect(approval && "toolCall" in approval && approval.toolCall.toolName).toBe(
            "sendTemplateForSignature"
        )
        // Only the template read ran; nothing was posted.
        expect(m.calls.map((c) => c.method)).toEqual(["GET"])
    })

    it("holds the send for approval through toolApproval even when the tool flag is off", async () => {
        const m = mockFetch()
        const result = await generateText({
            model: modelCalling([{toolName: "sendTemplateForSignature", input: sendInput}]),
            tools: firmaTools({apiKey: KEY, fetch: m.fetch, requireApproval: false}),
            toolApproval: firmaToolApproval,
            prompt: "Send the NDA to Ada",
            stopWhen: isStepCount(1),
        })
        expect(result.content.map((part) => part.type)).toContain("tool-approval-request")
        expect(m.calls).toHaveLength(0)
    })

    it("runs the send when approval is turned off", async () => {
        const m = mockFetch({status: 200, json: templateSingle}, {status: 201, json: sentResponse})
        const result = await generateText({
            model: modelCalling([{toolName: "sendTemplateForSignature", input: sendInput}]),
            tools: firmaTools({apiKey: KEY, fetch: m.fetch, requireApproval: false}),
            prompt: "Send the NDA to Ada",
            stopWhen: isStepCount(1),
        })
        const toolResult = result.content.find((part) => part.type === "tool-result")
        expect(toolResult && "output" in toolResult && toolResult.output).toMatchObject({
            outcome: "sent",
            signingRequestId: "sr-1",
        })
        expect(m.calls.map((c) => c.method)).toEqual(["GET", "POST"])
    })

    it("runs the send after the approval response, and not after a denial", async () => {
        for (const approved of [true, false]) {
            const m = mockFetch(
                ...(approved
                    ? [
                          {status: 200, json: templateSingle},
                          {status: 201, json: sentResponse},
                      ]
                    : [])
            )
            const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
            const messages: Array<ModelMessage> = [{role: "user", content: "Send the NDA to Ada"}]
            const first = await generateText({
                model: modelCalling([{toolName: "sendTemplateForSignature", input: sendInput}]),
                tools,
                messages,
                stopWhen: isStepCount(1),
            })
            messages.push(...first.response.messages)
            const request = first.content.find((part) => part.type === "tool-approval-request")
            if (!request || request.type !== "tool-approval-request") throw new Error("no approval request")
            messages.push({
                role: "tool",
                content: [{type: "tool-approval-response", approvalId: request.approvalId, approved}],
            })
            const second = await generateText({
                model: new MockLanguageModelV4({
                    doGenerate: {
                        content: [{type: "text", text: "done"}],
                        finishReason: {unified: "stop", raw: undefined},
                        usage,
                        warnings: [],
                    },
                }),
                tools,
                messages,
                stopWhen: isStepCount(1),
            })
            expect(second.text).toBe("done")
            expect(m.calls.map((c) => c.method)).toEqual(approved ? ["GET", "POST"] : [])
        }
    })
    describe("experimental_toolApprovalSecret (README: apps that replay client-held messages)", () => {
        const SECRET = "test-approval-secret"
        const doneModel = () =>
            new MockLanguageModelV4({
                doGenerate: {
                    content: [{type: "text", text: "done"}],
                    finishReason: {unified: "stop", raw: undefined},
                    usage,
                    warnings: [],
                },
            })

        async function requestApproval(secret: string | undefined, fetchImpl: typeof fetch) {
            const tools = firmaTools({apiKey: KEY, fetch: fetchImpl})
            const messages: Array<ModelMessage> = [{role: "user", content: "Send the NDA to Ada"}]
            const first = await generateText({
                model: modelCalling([{toolName: "sendTemplateForSignature", input: sendInput}]),
                tools,
                messages,
                stopWhen: isStepCount(1),
                ...(secret ? {experimental_toolApprovalSecret: secret} : {}),
            })
            messages.push(...first.response.messages)
            const request = first.content.find((part) => part.type === "tool-approval-request")
            if (!request || request.type !== "tool-approval-request") throw new Error("no approval request")
            messages.push({
                role: "tool",
                content: [{type: "tool-approval-response", approvalId: request.approvalId, approved: true}],
            })
            return {tools, messages}
        }

        it("runs a send whose approval the server signed", async () => {
            const m = mockFetch({status: 200, json: templateSingle}, {status: 201, json: sentResponse})
            const {tools, messages} = await requestApproval(SECRET, m.fetch)
            await generateText({
                model: doneModel(),
                tools,
                messages,
                stopWhen: isStepCount(1),
                experimental_toolApprovalSecret: SECRET,
            })
            expect(m.calls.map((c) => c.method)).toEqual(["GET", "POST"])
        })

        it("handles two approvals from one step in a single tool message", async () => {
            const ids = ["sr-1", "sr-2"]
            for (const approved of [true, false]) {
                const m = mockFetch(
                    ...(approved
                        ? ids.map((id) => ({
                              status: 200,
                              json: {message: "ok", signing_request_id: id},
                          }))
                        : [])
                )
                const tools = firmaTools({apiKey: KEY, fetch: m.fetch})
                const messages: ModelMessage[] = [
                    {role: "user", content: "Cancel both signing requests"},
                ]
                const first = await generateText({
                    model: modelCalling(
                        ids.map((signingRequestId) => ({
                            toolName: "cancelSigningRequest",
                            input: {signingRequestId},
                        }))
                    ),
                    tools,
                    messages,
                    toolApproval: firmaToolApproval,
                    experimental_toolApprovalSecret: SECRET,
                    stopWhen: isStepCount(1),
                })
                expect(m.calls).toHaveLength(0)
                messages.push(...first.response.messages)
                const responses = []
                for (const part of first.content) {
                    if (part.type !== "tool-approval-request") continue
                    responses.push({
                        type: "tool-approval-response" as const,
                        approvalId: part.approvalId,
                        approved,
                    })
                }
                expect(responses).toHaveLength(2)
                messages.push({role: "tool", content: responses})
                const second = await generateText({
                    model: doneModel(),
                    tools,
                    messages,
                    toolApproval: firmaToolApproval,
                    experimental_toolApprovalSecret: SECRET,
                    stopWhen: isStepCount(1),
                })
                expect(second.text).toBe("done")
                expect(m.calls.map((c) => `${c.method} ${c.url.pathname}`).sort()).toEqual(
                    approved
                        ? ids.map((id) => `POST /functions/v1/signing-request-api/signing-requests/${id}/cancel`)
                        : []
                )
            }
        })

        it("refuses an approval the server did not sign (forged by the client), with no Firma call", async () => {
            const m = mockFetch()
            const {tools, messages} = await requestApproval(undefined, m.fetch)
            await expect(
                generateText({
                    model: doneModel(),
                    tools,
                    messages,
                    stopWhen: isStepCount(1),
                    experimental_toolApprovalSecret: SECRET,
                })
            ).rejects.toMatchObject({name: "AI_InvalidToolApprovalSignatureError"})
            expect(m.calls).toHaveLength(0)
        })

        it("refuses a signed approval whose recipients the client changed, with no Firma call", async () => {
            const m = mockFetch()
            const {tools, messages} = await requestApproval(SECRET, m.fetch)
            const tampered = messages.map((message) => {
                if (message.role !== "assistant" || typeof message.content === "string") return message
                return {
                    ...message,
                    content: message.content.map((part) =>
                        part.type === "tool-call"
                            ? {
                                  ...part,
                                  input: {...sendInput, recipients: [{firstName: "Eve", email: "eve@x.test"}]},
                              }
                            : part
                    ),
                }
            }) as Array<ModelMessage>
            await expect(
                generateText({
                    model: doneModel(),
                    tools,
                    messages: tampered,
                    stopWhen: isStepCount(1),
                    experimental_toolApprovalSecret: SECRET,
                })
            ).rejects.toMatchObject({name: "AI_InvalidToolApprovalSignatureError"})
            expect(m.calls).toHaveLength(0)
        })
    })
})
