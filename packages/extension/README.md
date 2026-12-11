# @retainer/extension

MIT build-time helpers for reviewed Retainer packages. `defineExtension`,
`defineFunction` and `defineView` validate JSON; they never register or execute
code in the server. Workspace callers cannot upload manifests or executables.

This initial contract supports additive objects/fields and table views. All
schema identities are UUIDs, field data remains keyed by permanent field keys,
and installation ownership is separate from schema `owner`.

The initial catalog accepts exact supported server versions, Node 24 and
protocol v1. Cron uses five UTC fields with lists, ranges, steps and month/weekday names. Settings are typed
scalar values; executable defaults, remote schemas/code and unknown kinds fail
validation. Nested input schemas require closed objects and bounded arrays.

The server supports reviewed installation approval, lifecycle, isolated hosted
jobs, source revisions, files, webhooks and change triggers. Table views are
created through the existing view service and retained across uninstall/reinstall.
The default catalog is empty; operators explicitly bundle reviewed releases and
configure their execution prerequisites before activation.

## Retries

Retry is opt-in. A hosted handler retries only when it returns
`{status: 'retry'}` or throws `RetryLater`:

```ts
import { RetryLater } from '@retainer/extension';

if (response.status === 429 || response.status >= 500)
  throw new RetryLater({ code: 'provider_unavailable', retryAfterSeconds: 60 });
```

Any other exception fails the run for good, including raw network errors from
your own `fetch` calls: catch them and throw `RetryLater` if they are transient.
Runs that hit the function's timeout retry as `execution_timeout`, with backoff.

Standalone manifests use `execution: 'standalone'` and may pin the registered
`oauthClientId` used for accounts-mode REST consent. Client identity is part of
the release digest and cannot change across releases of one registration.
Key-mode admins instead issue installation keys. Both identify the approved
workspace app and have no personal-memory access. Hosted queue/KV/secrets and
managed-source attestation continue to require a leased hosted invocation.
See [standalone app connections](../../docs/standalone-apps.md) for registration,
consent, SDK usage, credential rotation and source-write boundaries.

See `docs/specs/extensions.md` for the full acceptance specification and
`docs/specs/extensions-implementation.md` for outstanding delivery phases.

## Configure on the installed release

A hosted release may declare one `{ kind: 'configure' }` function with explicit
`scopes: ['read']`. Retainer queues it after successful setup on install or
upgrade. An admin can also request fresh suggestions.

Configure receives `{ reason: 'install' | 'upgrade' | 'requested', previousVersion, newOutputs }`.
Each waiting destination is identified by its binding key or its qualified
`binding.field` key. Use `RetainerClient.saveExtensionSuggestions` to propose
bindings or non-secret settings. Retainer checks suggestions against the
current schema and shows them after the run succeeds. Each retry starts with
empty suggestions. An admin decides which destinations to create, map or dismiss.

Configure may read KV. Creating records, changing KV or provider resources,
enqueuing children, attesting sources, registering webhooks and writing secrets
belong in other handlers. See the [lifecycle contract](../../docs/specs/extensions-configure.md).
