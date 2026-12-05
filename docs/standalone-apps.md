# Connecting a standalone workspace app

Standalone apps run their own code and keep provider credentials and state. A workspace admin approves the release (`execution: 'standalone'`), schema and views, and read/write grant. Then connect the app to the installation.

In accounts mode, register through the authorization server’s metadata and registration endpoint. Include `https://your-retainer-host/v1` in `resources`. Pin the returned ID as `oauthClientId` in the reviewed manifest before publishing and installing. The ID is part of the review digest and stays fixed across releases. Register exact callbacks and use authorization code with state and PKCE S256.

During authorization and exchange, request the same `/v1` resource and explicit `read`, `write`, and optional `offline_access` scopes. An admin selects an active reviewed installation and sees its actor and requested access. Use separate `/mcp` credentials for person-bound MCP consent.

Use the access token as a bearer credential with REST or the SDK:

```ts
import { RetainerClient } from '@retainer/sdk';

const retainer = new RetainerClient({
  baseUrl: 'https://your-retainer-host',
  apiKey: accessToken, // Historical option name; accepts the REST OAuth bearer token.
});
```

Store refresh tokens securely. Serialize refresh and persist each rotated token. Recreate the SDK client with the current access token after refresh. Installation credentials survive release upgrades that keep the actor and scopes and survive ordinary settings changes. Disable, uninstall, reconnect, or any actor or scope change revokes them. In key mode, an admin chooses a scope subset in Extensions and copies the installation key when it appears.

Writes are attributed to the installation's approved integration or agent actor.
They have workspace-wide access within their approved coarse scopes, without
personal memory or people/key administration. Installer membership changes do
not remove the workspace grant. Hard account deletion can remove library refresh
tokens and require another admin's approval. Admins inspect and revoke credentials
in Extensions; revocation drains admitted API writes. Already-issued short-lived
file URLs retain their documented expiry window.

Keep a permanent submission ID and map it to a Retainer record or event. Reuse a stable idempotency key for retries, and keep the mapping after Retainer’s receipts expire. For transcripts, create an intent, PUT the bytes, finalize, and attach the immutable file ID to an event or record. Ownership and change-feed entries identify the installation.

Ordinary `logEvent` does not replace a changed payload under an existing event ID.
Keep edit/revision policy explicit in the standalone service. Managed-source
attestation, participant matching and atomic source revision
imports require a reviewed hosted adapter and its live lease. An OAuth token does
not fabricate that lease or grant the hosted queue/KV/secret broker APIs.

Declare a sidebar link in the release ([extensions.md](specs/extensions.md) §8). In accounts mode, members open the app with their Retainer account over OpenID Connect. The ID token identifies the person, workspace, role, and installation. Use it for identity and the installation credential for API access.

To let routines call the app, include hosted `tool` functions in the same
release ([extensions.md](specs/extensions.md) §8). Each tool calls the app's own
API with a shared key. The app generates that key during its connection flow
and writes it, with its own API address, to the installation's generated secret
setting using its own credential, so the admin does not copy anything. Tools
stay unavailable until that secret exists and the credential is live. The app
records the tool call ID as its idempotency key and as the actor; Retainer's run
log names the routine behind it. When a tool call leads to a later write, send
that call ID as `Retainer-Caused-By`, so the write cannot trigger the routine
that called the tool ([extensions.md](specs/extensions.md) §9.4). On Compose, a
private app address must be listed in `RETAINER_EXECUTION_API_ORIGINS`.

Verify hosted deployment and provider access separately from local OAuth and fixture tests.
