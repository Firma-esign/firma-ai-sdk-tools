// The codeExample submitted to the AI SDK tools registry, kept here so `npm run typecheck`
// compiles it against the current `ai` release. Running it needs FIRMA_API_KEY and an AI Gateway
// key (AI_GATEWAY_API_KEY), and it only uses read tools.
import { generateText, isStepCount } from 'ai';
import { firmaTools } from '@firma-dev/ai-sdk-tools';

// reads FIRMA_API_KEY
const { text } = await generateText({
  model: 'openai/gpt-5-mini',
  prompt:
    'Which of my signing requests are still in progress, and who has not signed yet?',
  tools: firmaTools(),
  stopWhen: isStepCount(5),
});

console.log(text);
