# Key MCP tools

Your MCP client discovers the tools and input schemas available to its connection. Start with `describe_schema` for workspace-specific object names, fields, and view definitions.

| Task | Tools |
| --- | --- |
| Inspect or initialize the workspace | `describe_schema`, `list_templates`, `apply_template`, `get_guide` |
| Find records | `query_records`, `aggregate_records`, `search`, `get_record`, `get_context` |
| Read events and memory | `query_records` with object `event`, `get_event_content`, `get_timeline`, `list_facts` |
| Inspect saved features | `list_views`, `get_view`, `list_dashboards`, `get_dashboard` |
| Prepare a dashboard, view, or routine | `prepare_build`, `get_build_status` |
| Inspect routine activity | `list_routines`, `get_routine`, `get_routine_run`, `list_enrollments`, `get_enrollment` |
| Prepare approved routine work | `prepare_routine_run`, `prepare_enrollment` |
| Preview destructive record changes | `preview_record_action`, `preview_bulk_delete` |
| Write records and their evidence | `upsert_record`, `log_event`, `remember` |
| Name the speakers of a recorded meeting | `name_speakers` (after reading it with `get_event_content`) |
| Update the schema | `propose_schema_change` |
| Find workspace-specific connection URLs | `list_workspaces` |

Tools that change a workspace require scopes such as `write` or `schema:write`. Some decisions require a person acting through the web app or a user credential.

Share the returned review link or path after preparing a build, run,
enrollment, or individual record action. The person reviews and confirms
in Retainer under their browser credentials. Routine action preparation
queues no work. For a requested enrollment stop, direct the person to the
enrollment controls on its routine page.

The [agent guide](../agents.md#tools) covers additional tools and their behavior. Use [the API reference](../api/index.mdx) for HTTP clients.
