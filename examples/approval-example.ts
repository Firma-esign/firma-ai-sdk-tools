// Sending with human approval: the send and cancel tools stop for approval, the app asks the
// person, and a second call carries the decision. Needs FIRMA_API_KEY and AI_GATEWAY_API_KEY.
import { generateText, isStepCount, type ModelMessage } from 'ai';
import { firmaToolApproval, firmaTools } from '@firma/ai-sdk-tools';

const tools = firmaTools();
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
  stopWhen: isStepCount(5),
});
messages.push(...first.response.messages);

for (const part of first.content) {
  if (part.type !== 'tool-approval-request') continue;
  console.log('Approval needed for', part.toolCall.toolName, part.toolCall.input);
  const approved = true; // ask the person here
  messages.push({
    role: 'tool',
    content: [
      { type: 'tool-approval-response', approvalId: part.approvalId, approved },
    ],
  });
}

const second = await generateText({
  model: 'openai/gpt-5-mini',
  messages,
  tools,
  toolApproval: firmaToolApproval,
  stopWhen: isStepCount(5),
});
console.log(second.text);
