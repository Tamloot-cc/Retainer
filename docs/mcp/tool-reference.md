# Key MCP tools

Start with `describe_schema` for workspace objects, fields, and views. Your client discovers the tools and input schemas available to its connection.

| Task | Tools |
| --- | --- |
| Inspect or initialize the workspace | `describe_schema`, `list_templates`, `apply_template`, `get_guide` |
| Find records | `query_records`, `aggregate_records`, `search`, `get_record`, `get_context`, `list_comments` |
| Read events and memory | `query_records` with object `event`, `get_event_content`, `get_timeline`, `list_facts` |
| Find who to assign work to | `list_members` |
| Read the calendar | `get_calendar` (pass `objectTimeZone` to include configured object records) |
| Inspect saved features | `list_views`, `get_view`, `list_dashboards`, `get_dashboard`, `get_voice_agent` |
| Find out why a voice agent's conversation went as it did | `get_voice_conversation` |
| Prepare a dashboard, view, or voice agent | `check_view`, `check_dashboard`, `get_voice_agent_capabilities`, `check_voice_agent`, `prepare_build`, `get_build_status` |
| Preview a merge or a bulk delete | `preview_record_action`, `preview_bulk_delete` |
| Ask a person to delete records | `request_deletion` |
| Write records and their evidence | `upsert_record`, `upsert_records`, `log_event`, `remember` |
| Correct a synced event | `correct_synced_event` (workspace admin with a user credential) |
| Upload and download files | `create_file_upload`, `finalize_file`, `get_file`, `download_file` |
| Name the speakers of a recorded meeting | `name_speakers` (after reading it with `get_event_content`) |
| Update the schema | `propose_schema_change`, `move_events` |
| Follow changes to keep a copy in sync | `list_changes`, `get_change` |
| Inspect extensions | `list_extensions`, `get_extension`, `list_extension_connections`, `list_extension_runs`, `preview_extension` |
| Find workspace-specific connection URLs | `list_workspaces` |

Tool availability depends on server features and scopes such as `write` and `schema:write`. Some decisions require a signed-in person.

Share the review link for builds, jobs, and individual record actions. The person confirms in their browser.

The [agent guide](../agents.md#tools) covers additional tools and their behavior. Use [the API reference](../api/index.mdx) for HTTP clients.

## Automations

Jobs and voice agents share one list. These tools work across both. Use the
Jobs tools below when you need a plan's code.

| Step | Tools |
| --- | --- |
| Find what exists | `list_automations`, `get_automation` |
| See what can be built here | `get_automation_capabilities` |
| Prepare a draft, with its voice setup when it needs one | `prepare_automation` |
| Check progress and try it | `get_automation_status`, `preview_automation` |
| Ask to pause, resume, stop, archive or delete one | `request_automation_change` |
| Inspect live work | `list_jobs`, `get_job`, `list_job_runs`, `list_job_actions` |

A person confirms every change in Retainer. An agent can't publish.

## Jobs authoring

On a Jobs-enabled workspace, connect over OAuth as a member with write access
to prepare drafts. Use `get_job_capabilities` for the schema, supported
operations, and available account-bound tools.

| Step | Tools |
| --- | --- |
| Find a plan | `list_job_plans`, `get_job_plan` |
| Read the editable definition and current base | `get_job_plan_for_edit` |
| Stage a one-off, shared plan, edit, or refinement | `prepare_job` |
| Check validation and review state | `get_job_draft_status` |
| Dry-run the exact validated version with sample input | `preview_job_plan`, `get_job_preview` |

Send the full version to `prepare_job`, with a short `name` (at most 60
characters, such as "Pre-treatment reminders") and a `description` of what
the job does, for whom and when it stops. A one-off includes `input` and may
include `focusRecordId`. A shared edit sends
`target: { planId, expectedActiveVersionId }`. When refining an unapproved
draft, check its status by `draftId` and send `revisesDraftId` with the complete
revision. Use an optional `idempotencyKey` to retry the same preparation.

Work on many records is one job per record. A shared plan proposes triggers
that start them: a `schedule` with `records` (a sweep: one job for each
matching record without a live one), a `record_change` with a `filter`, or a
`record_event` start with a `focus`. The version's `rules` say when to stop
(`stopWhen`, a filter on the job's record) and how far apart sends to one
record must be (`sendGapHours`). `get_guide("jobs")` teaches the pattern.

Share the returned browser review link. Say the plan is ready once validation
passes. The signed-in owner starts a one-off in Retainer. An editor or admin
publishes a shared version and the start rules its review shows. A member
whose account it uses allows access through the same review.
