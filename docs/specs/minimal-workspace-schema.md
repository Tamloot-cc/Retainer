# Minimum contract for an agent-designed workspace

**Status:** built, December 7, 2026 (#330). Applies to fresh workspaces.

The setup agent designs the CRM in the business's own vocabulary. To finish setup it must tell Retainer **where a person's contact details and memory belong** and **where to log a conversation and its notes**. A clinic can choose Patient and Consultation. A recruiting firm can choose Candidate and Interview. Retainer can record a call in either workspace without asking an administrator to map fields afterward.

## 1. What the agent must supply

| Destination | Minimum shape |
| --- | --- |
| Contact | One active, visible entity. Its label field is non-unique, writable `text` or `full_name`. Select one `emails` field with unique normalized claims and one non-unique `phones` field. The entity accepts creation from a name, an email, or a phone independently. All three fields are nullable. An optional `links` field can hold the LinkedIn address. |
| Conversation | One active, visible event type that accepts the ordinary event envelope with a title and zero participants. Select one non-unique, writable, nullable `text` field for long-form notes, distinct from the engine's title and summary. No other business input can be required to log the event. |

Use the existing record ID as the durable identity for facts, assertions and timeline entries. Primary and additional emails are lookup keys. A shared household email can be stored in a separate, non-unique field if needed. Phone lookup may return several people. Attribute a conversation to a specific person only when the existing matching or explicit-link rules permit it. A contact mapping grants no access to records and does not opt anyone into automatic contact creation.

The event already supplies occurrence time, channel, source identity, participants and links to the entities discussed. Native writers use their stable source identity for retries. Recording owns the audio and timed transcript. The event can be logged before AI notes exist. Medium, files, company, task, deal and booking are all workspace decisions. Sources that need extra fields can declare them through existing extension bindings. Starter and the agent setup example use Markdown for the short conversation summary and the long-form notes field.

## 2. What Retainer supplies

| Feature | Behavior |
| --- | --- |
| Calendar | Seed the existing protected `calendarEntry` with its current fields. It is queryable during setup and appears once, under Calendar. An invite or cancellation creates no conversation. When a recording is associated with an entry, use its existing entry and event references subject to access. |
| Workspace and personal memory | Seed the existing hidden profile types. Create the shared workspace profile at creation and the member's private profile on first write. Facts about customers attach to their ordinary contact records. The agent creates no memory field. |
| Recording and notes | When enabled, native recording uses the mapped event type. Enabled AI notes use the mapped text field and the contact mapping for eligible guest creation. Unknown participants can remain handles. Feature enablement, recording permissions, retention and guest-creation choices are independent of onboarding. |
| Voice agents | Offer the mapped event and contact phone field as defaults when configuring a voice agent. A published version keeps its explicit destinations and authorized match fields, including the choice to expose no customer records. A shared number can match multiple records within that scope. Schema setup never publishes an agent or expands its access. |

Calendar and memory work as soon as the workspace exists. Recording setup and voice-agent publishing that depend on the CRM contract wait until initial schema setup completes. [Calendar](calendars.md) · [Memory](user-and-workspace-memory.md) · [Recording notes](recording-notes.md) · [Voice agents](voice-agents.md)

## 3. One declaration, enforced by the server

Add an optional `workspaceBindings` member to the existing schema-change request. These two entries are the entire declaration. Object and field references below use their names in the **resulting** schema. The server resolves them to stable IDs in the workspace. The contact name is implicit in its label field.

```json
{
  "workspaceBindings": {
    "contact": { "object": "patient", "emails": "personalEmail", "phones": "phoneNumbers" },
    "conversation": { "object": "consultation", "notes": "visitNotes" }
  }
}
```

1. **Creation.** Before setup, only Calendar and the memory profiles are required. The first change introducing an active business type must include both complete bindings and satisfy section 1 in its final state. An agent can propose its whole design in one batch. Templates supply their own declaration through the same path. Starter adds a nullable notes text field to Conversation; its transcript attachment field serves a different purpose. An extension that needs to contribute business schema to an uninitialized workspace must direct the caller to setup first. Calendar-only operations can proceed.
2. **Planning and approval.** Under the workspace schema lock, validate the proposed end state against the submitted or saved bindings. Use the actual writer field rules for contact creation, recording, and notes. Validate direct, template, extension and trusted changes, and revalidate on approval against the then-current schema. Preserve existing scope and review rules, including review of unique fields. An initial proposal that only creates types and their fields is presented as initial workspace setup. Its unique email field still requires admin approval for an agent submission. Changing existing bindings requires schema-change approval under the destructive-change rules. Store the submitted declaration by name alongside the operations on the schema-change row. The review diff shows the previous and proposed destinations and identifies published voice agents whose explicit event type would lose its effective notes field. Approval resolves the named targets against the newly planned end state. Refuse a stale approval if an existing referenced identity or the previously reviewed binding has changed. A proposal alone never marks a workspace initialized.
3. **Commit.** Persist the resolved IDs in a workspace-owned column on `workspaces`, in the same transaction as the schema and initialization marker. A binding-only change increments the schema version and appears in change history. A failed or stale change leaves the previous state intact. Later requests may omit the declaration to retain existing bindings. A request can replace them, including as its only change. Reapplying the same resolved mapping is a no-op. A rename keeps the binding. Reject deletion or an incompatible reshape unless the same change supplies a valid replacement. Existing constraints on installed extensions, records, and published configurations still apply.
4. **Runtime.** At first successful event logging, resolve the current workspace bindings under the schema lock. A voice-agent call uses the event selected by its published version. Persist the event ID and its resolved notes field ID on the recording in that transaction, even if the transcript will arrive later. Use the existing `recordings.notes_field_id` for this purpose. A retry uses that event and field. Rebinding affects subsequent event creation. Work already logged keeps its destination.
5. **Feedback.** Return structured issues with a binding path, failed requirement, and actionable correction. For example, `workspaceBindings.conversation.notes` can report “visitNotes is required on creation. Make it optional so the recording can be saved before notes arrive.” A compatible-looking type or English field name never silently selects the destination.

This amends the setup decision in [Workspaces without built-in objects](no-built-in-objects.md). It replaces the current first-visible-type initialization test with a validated pair of bindings. Use the existing [schema engine](../../packages/server/src/schema-engine/engine.ts) and [recording compatibility rules](../../packages/server/src/recordings/notes-settings.ts). The two bindings describe native product inputs. They do not introduce a general catalog of object roles.

### Recording settings and background work

Remove the ordinary recording event type and the contact type, name and email selectors from recording settings and its update API. All readers, including the recorder picker and notes setup UI, use the workspace bindings. Keep an explicit `createGuests` opt-in, initially off. An optional company enrichment mapping is valid only for its selected contact type. Feature flags, instructions and retention remain recording settings.

For events of the bound type, the workspace notes binding is authoritative. For a voice agent logging to a different type, recording settings may hold a notes field override keyed by that event type. Validate it with the same nullable, writable, non-core text rule. Without an override the call still logs and captures no notes destination. Adding an override later affects future calls. Present effective destinations as read-only wherever settings show them. An override cannot shadow the workspace binding.

Enqueue and publish against the field captured when the event was logged. Recheck notes enablement and the field's identity, owning event type and compatibility before writing. Disabling notes stops the job. If the captured field became unusable, finish with the existing `failed/write` outcome. Report it on the recording; never redirect the notes to a different field on retry. A schema change need not wait for a meeting, a late transcript or a queued job. This revises the meaning of `notes_field_id` in the [recording notes spec](recording-notes.md). Reads present generated notes only when the job is ready, using the recorded field identity and normal visibility rules. Guest creation uses the current opt-in and current contact binding at write time. The event's existing participant links retain their identities.

## 4. Agent and client experience

Expose the same requirements, initialization status, and current bindings through REST schema discovery and MCP `describe_schema`. Include the accepted field types, flags and the contact label requirement so an agent can construct a valid first request without guessing. On a ready workspace, show stable IDs and current names. The MCP setup guide asks what the business calls its people and interactions, shows the proposed design, then submits one schema change. Explain pending approval using the existing review flow.

REST schema changes, MCP `propose_schema_change`, and the typed SDK proposal method carry the same optional declaration and surface the same issues. Web schema editing uses that API. The CLI's existing `schema` and `schema-changes` inspection and review commands show the requirements, proposed binding changes and server errors. A new CLI schema authoring command is unnecessary. Hosted, operator-created, and self-hosted workspaces follow the same rules.

## 5. Acceptance criteria

- Create a workspace without a template. Calendar and both kinds of memory work. A first proposal containing only Company fails with actionable issues. A single Patient/Consultation proposal passes validation, enters the ordinary approval flow when appropriate, and initializes only on commit. Each bundled template also initializes successfully.
- Through MCP or the SDK, discover the contract, propose business-specific names, and read back the same bindings through REST and CLI. Renaming a field preserves its binding. A field from a different object, a required notes field, or an extra required intake field blocks the change on every write path.
- Create a phone-only contact and store a fact. Change the number and verify the same record still carries the fact. Two contacts may share a phone. Concurrent eligible guest creation by normalized email produces at most one contact. Ambiguous or inaccessible matches follow the existing participant rules.
- Record a scheduled and an unscheduled interaction with no known speaker. Logging precedes notes. Retried logging and notes delivery enrich the original event. A canceled invitation produces no event. Publishing a voice agent with an explicit narrower record scope preserves that scope.
- Race a rebind with approval and recording work using real Postgres. Verify that no invalid mapping commits, pending or late notes use the captured field or report a write failure, a customer call on a custom type honors its override, past events retain their identities, and a published voice agent gains no records. Cover built-in protections and post-change validation in unit tests and the onboarding/review flow in the web suite.

## Existing workspaces

Workspaces initialized before this contract keep access to their existing
CRM schema. Declare the two bindings explicitly to use native recording
or publish a new voice-agent version. An agent can propose the bindings
against the existing types with no schema operations, and an admin approves
the proposal. Recording and retention preferences carry over. Recordings
already underway can finish against the explicitly configured event type
while bindings are pending. Previously published agent versions keep their
event and match fields. No migration infers the workspace bindings from
object or field names.
