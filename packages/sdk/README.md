<p><img src="https://raw.githubusercontent.com/Tamloot-cc/Retainer/main/packages/web/public/favicon.svg" alt="Retainer logo" width="80" height="80" /></p>

# @retainer/sdk

Typed TypeScript client for the [Retainer](https://github.com/Tamloot-cc/Retainer)
REST API: one method per route, typed responses and typed errors.

```ts
import { RetainerClient } from '@retainer/sdk';

const retainer = new RetainerClient({
  baseUrl: 'https://retainer.example',
  apiKey: process.env.RETAINER_API_KEY,
});

const hits = await retainer.search({ query: 'renewal' });
const pack = await retainer.context(hits.records[0].id, { tokenBudget: 1500 });
```

See the [SDK guide](https://github.com/Tamloot-cc/Retainer/blob/main/docs/sdk.mdx)
and the [REST API reference](https://github.com/Tamloot-cc/Retainer/blob/main/docs/rest-api.md).

MIT licensed.

## Automation change reviews

Use a member credential in accounts mode. Inspect the exact target and pick
a control from its detail. Separate review and confirmation lets a person
check the impact, including which jobs are affected.

```ts
import { RetainerClient, type AutomationRef } from '@retainer/sdk';

const client = new RetainerClient({ baseUrl, workspace, accessToken: memberToken });
const reception: AutomationRef = { kind: 'voice_agent', id: voiceId };
const detail = await client.getAutomation(reception);
const selected = detail.controls?.find(
  ({ action, component }) =>
    action === 'remove_follow_up' && component.kind === 'follow_up' &&
    component.lineId === selectedLineId,
);
if (!selected) throw new Error('The selected line has no removable follow-up');
const review = await client.requestAutomationChange({
  target: reception,
  ...selected,
  idempotencyKey: changeKey, // Persist this key with the original payload.
});
console.log(review.decisions[0]?.url ?? review.statusPath);
```

Open the review in a signed-in browser. Read `getAutomationStatus` for the
current state, receipt and any cleanup still in progress.
