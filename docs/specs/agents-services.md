# Agents: outside services

**Status** · Proposed, 2027-01-02. It adds to [Agents, rebuilt](agents-rebuild.md)
§4, §8 and §9. It describes the code as it will be after
`feat/agents-more-capable` (web search and fetch, longer runs).

## 1. The idea

A **service** is an address outside Retainer that the workspace's agents may
call, with its key. There are two kinds:

- **`mcp`**: a remote MCP server. Its tools become the agent's tools.
- **`api`**: an HTTP API. It gives the agent one tool, `request`.

Everything else is the same for both: the key, how an agent lists it, how code
calls it, the action log, tests and limits. A member's own agent sets services
up through MCP or the CLI. There is no new screen.

The word is not "connection", which Retainer already uses for a member's
extension account and for an agent connected to the workspace.

## 2. Decisions for the owner

| # | Decision | Recommended | The other choice |
| - | -------- | ----------- | ---------------- |
| 1 | **May your agent pass on a key it cannot see?** [Agent trust](agent-trust.md) §4 says a person enters a provider's key | Yes, in the CLI: the agent names an environment variable or a file, and the value never enters the chat. §4 there gets this exception | Only a person types it, at a hidden prompt |
| 2 | **What is a call that is not known to only read?** | A **write**: never repeated blindly, held in a test, and free of the limits on messages (§6) | A **send**, as first suggested. Each new issue or row would then use up the assignment's messages and wait for the gap between them |
| 3 | **Who may add a service?** | Any Editor, for the whole workspace. Every Editor's agents may then use it | Admins only, as for extensions |
| 4 | **Services that need OAuth** | Not in the first version (§9) | Now. It needs sign-in pages, token refresh and an owner for each service |
| 5 | **Who can set a key without the CLI?** In Claude Desktop or the Assistant, everything else works | Nobody yet. The agent gives the person the command to run | A page with one field. It is small, but it is a screen |

## 3. What is stored

One row per service. It belongs to the workspace, not to a member.

| Field     | Meaning |
| --------- | ------- |
| `name`    | `linear`. Lowercase, up to 20 characters, unique, and fixed: it starts the tool names |
| `kind`    | `mcp` or `api` |
| `url`     | `https` only. For an API, the base that every path is added to |
| `headers` | Sent with every call and readable by everyone. `{secret}` marks where the key goes. With a key and no such header, it is `Authorization: Bearer {secret}`. An `Authorization` header without `{secret}` is refused, so a key is not saved in the open |
| `notes`   | For an API: what the agent should know to call it. It becomes the tool's description |
| `effects` | Corrections to what a tool does: `{ "SearchEntities": "read" }` (§6) |
| `tools`   | For MCP: the saved tool list, when it was read, and the last error |

**The key is kept apart,** in its own table that only the secret broker's
database role can read, encrypted as extension secrets are today. One service
has one key. Reads say that a key is set, when and by whom, never its value.

**A key stays with its host.** Changing the `url` to another host deletes the
key. Otherwise anyone who can edit a service could send its key to themselves.

**Removing** a service stops its calls at once. It can be restored for 30
days, then the row and the key are deleted.

Any member can read services. Changing or trying one takes an Editor, or an
agent that acts for one, like saving an agent that is on. There is no approval.

## 4. Setting one up

The same five operations exist in MCP, the CLI, REST (`/v1/services`) and the
SDK.

| MCP              | CLI                                 | What it does |
| ---------------- | ----------------------------------- | ------------ |
| `list_services`  | `service list`, `service show`      | All services, or one with its tools, their schemas, its last error and the agents that use it |
| `save_service`   | `service save`                      | Adds or changes one. For MCP it connects and returns the tools. Saving with no change reads the list again |
| No tool          | `service secret`                    | Sets the key. For MCP it then reads the tools |
| `try_service`    | `service try`                       | Makes one real call and returns the result. It is in no assignment's log |
| `remove_service` | `service remove`, `service restore` | Removes one, or brings it back |

**How a key gets in.** Only through the CLI or the REST route behind it:

- `--secret-env NAME` or `--secret-file PATH`: the agent runs the command and
  sees the name, not the value.
- `retainer service secret linear`: a hidden prompt for the person. In Claude
  Code they type it with `!` in front.

MCP tools have no field for a key, because their input is part of the chat. When
a service needs one, the answer says which command sets it. If a service repeats
the key in an answer, it becomes `[secret]` before anything is saved or shown.

### Example: Linear's MCP server and a shipping API, by CLI

```sh
retainer service save linear --mcp https://mcp.linear.app/mcp --secret-env LINEAR_API_KEY
retainer service show linear
retainer service try linear SearchEntities --file search.json

retainer service save shipping --api https://api.shipping.example/v2 \
  --header 'X-Api-Key: {secret}' --notes-file shipping.md --secret-env SHIPPING_KEY
echo '{"method":"GET","path":"/rates","query":{"zip":"69978"}}' |
  retainer service try shipping request --file -

retainer agent save <agent> --file agent.json   # its definition now lists both
```

### The same by MCP

```text
save_service { name: "linear", kind: "mcp", url: "https://mcp.linear.app/mcp" }
  → { tools: [], error: "Linear asks for a key.",
      fix: "Your person runs: retainer service secret linear" }
save_service { name: "linear" }          → the tools, with what each one does
try_service  { name: "linear", tool: "SearchEntities", input: { … } }
save_service { name: "shipping", kind: "api", url: "https://api.shipping.example/v2",
               headers: { "X-Api-Key": "{secret}" }, notes: "GET /rates?zip= …" }
save_agent_version { agentId, definition: { …, services: [ … ] } }
```

## 5. Using one in an agent

A definition lists services by name:

```json
"services": [
  { "name": "linear", "tools": ["SearchEntities", "CreateIssue"] },
  { "name": "shipping", "codeOnly": true }
]
```

- Without `tools`, the agent gets all of them, also ones the server adds later.
- `codeOnly` keeps them from the model, as for extension tools.
- The model sees `linear__SearchEntities`. Characters a model provider refuses
  become `_`, and a long name is shortened. `service show` gives the final name.
- Code calls the same name, with a step name first like every `ctx` call:
  `await ctx.linear__CreateIssue('issue', { … })`.

Saving warns when the tool definitions pass about 20,000 tokens: choose `tools`.

### How an API call looks to the model

| Option | For | Against |
| ------ | --- | ------- |
| **One `request` tool per service** | No setup per endpoint. The model works from the notes, as Claude Code does with `curl` | The model can get a path or a body wrong, and reads the error |
| Described calls, one tool per endpoint | Exact inputs | A second way to define tools. The builder writes a schema for each endpoint |
| Only from code | Exact | Every small lookup needs code and a check |

**Chosen: the `request` tool.** Where a call must be exact, the builder sets
`codeOnly` and writes a tool in the agent's code that calls
`ctx.shipping__request`. Agents already get exact tools that way.

`request` takes `method`, `path`, `query`, `body` and `reads` (§6). The path
cannot leave the service's base URL. An object body goes as JSON, or as a form
when the service's `Content-Type` header says so. The result is `status`, a few
useful headers and `body`.

## 6. Reads, writes and sends

The action log needs to know this before a call leaves.

| Call | Counts as |
| ---- | --------- |
| MCP tool marked `readOnlyHint: true` | read |
| Any other MCP tool | write |
| API `GET` or `HEAD` | read |
| Any other API method | write, or read when the call says `reads: true`, as for a search by `POST` |
| Anything named in the service's `effects` | what it says there: `read`, `write` or `send` |

- **A read** may be asked again after a crash, and really runs in a test.
- **A write** is saved before it leaves and is not repeated. A test holds it. It
  counts toward the run's 100 writes and sends.
- **A send** is a write that reaches a person, such as an SMS. It also uses the
  assignment's sends and obeys the stop rule and the gap. Only the builder can
  know this, so the guide tells them to set it.

The hint is optional and comes from the server. We trust it, because a member
chose the server, and `reads: true` trusts the agent the same way. A wrong one
means a real call in a test, or a repeated one after a crash.

## 7. When things go wrong

| What happens | Result |
| ------------ | ------ |
| The service answers with an error (4xx, or an MCP tool error) | The call failed, and the agent reads the service's own message. For a 429 it also reads how long to wait |
| A write gets no answer, a timeout or a 5xx | **Unknown** (§9 of the design). Other writes to that service in this assignment are refused until the agent checks and settles it with `action_resolve`, or a member does |
| A read gets none | Tried once more, then failed. The agent goes on or sets a wake-up |
| The address could not be reached at all | Failed: nothing left |
| The key is missing or refused | Failed, naming the service. Retainer does not turn the agent off |
| No answer within 60 seconds | As above for a read or a write. `try_service` waits 25 seconds, because a hosted request ends at 30 |
| A large answer | Reading stops at 5 MB. The model gets 60,000 characters and a note that it was cut. Code gets an error that says to ask for less, as today |
| An image or a file | Its type and size, not its content |

**A server that is down never stops a run.** Runs use the saved tool list and
do not contact the server until the agent calls it.

**When the tools change.** The saved list is read again when someone saves the
service, and when the server says a tool is unknown or its input is wrong. The
agent reads that error at once and gets the new list at its next run. Code
written for an old schema fails as any code does, and `service show` lists the
agents to repair. Retainer leaves checking inputs to the server.

**One bad tool must not break an agent.** A model provider refuses a whole
request for one tool it cannot accept, so such a tool is left out, with the
reason. What a service returns is data, not instructions, as with email.

## 8. Where the call runs

Our own client makes every call, with the MCP SDK already installed
(`@modelcontextprotocol/client` 2.6). It must be set to detect the protocol
version: the 2026-07-28 revision dropped the opening handshake, and the SDK
assumes the older one. Mastra adds nothing, as our server carries out the calls.

**Why not let Anthropic call the MCP server.** Our model proxy would let it
through, but the call would happen before the decision is saved. A test could not
hold it, a crash could repeat it, the key would go with every model request, and
neither code nor APIs could use it. Anthropic also excludes it from zero data
retention. Web search goes that way because it only reads and needs no key.

**Self-hosted**, the server process makes the call. Keys need
`RETAINER_EXTENSION_SECRET_KEYS`, as extension secrets do. Services without a
key work without it.

**Hosted**, two facts decide the place:

- The **`api`** function carries out tool calls. It has no way out to the
  internet, and 29 seconds.
- The **`agents`** function already has a way out: HTTPS through the NAT gateway,
  which it uses for the model proxy. It has 900 seconds.

So the `api` function saves the action and wakes `agents`, which makes the call
and saves the result. Functions of an agent's code are queued this way today.
A call made by code is carried out by the worker already waiting for that code,
as `ctx.model` is, so full workers cannot block each other. Saving, trying and
setting a key invoke `agents` directly and wait.

**The change in `retainer-cloud`:** two environment values on the `agents`
function, the secret broker's database address and the encryption keys. The
`extensions` function has both. No new function, role, network or route. This
relies on the hosted model proxy being on, which is what gives `agents` its way
out. Each execution may open one more database connection, so check the limit
noted in `agents.tf`.

**Addresses.** Every connection goes through `egress/policy.ts`, which refuses
private addresses and pins the one it checked. This matters because `agents` is
inside our network. A redirect to another host is refused, so no key follows it.

## 9. OAuth

It can wait. Of seven popular servers whose docs were read on 2027-01-02, five
take a key in a header: Linear, GitHub, Stripe, Exa, and Notion on its business
plans. Sentry and HubSpot document only OAuth.

The SDK does discovery, PKCE, the code exchange and the refresh. We would add:

- a sign-in link, a callback route and its saved state;
- registration with each provider, and a public document that describes us;
- token storage with one refresh at a time, and a "reconnect" state;
- **an owner.** A person signs in as themselves, so the service is no longer the
  workspace's. It then needs the rules extension accounts have.

The last one changes the concept, so it should follow a real case. Nothing here
blocks it: a token takes the key's place.

## 10. What a person sees

No new screen. The agent's **Setup** lists its service tools with its other
tools. An assignment shows each call with its input and result, and an unknown
write appears where unknown sends do, to be settled there. To add, change or
remove a service, a person asks their agent.

## 11. Left out on purpose

Each waits for a real case.

- OAuth, and services owned by one member.
- MCP servers that run as a local process, and everything in MCP besides tools.
- A catalogue of services, importing an OpenAPI file, and described calls.
- Service tools during a phone call. The run after it can use them.
- Private addresses, such as a server on a self-hoster's own network.
- Loading tools only when needed, approvals, limits per service, and automatic
  repeats of writes.
