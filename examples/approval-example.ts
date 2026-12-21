// Sending with human approval: the send and cancel tools stop for approval, the app asks the
// person, and a second call carries the decision. Needs FIRMA_API_KEY, AI_GATEWAY_API_KEY and
// TOOL_APPROVAL_SECRET.
//
// experimental_toolApprovalSecret signs each approval request on the server and checks the signature
// when the approval comes back, so a client that holds the messages (useChat) cannot forge an
// approval or change an approved call's input. Set it on both calls; never send it to the client.
import { generateText, isStepCount, type ModelMessage } from 'ai';
import { firmaToolApproval, firmaTools } from '@firma-dev/ai-sdk-tools';

const tools = firmaTools();
const toolApprovalSecret = process.env.TOOL_APPROVAL_SECRET;
if (!toolApprovalSecret) throw new Error('Set TOOL_APPROVAL_SECRET to a long random server-side value.');
const messages: ModelMessage[] = [
  {
    role: 'user',
    content:
      'Send the "Mutual NDA" template to Ada Lovelace (ada@example.org) for signature.',
  },
];

const first = await generateText({
  model: 'openai/gpt-5-mini',
  messages,
  tools,
  toolApproval: firmaToolApproval,
  experimental_toolApprovalSecret: toolApprovalSecret,
  stopWhen: isStepCount(5),
});
messages.push(...first.response.messages);

const responses = [];
for (const part of first.content) {
  if (part.type !== 'tool-approval-request') continue;
  console.log('Approval needed for', part.toolCall.toolName, part.toolCall.input);
  const approved = true; // ask the person here
  responses.push({
    type: 'tool-approval-response' as const,
    approvalId: part.approvalId,
    approved,
  });
}
if (responses.length > 0) messages.push({ role: 'tool', content: responses });

const second = await generateText({
  model: 'openai/gpt-5-mini',
  messages,
  tools,
  toolApproval: firmaToolApproval,
  experimental_toolApprovalSecret: toolApprovalSecret,
  stopWhen: isStepCount(5),
});
console.log(second.text);
