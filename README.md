# @firma-dev/ai-sdk-tools

[Vercel AI SDK](https://ai-sdk.dev) tools for [Firma](https://firma.dev), the e-signature API. Give an agent access to your Firma templates and signing requests: list and inspect templates, send a template for signature, follow signing progress (one request, or up to 100 in one call), fetch the signed PDF, and cancel a request.

Requires `ai` 7.0.178 or later (7.x), `zod` 3.25.76+ or 4.1.8+, and Node.js 22 or later.

```sh
npm install @firma-dev/ai-sdk-tools ai zod
```

## Usage

```ts
import { generateText, isStepCount } from 'ai';
import { firmaTools } from '@firma-dev/ai-sdk-tools';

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
| `includeSigningLink` | `false` | Adds the first signer's `signingLink` to a `sent` result. The link is a signing credential; see [Signing links](#signing-links). |
| `baseUrl` | `https://api.firma.dev/functions/v1/signing-request-api` | API base URL. |
| `fetch` | global `fetch` | A custom fetch implementation. |

## Tools

| Tool | Firma API call | Approval |
|---|---|---|
| `listTemplates` | `GET /templates` | no |
| `getTemplate` | `GET /templates/{id}` | no |
| `listSigningRequests` | `GET /signing-requests` | no |
| `getSigningRequest` | `GET /signing-requests/{id}` and `/users` | no |
| `getSigningRequestStatus` | `GET /signing-requests/status?ids=` | no |
| `downloadSignedDocument` | `GET /signing-requests/{id}/download` | no |
| `sendTemplateForSignature` | `GET /templates/{id}`, then `POST /signing-requests/create-and-send` | yes |
| `cancelSigningRequest` | `POST /signing-requests/{id}/cancel` | yes |

You can pick tools: `const { listSigningRequests, getSigningRequest } = firmaTools();`.

### Following many signing requests

`getSigningRequestStatus` reads 1 to 100 distinct signing requests in one call: each request's derived `status`, `sentOn`, `finishedOn`, `cancelledOn`, `declinedOn`, `expiresAt` (null when the request never expires), `certificateReady`, and the status, role and signing order of each recipient and organization seal. Duplicate ids are sent once; no ids, or more than 100 distinct ids, are refused before any call. Ids the API key cannot read come back in `notFound`. Recipient ids are left out of the result, because a signer's or approver's id opens their signing page. Firma allows 60 calls per minute per API key on this route.

A signing request that settled before the current UTC day (cancelled, declined, expired, or finished with its certificate ready) can be read 20 times per API key per UTC day with `getSigningRequest`. Prefer `getSigningRequestStatus` or webhooks to follow requests over time.

## Approval for sending and cancelling

Sending a document for signature emails real people, and cancelling stops a signing in progress, so both tools need approval by default. `generateText` / `streamText` then return a `tool-approval-request` part instead of running the tool; your app shows it to a person and passes the answer back as a `tool-approval-response` in the next call.

AI SDK 7 prefers approval settings on the call. The package exports them:

```ts
import { firmaToolApproval, firmaTools } from '@firma-dev/ai-sdk-tools';

const result = await generateText({
  model: 'openai/gpt-5-mini',
  messages,
  tools: firmaTools(),
  toolApproval: firmaToolApproval, // { sendTemplateForSignature: 'user-approval', cancelSigningRequest: 'user-approval' }
  stopWhen: isStepCount(5),
});
```

`toolApproval` on the call takes precedence over the tools' own `needsApproval` flag. With the object form this holds per tool. With a function `toolApproval`, the function replaces `needsApproval` for every tool: it must return `'user-approval'` for `sendTemplateForSignature` and `cancelSigningRequest`, or sends and cancellations run without approval.

Collect all approval responses from the same step into one `role: 'tool'` message before continuing. The AI SDK reads approval responses from the last message only.

```ts
messages.push(...result.response.messages);
const responses = [];
for (const part of result.content) {
  if (part.type !== 'tool-approval-request') continue;
  const approved = await askForApproval(part.toolCall); // ask the person in your app
  responses.push({
    type: 'tool-approval-response' as const,
    approvalId: part.approvalId,
    approved,
  });
}
if (responses.length > 0) messages.push({ role: 'tool', content: responses });
```

See `examples/approval-example.ts` for the full approve-then-continue loop. Pass `requireApproval: false` only when another layer already confirms each send.

### Signing approvals when the client holds the messages

If your app sends a message history that the client stored back to the server (the `useChat` pattern), the client can forge an approval: it can add an approved response to an approval request the server never issued, or change the recipients of an approved send. Set `experimental_toolApprovalSecret` to a server-side secret on every `generateText` / `streamText` call, both the one that asks for approval and the one that runs the approved tool:

```ts
const result = await generateText({
  model: 'openai/gpt-5-mini',
  messages, // from the client
  tools: firmaTools(),
  toolApproval: firmaToolApproval,
  experimental_toolApprovalSecret: process.env.TOOL_APPROVAL_SECRET, // never sent to the client
  stopWhen: isStepCount(5),
});
```

The AI SDK then signs each approval request with the tool name, call id and input, and refuses (`AI_InvalidToolApprovalSignatureError`) an approval whose signature is missing or does not match, before the tool runs. This package requires `ai` 7.0.178 or later: the signature check exists since 7.0.0, 7.0.36 closed a collision in the signed data, and 7.0.178 stopped signing approval requests of automatically denied calls. Keep the secret out of client code, and rotate it if it leaks.

## Sending from a template

`sendTemplateForSignature` reads the template first. Firma needs one recipient for every signing role (Signer or Approver) of the template, so:

- a recipient with `templateUserId` fills that role (ids come from `getTemplate` or `listTemplates`);
- the others fill the remaining roles in signing order;
- a template with no roles takes exactly one recipient, as the Signer;
- a count that does not match is refused before anything is sent (`outcome: 'not_sent'`, `errorCode: 'RECIPIENTS_DO_NOT_MATCH_TEMPLATE'`);
- a template with a notary role is refused before anything is sent (`errorCode: 'NOTARY_TEMPLATE_NOT_SUPPORTED'`).

The template keeps its fields, settings and CC recipients. `expirationHours` takes a whole number from 0 to 8760; `0` means the request never expires.

### Outcomes

The send is never retried automatically: repeating it could send a legal document twice. The result says what happened:

| `outcome` | Meaning |
|---|---|
| `sent` | Firma created and sent the request. `invitationEmailSent` is false when the template turns off the invitation email. `signingLink` is present only with `includeSigningLink: true`. |
| `not_sent` | Nothing was created (the template could not be read, the recipients did not match, or Firma refused the request with a 4xx, 429, or a 503 `ANCHOR_DISABLED_EDGE` / `SEALS_DISABLED`). |
| `already_sent` | Firma answered 409 `ALREADY_SENT` and named the request that was sent; no new request was made. |
| `may_have_been_sent` | Firma did not confirm the result (network error, timeout, 5xx or an unreadable response), or answered 409 `SEND_EFFECTS_EXIST` / `SEND_IN_PROGRESS` for a request it kept. The request may exist and may have been emailed; check `listSigningRequests` or the Firma dashboard before sending again. A 409 `ALREADY_SENT` or `SEND_EFFECTS_EXIST` that does not name the request is also reported here. Firma does not currently give that answer; the package treats it as uncertain to be safe. |

### Signing links

Firma's create-and-send answer includes the first signer's signing link. The link is a credential: anyone who has it can open the signing page as that signer, unless the request requires a one-time code. By default the tool leaves it out of the result, so it never reaches the model, the model provider's logs or the chat transcript, where a prompt-injected instruction could repeat it. Firma emails the invitation itself unless the template turns that off.

Pass `firmaTools({ includeSigningLink: true })` only in an embedded-signing app that hands the link to the signer itself. The `sent` result then carries `signingLink`; treat it like a password.

## Errors

Read tools and `cancelSigningRequest` throw `FirmaApiError` (with `status`, `code` and Firma's message) for failed calls; the AI SDK reports it to the model as a tool error. `downloadSignedDocument` returns `available: false` instead of throwing when the document does not exist yet (409) or is still being generated (503, with `retryAfterSeconds`).

The package never retries a call, including after a `429`:

- `429 READ_LIMIT_EXCEEDED` on `getSigningRequest` (a request that settled before today, read more than 20 times today with this key) throws an error that says so, carries `resetsAt` (the next 00:00 UTC) and names `getSigningRequestStatus` and `downloadSignedDocument`, which are not under that limit. Retrying it would only fail again until the reset.
- Any other `429` (a per-minute limit) carries the `Retry-After` seconds in `retryAfterSeconds` and in the message.

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
npm run smoke:pack   # packs the package, then require() and import() it from a throwaway consumer
FIRMA_API_KEY=... FIRMA_SMOKE_TEMPLATE_ID=... npm run smoke   # live: reads, one draft created and deleted
```

## Links

- Guide: https://docs.firma.dev/guides/vercel-ai-sdk-integration
- Firma API reference: https://docs.firma.dev
- Support: support@firma.dev

## License

MIT
