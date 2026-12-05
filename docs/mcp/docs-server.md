# Connect to Retainer Docs

Use **Retainer Docs** to search and read public documentation without credentials. For workspace records, [connect through workspace MCP](./index.mdx).

Connect to the hosted server at `https://docs.retainer.tamloot.cc/api/mcp/`:

```sh
codex mcp add retainer-docs --url https://docs.retainer.tamloot.cc/api/mcp/
```

```sh
claude mcp add --transport http --scope user retainer-docs https://docs.retainer.tamloot.cc/api/mcp/
```

Self-hosted server builds serve `/api/mcp/` on their own origin, such as `http://localhost:3000/api/mcp/`. For static builds, start with the [Markdown index](/llms.txt).

| Tool | Use it to |
| --- | --- |
| `search` | Find relevant guides or API operations by keyword |
| `list_pages` | Browse the documentation index and get page paths |
| `get_page` | Read the Markdown for one page |

Try asking your agent to find the Retainer API authentication guide and read the page it recommends.
