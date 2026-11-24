# @firma/ai-sdk-tools

[Vercel AI SDK](https://ai-sdk.dev) tools for [Firma](https://firma.dev), the e-signature API. Give an agent access to your Firma templates and signing requests: list and inspect templates, send a template for signature, follow signing progress, fetch the signed PDF, and cancel a request.

Requires `ai` 7.x, `zod` 3.25.76+ or 4.1.8+, and Node.js 22 or later.

```sh
npm install @firma/ai-sdk-tools ai zod
```

## Usage

```ts
import { generateText, isStepCount } from 'ai';
import { firmaTools } from '@firma/ai-sdk-tools';

// reads FIRMA_API_KEY
const { text } = await generateText({
  model: 'openai/gpt-5-mini',
  prompt: 'Which of my signing requests are still in progress, and who has not signed yet?',
  tools: firmaTools(),
  stopWhen: isStepCount(5),
});

console.log(text);
```

`firmaTools()` reads the API key from the `FIRMA_API_KEY` environment variable on each call. Your account's main key is on the Firma **Dashboard** page; each workspace's live and test keys are on that workspace's **Info** tab. Use the workspace **test** key while developing: test requests are watermarked and cost no credits.

Keep the key on the server. Do not pass it to client-side code.

### Options

| Option | Default | Description |
|---|---|---|
| `apiKey` | `process.env.FIRMA_API_KEY` | Firma API key (workspace or account key). |
| `requireApproval` | `true` | Marks `sendTemplateForSignature` and `cancelSigningRequest` as needing approval. |
| `baseUrl` | `https://api.firma.dev/functions/v1/signing-request-api` | API base URL. |
| `fetch` | global `fetch` | A custom fetch implementation. |

## Tools

| Tool | Firma API call | Approval |
|---|---|---|
| `listTemplates` | `GET /templates` | no |
| `getTemplate` | `GET /templates/{id}` | no |
| `listSigningRequests` | `GET /signing-requests` | no |
| `getSigningRequest` | `GET /signing-requests/{id}` and `/users` | no |
| `downloadSignedDocument` | `GET /signing-requests/{id}/download` | no |
| `sendTemplateForSignature` | `GET /templates/{id}`, then `POST /signing-requests/create-and-send` | yes |
| `cancelSigningRequest` | `POST /signing-requests/{id}/cancel` | yes |

You can pick tools: `const { listSigningRequests, getSigningRequest } = firmaTools();`.

## Approval for sending and cancelling

Sending a document for signature emails real people, and cancelling stops a signing in progress, so both tools need approval by default. `generateText` / `streamText` then return a `tool-approval-request` part instead of running the tool; your app shows it to a person and passes the answer back as a `tool-approval-response` in the next call.

AI SDK 7 prefers approval settings on the call. The package exports them:

```ts
import { firmaToolApproval, firmaTools } from '@firma/ai-sdk-tools';

const result = await generateText({
  model: 'openai/gpt-5-mini',
  messages,
  tools: firmaTools(),
  toolApproval: firmaToolApproval, // { sendTemplateForSignature: 'user-approval', cancelSigningRequest: 'user-approval' }
  stopWhen: isStepCount(5),
});
```

`toolApproval` on the call takes precedence over the tools' own `needsApproval` flag. See `examples/approval-example.ts` for the full approve-then-continue loop. Pass `requireApproval: false` only when another layer already confirms each send.

## Sending from a template

`sendTemplateForSignature` reads the template first. Firma needs one recipient for every signing role (Signer or Approver) of the template, so:

- a recipient with `templateUserId` fills that role (ids come from `getTemplate` or `listTemplates`);
- the others fill the remaining roles in signing order;
- a template with no roles takes exactly one recipient, as the Signer;
- a count that does not match is refused before anything is sent (`outcome: 'not_sent'`, `errorCode: 'RECIPIENTS_DO_NOT_MATCH_TEMPLATE'`).

The template keeps its fields, settings and CC recipients.

### Outcomes

The send is never retried automatically: repeating it could send a legal document twice. The result says what happened:

| `outcome` | Meaning |
|---|---|
| `sent` | Firma created and sent the request. `invitationEmailSent` is false when the template turns off the invitation email. |
| `not_sent` | Nothing was created (the template could not be read, the recipients did not match, or Firma refused the request with a 4xx, 429, or a 503 `ANCHOR_DISABLED_EDGE` / `SEALS_DISABLED`). |
| `already_sent` | Firma answered 409 `ALREADY_SENT` and named the request that was sent; no new request was made. |
| `may_have_been_sent` | Firma did not confirm the result (network error, timeout, 5xx, an unreadable response, or a 409 that kept the request). The request may exist and may have been emailed; check `listSigningRequests` or the Firma dashboard before sending again. |

## Errors

Read tools and `cancelSigningRequest` throw `FirmaApiError` (with `status`, `code` and Firma's message) for failed calls; the AI SDK reports it to the model as a tool error. `downloadSignedDocument` returns `available: false` instead of throwing when the document does not exist yet (409) or is still being generated (503, with `retryAfterSeconds`).

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
FIRMA_API_KEY=... FIRMA_SMOKE_TEMPLATE_ID=... npm run smoke   # live: reads, one draft created and deleted
```

## Links

- AI SDK integration guide: https://docs.firma.dev/guides/vercel-ai-sdk-integration
- Firma API reference: https://docs.firma.dev
- Support: support@firma.dev

## License

MIT
