# Connect to Retainer Docs

The **Retainer Docs** MCP server lets an agent search and read the public product documentation. It takes no Retainer credentials and has no access to workspace records. Use [the workspace MCP guide](./index.mdx) to connect to a Retainer workspace.

Connect to the hosted server at `https://docs.retainer.tamloot.cc/api/mcp/`:

```sh
codex mcp add retainer-docs --url https://docs.retainer.tamloot.cc/api/mcp/
```

```sh
claude mcp add --transport http --scope user retainer-docs https://docs.retainer.tamloot.cc/api/mcp/
```

To run the docs app yourself, a server-enabled deployment exposes the same endpoint at `/api/mcp/` on its own origin, for example `http://localhost:3000/api/mcp/` for a local copy. Static-only deployments provide the [Markdown index](/llms.txt) and Markdown pages for agents to read directly.

| Tool | Use it to |
| --- | --- |
| `search` | Find relevant guides or API operations by keyword |
| `list_pages` | Browse the documentation index and get page paths |
| `get_page` | Read the Markdown for one page |

Try asking your agent to find the Retainer API authentication guide and read the page it recommends.
