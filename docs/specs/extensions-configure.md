# Configure suggestions

An optional configure handler suggests destinations for an installed extension.
After setup succeeds, the handler can examine the workspace through its read-only
CRM credential. The installation keeps running while an admin considers the
suggestions. Admins can also use **Suggest again**.

## 2. Manifest

A new lifecycle trigger:

```ts
z.strictObject({ kind: z.literal('configure') })
```

added to the trigger union (`packages/extension/src/index.ts:84`). Rules,
checked when the manifest is validated:

- At most one `configure` function per release.
- Its `scopes` must be `['read']`, and the release must include `read`.
  It cannot declare mapped writes or use connection-level secrets. Declared
  installation secrets are allowed. A configure handler that declares
  `uses: ['model']` can call the model when its installation grants it.
- Its timeout follows §9.1 (120 s default, 300 s maximum). The admin is waiting,
  so a bundle should aim for well under a minute.
- A release with a `configure` function must declare at least one thing it can
  suggest: bindings or a non-secret installation-level setting.

Changes to the configure handler apply with the automatic release upgrade.

### 2.1 Invocation input

Server-defined, like `install`'s `{previousVersion}`:

```ts
{
  reason: 'install' | 'upgrade' | 'requested',
  previousVersion: string | null, // the installed release on 'upgrade', else null
  newOutputs: string[],           // waiting keys: binding or binding.field
}
```

On a first install every output is new. On an upgrade, `newOutputs` lists the
binding fields without installed destinations. On `requested` (the admin asked from
the Bindings tab) it lists outputs currently skipped.

### 2.2 Saving suggestions

The run result stays `{status, code?}` (§9.1). Suggestions are saved through a
new runtime endpoint, admitted like the other runtime endpoints with the run
token:

```
PUT /v1/extensions/:id/runtime/suggestions
{
  bindings?: ExtensionBindingChoices,
  bindingReasons?: Record<string, string>,
  settings?: Record<string, unknown>
}
```

- At most 64 KiB. Each reason is at most 500 characters. Key reasons by binding
  or binding and field, such as `company.employee_count`.
- Binding and field keys must come from the target release. Each choice must
  parse as an install-review binding choice. Invalid input returns
  `400 invalid_suggestions`.
- `settings` may name only non-secret installation-level settings and must
  match their scalar type and any declared options. Consent settings can only
  be suggested as `true`; the admin still reviews them. Secret and
  connection-level settings cannot be suggested.
- On save, the server resolves the suggestions against the current schema
  with the review's own check, and drops each choice it would reject. A
  field's problem drops that field's choice; any other problem drops the
  binding's choice. The reasons for dropped choices go with them. The review
  then uses the fixed default there instead of opening with an error, and a
  bundle doesn't need to copy the server's rules. The save still succeeds.
- The schema can change before the admin looks, so the suggestions are also
  resolved against the current schema each time they are read (§6.2).
- Suggestions become visible only after that run succeeds; failed or incomplete
  results never prefill a form. Each retry clears the prior attempt's saved
  values before executing again. The newest-run slot is assigned when enqueueing,
  before the first save. A later save from the same run replaces the earlier one. A save from a run
  that is no longer the newest configure run for that installation and release
  returns `409 stale_suggestions`.

### 2.3 What `configure` may not do

Configure must not create durable provider resources. Provider credentials may
have broader authority than the Retainer token; release review must check that
configure makes only repeatable read/test calls. Provider setup belongs to install.

The run token carries `read` only, so record writes and mapped writes are
refused as for any read-only function. In addition, for a `configure` run:

- **No child jobs.** Today a read-only function may checkpoint a child `job`
  that runs with that function's own scopes (`extensions.md` §8). A child job could exceed
  the configure handler’s read scope, so
  `extensionCheckpoint` with children returns `403 forbidden`.
- **No KV writes.** On an upgrade, KV belongs to the installed release's
  running code (§5). Reads are allowed.
- **No webhook registration, source verification or secret writes.** Those are
  setup operations.

## Applying suggestions

Suggestions belong to the installed release digest and generation. A newer
configure request replaces the suggestion slot. The handler cannot change live
bindings. The admin selects destinations and submits their stable IDs, release
digest and bindings revision to `POST /v1/extensions/:id/bindings`. An approval
advances the revision and queues setup for a workspace extension. Dismissing a
destination preserves existing workspace data.

See the [extension access spec](extensions-simple-access.md) for lifecycle,
AI access disclosure and upgrade review rules.
