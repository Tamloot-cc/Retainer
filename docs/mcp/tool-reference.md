# Key MCP tools

Start with `describe_schema` for workspace objects, fields, and views. In a large workspace, pass `objects` to read only the ones you need. Your client discovers the tools and input schemas available to its connection.

| Task | Tools |
| --- | --- |
| Inspect or initialize the workspace | `describe_schema`, `list_templates`, `apply_template`, `get_guide` |
| Find records | `query_records`, `aggregate_records`, `search`, `get_record`, `get_context`, `list_comments` |
| Read events and memory | `query_records` with object `event`, `get_event_content`, `get_timeline`, `list_facts` |
| Find who to assign work to | `list_members` |
| Read the calendar | `get_calendar` (pass `objectTimeZone` to include configured object records) |
| Inspect saved features | `list_views`, `get_view`, `list_dashboards`, `get_dashboard`, `get_voice_agent` |
| Find out why a voice agent's conversation went as it did | `get_voice_conversation` |
| Save or delete a view or dashboard | `check_view`, `save_view`, `delete_view`, `check_dashboard`, `save_dashboard`, `delete_dashboard` |
| Undo a saved view, dashboard or automation change | `undo_change` |
| Make, change and preview a page for people outside the workspace | `list_pages`, `get_page`, `save_page` |
| Publish a page and get its permanent link, for everyone or for a record | `publish_page`, `share_page` |
| Unpublish a page, stop a link, go back a version, delete or restore | `change_page` |
| Read a page's answers | `list_page_answers` |
| Read the workspace's WhatsApp chats | `list_whatsapp_chats`, `get_whatsapp_chat` |
| See whether the WhatsApp page is on, or turn it on or off for an Admin | `get_whatsapp_page`, `set_whatsapp_page` |
| Prepare a draft for the person to look at first | `prepare_build`, `get_build_status` |
| Check a voice agent | `get_voice_agent_capabilities`, `check_voice_agent` |
| Preview a merge or a bulk delete | `preview_record_action`, `preview_bulk_delete` |
| Ask a person to delete records | `request_deletion` |
| Write records and their evidence | `upsert_record`, `upsert_records`, `log_event`, `remember` |
| Link a logged or imported event to records | `link_event` |
| Correct a synced event | `correct_synced_event` (workspace admin with a user credential) |
| Upload and download files | `create_file_upload`, `finalize_file`, `get_file`, `download_file` |
| Name the speakers of a recorded meeting | `name_speakers` (after reading it with `get_event_content`) |
| Update the schema | `propose_schema_change`, `move_events` |
| Follow changes to keep a copy in sync | `list_changes`, `get_change` |
| Inspect extensions | `list_extensions`, `get_extension`, `list_extension_connections`, `list_extension_runs`, `check_inbox_address`, `preview_extension` |
| Install, update, disable or enable a catalogue extension, or change its settings | `install_extension`, `change_extension` |
| Decide a pending value or dismiss a duplicate | `decide_review` |
| Find workspace-specific connection URLs | `list_workspaces` |

Tool availability depends on server features and scopes such as `write` and `schema:write`.

`describe_schema` returns `canActForYourPerson`. When the person turned on **Can act for me** for this connection, the agent makes the decisions they ask for. Without it, builds, jobs and decisions return a link for the person. A few things always take a person: keys, connected apps and accounts, members and roles, another member's account, and permanent deletion. Those answer `person_required`, with the reason, who decides and where.

Making, publishing and sharing a page need only write access. Read `get_guide("pages")` first, or the [Pages guide](../pages.md).

The [agent guide](../agents.md#tools) covers additional tools and their behavior. Use [the API reference](../api/index.mdx) for HTTP clients.

## Automations

Jobs and voice agents share one list. These tools work across both. Use the
Jobs tools below when you need a plan's code.

| Step | Tools |
| --- | --- |
| Find what exists | `list_automations`, `get_automation` |
| See what can be built here | `get_automation_capabilities` |
| Try a voice agent by typing, or a plan on a sample | `preview_automation` |
| Create, edit, restore or start one, and turn it on | `prepare_automation` |
| See what is live, what it waits for and why it stopped | `get_automation_status` |
| Read its emails, chats and calls in one list | `list_automation_conversations` |
| Pause, resume, stop, archive, retry or run one now, or turn one channel off | `request_automation_change` |
| Choose who answers a phone number, or add a web link | `set_voice_line` |
| See what agents changed in the last seven days, and undo it | `list_agent_changes`, `undo_change` |
| Inspect live work | `list_jobs`, `get_job`, `list_job_runs`, `list_job_actions` |

With **Can act for me** on, `prepare_automation` goes all the way to live by
itself, including sends, calls and phone agents. It keeps going after the chat
ends. The person gets an email with a link to pause it. Another member's account
always waits for that member. Without the switch, a change with new power returns
`needsDecision` with a link.

## Agents

Agents work on assignments by themselves, over email, WhatsApp and the phone. These tools exist only on a server
where agents are turned on. Read `get_guide("agents")` first, or the
[Agents guide](../guides/agents.md).

| Step | Tools |
| --- | --- |
| Read reports posted to Home, newest first, optionally by agent | `list_agent_updates` |
| Find an agent | `list_agents`, `get_agent` |
| Make or change one, and go back | `create_agent`, `save_agent_version`, `restore_agent_version` |
| See its versions | `list_agent_versions`, `get_agent_version` |
| Test one version, with nothing sent or written | `test_agent` |
| Turn it on, pause or archive it | `set_agent_state` |
| Give it work | `start_assignment`, `message_agent` |
| Follow the work | `list_assignments`, `get_assignment` |
| Read what was said to people | `list_agent_conversations`, `get_agent_conversation` |
| See what it did and why | `list_assignment_runs`, `list_assignment_actions` |
| Tell it something, or answer its question | `message_assignment`, `answer_assignment_question` |
| Settle a send whose result is unknown | `resolve_assignment_action` |
| End one assignment | `stop_assignment` |

Changes need **Can act for me**, except creating, changing and testing your own drafts. Without
it the tools answer `trust_required` with a link to the page where you do it yourself.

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

Prefer `prepare_automation`, which can turn the plan on by itself. After
`prepare_job`, share the returned browser review link. Say the plan is ready once validation
passes. The signed-in owner starts a one-off in Retainer. An editor or admin
publishes a shared version and the start rules its review shows. A member
whose account it uses allows access through the same review.
