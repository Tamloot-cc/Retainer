# Connection options

Connect to `/mcp` over Streamable HTTP. Use browser OAuth in accounts mode or a workspace API key in the `Authorization: Bearer` header. Give each agent its own key and only the scopes it needs.

## A self-hosted instance with an API key

```sh
claude mcp add --transport http retainer http://localhost:8787/mcp \
  --header "Authorization: Bearer ${RETAINER_API_KEY}"
```

For the full Automation lifecycle, use a workspace OAuth connection in accounts mode. API keys and the stdio bridge provide supported reads and standalone checks.

The client must be able to reach the server URL. Use HTTPS for connections beyond localhost.

## Claude on the web

Add `https://retainer.tamloot.cc/mcp` as a custom connector, or your own server's `/mcp` URL in accounts mode. Sign in, select the workspace, and review what the connector can do. The connection only gets scopes the person granting it is allowed to use.

## One connection per workspace

Add a server per workspace at `https://retainer.tamloot.cc/mcp/w/<workspace-id>`, or use your own origin. The URL pins consent and tool calls to that workspace. Call `list_workspaces` to find your URLs.

## Clients that require stdio

Run the local `@retainer/mcp` bridge with `RETAINER_URL` and `RETAINER_API_KEY` in the client’s MCP server environment. It forwards requests over HTTP. See [stdio setup and troubleshooting](../agents.md#over-stdio).

## The Claude Code plugin

Use the optional plugin to connect MCP, load workspace and personal memory at startup, see connection status, and log what Claude learns. See the [Claude Code plugin guide](../agents.md#the-claude-code-plugin).
