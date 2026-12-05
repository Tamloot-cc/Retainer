# Key MCP tools

Your MCP client discovers the tools and input schemas available to its connection. Start with `describe_schema` for workspace-specific object names, fields, and view definitions.

| Task | Tools |
| --- | --- |
| Inspect or initialize the workspace | `describe_schema`, `list_templates`, `apply_template`, `get_guide` |
| Find records | `query_records`, `aggregate_records`, `search`, `get_record`, `get_context`, `list_comments` |
| Read events and memory | `query_records` with object `event`, `get_event_content`, `get_timeline`, `list_facts` |
| Read the calendar | `get_calendar` |
| Inspect saved features | `list_views`, `get_view`, `list_dashboards`, `get_dashboard`, `get_customer_agent` |
| Prepare a dashboard, view, customer agent, or routine | `check_view`, `check_dashboard`, `get_customer_agent_capabilities`, `check_customer_agent`, `prepare_build`, `get_build_status` |
| Write and check a routine | `get_routine_capabilities`, `validate_routine`, `preview_routine`, `get_routine_preview`, `propose_routine` |
| Inspect routine activity | `list_routines`, `get_routine`, `get_routine_run`, `get_routine_job`, `list_enrollments`, `get_enrollment` |
| Prepare approved routine work | `prepare_routine_run`, `prepare_enrollment` |
| Preview destructive record changes | `preview_record_action`, `preview_bulk_delete` |
| Write records and their evidence | `upsert_record`, `upsert_records`, `log_event`, `remember` |
| Upload and download files | `create_file_upload`, `finalize_file`, `get_file`, `download_file` |
| Name the speakers of a recorded meeting | `name_speakers` (after reading it with `get_event_content`) |
| Update the schema | `propose_schema_change`, `move_events` |
| Follow changes to keep a copy in sync | `list_changes`, `get_change` |
| Inspect extensions | `list_extensions`, `get_extension`, `list_extension_connections`, `list_extension_runs`, `preview_extension` |
| Find workspace-specific connection URLs | `list_workspaces` |

Some tools appear only when the server supports them, such as the routine tools. Tools that change a workspace require scopes such as `write` or `schema:write`. Some decisions require a person acting through the web app or a user credential.

Share the returned review link or path after preparing a build, run,
enrollment, or individual record action. The person reviews and confirms
in Retainer under their browser credentials. Routine action preparation
queues no work. For a requested enrollment stop, direct the person to the
enrollment controls on its routine page.

The [agent guide](../agents.md#tools) covers additional tools and their behavior. Use [the API reference](../api/index.mdx) for HTTP clients.
