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
})
