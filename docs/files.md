# Files

File bytes live outside Postgres. A `files` value is an ordered, deduplicated list
of up to 20 ready immutable file IDs; assertions and history retain those IDs.
Files are neither searchable, filterable, unique nor usable as labels. The base
conversation type has a `transcript` files field with a permanent universal ID.
Personal-memory attachments are not supported.

## API and SDK

1. `POST /v1/files/intents` with `Idempotency-Key` and
   `{name, mediaType, bytes, sha256}`. SHA-256 is lowercase hex. Default maximum is
   25 MiB, with a 1 GiB quota and 10,000 retained active objects per workspace.
   Concurrent reservations serialize; quota failures return 429.
2. PUT bytes to `upload.url` with `upload.headers`. The URL expires within five
   minutes. It cannot overwrite an existing object. Do not place bytes or base64
   in a JSON request, assertion, job or log.
3. `POST /v1/files/:id/finalize`. Retainer checks object existence, exact size,
   SHA-256, media type and ownership. A pending object cannot be attached.
4. Write the returned ID in a normal assertion, for example
   `{attachments: [fileId]}` or a conversation's `transcript` field. A run may
   finalize and attach only its own installation's uploads. Revoked runs cannot
   finalize. Unattached uploads remain private to their originating credential.
5. `GET /v1/files/:id` returns metadata only when a currently visible record
   references the file, including retained assertion history. Record merges keep
   that association through the assertion. `POST /v1/files/:id/download` checks
   current visibility and issues a download lasting at most 60 seconds.

The SDK exposes `createFileIntent`, `finalizeFile`, `file` and `downloadFile`. MCP exposes `create_file_upload`, `finalize_file`, `get_file`
and `download_file`, with the same services and scopes. Neither accepts a
workspace selector or file bytes. The web field editor uploads and verifies
before saving an assertion, blocks Save while uploading, and offers attachment
downloads. HTML/SVG and other unsafe content are never rendered inline.

## Local service and Compose

The optional `docker/compose.files.yml` overlay adds a dedicated byte service and
private volume, plus a storage worker. The byte service has no database URL,
CRM credential, Docker socket or extension volume mount. Only opaque random
object keys become filesystem paths; client filenames never select paths.
Upload tickets are action/key/expiry/metadata bound HMACs. The service streams
bounded uploads to private temporary files, verifies their digest/length, then
publishes them exclusively. It is non-root with a read-only root filesystem.

Set a strong external base64 `RETAINER_FILE_SIGNING_KEY` on the API, byte service
and storage worker. Set `RETAINER_FILE_PUBLIC_ORIGIN` to the browser-reachable
file origin and `RETAINER_PUBLIC_ORIGIN` to the API origin for exact CORS. The
local defaults use API port 8787 and file port 8788. The internal control origin
is `http://file-bytes:8790`; API clients cannot choose it. The storage worker waits
for healthy API initialization, avoiding concurrent first-boot migrations.

```sh
docker compose -f docker/compose.yml -f docker/compose.files.yml up --build
```

To combine first-party execution and files, also include
`docker/compose.extensions.yml` and `docker/compose.extension-files.yml`. The
latter gives only the egress proxy access to the file bridge and allows the exact
file-service authority. Runs still have no file-volume, host, DB or raw internet
access. File uploads/downloads use their signed transfers through that proxy.

Relevant operator settings:

- `RETAINER_FILE_STORAGE`: `local` or `s3`; unset means unavailable.
- `RETAINER_FILE_PUBLIC_ORIGIN`, `RETAINER_FILE_CONTROL_ORIGIN`, and
  `RETAINER_FILE_EXECUTION_ORIGIN`: public, trusted control and runner transfer
  origins. The final two default to the public origin.
- `RETAINER_FILE_SIGNING_KEY`: local ticket key, outside the database.
- `RETAINER_FILE_STORAGE_ID`: stable local-volume identity, default `local-v1`.
- `RETAINER_FILE_QUOTA_BYTES`: quota per workspace, default 1 GiB.
- `RETAINER_FILE_S3_BUCKET`: dedicated private bucket for the S3 adapter.

Stored objects and deletion obligations retain their storage identity. Switching
backends does not silently claim that old storage was erased; retain a worker for
each old backend through migration. The current service configures one backend.

## S3

The open-source S3 adapter uses immutable conditional PUTs with signed size,
media type and SHA-256, SSE-S3, HEAD verification, and attachment-only downloads.
It enumerates and removes content-bearing retained versions during deletion.
Executions receive signed URLs, never bucket credentials. API and maintenance
roles need separately scoped permissions for their dedicated bucket. Hosted
bucket/IAM/CORS/scheduling configuration belongs in `retainer-cloud` and remains
unverified in a live AWS environment in this implementation milestone.

The conditional-write and checksum contracts follow AWS's
[PutObject API](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html)
and [HeadObject API](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html).
Local tests verify the signed request policy; they are not a live S3 test.

## Recordings: joins, long addresses and byte ranges

Recording audio uses the same storage, not the `files` table
([recording spec](specs/recording.md) §5). Three operations exist for it:

- **`join(parts, target)`** concatenates stored parts into one new object and
  returns its size and SHA-256. It first checks that every part is stored with
  its size and hash and reports the indexes that are not, so a part that has
  not arrived yet is waited for. The local byte service appends the parts on a
  control request whose body is bound to its signed ticket; the S3 adapter
  streams them into one multipart upload (buffered to at least 5 MiB a part),
  checks each part's hash, and completes it with `If-None-Match: *` so a join
  never overwrites. No transcoding: the parts are slices of one audio file.
- **Long-lived addresses.** A part's upload address and a playback or
  provider address last an hour, against the 60 seconds of a file download,
  because a part may wait on a slow connection and a speech provider reads
  the audio later.
- **Byte ranges.** A playback address answers `Range` requests (206) and is
  served inline with the recording's media type, so a player can seek. The
  local byte service allows the `range` header across origins.

Parts are erased once the join succeeds, and the joined audio when its event
is deleted, when Keep audio is due, or when a person erases it, all through
the deletion obligations below.

## Retention and deletion

Unattached pending/ready objects expire after 24 hours. Collection holds file row
locks and rechecks every retained assertion reference, including superseded or
rejected claims; it cannot race a successful attachment into deleting its bytes.
A current-field clear or a record's soft deletion does not discard its history.

Expiry queues opaque deletion obligations for the file worker. A failed
storage operation keeps a durable pending obligation with a safe error code
and retry delay.

Workspace cascades preserve those obligations independently of the deleted
workspace. A discovery-only role returns due tenant IDs, including deleted
tenants; storage calls run outside DB transactions. Leases and fences prevent a
replaced worker from falsely acknowledging completion. No filename, transcript
or credential enters the deletion job.

Deletion removes all content bytes and content-bearing retained versions. An
opaque zero-byte barrier may remain under the random object key: it prevents a
previously signed or already-started upload from recreating deleted content.
Concurrent reclaimed workers retain each other's barriers. Storage lifecycle
rules must preserve that protection; a delete followed by a late upload is not
successful deletion. Already-issued downloads have a maximum 60-second
window. Managed ingestion uploads additionally require a local source item prepared
by the live item job attempt. The managed source
primitives are implemented; no provider integration is advertised yet.

## Verification

`pnpm test:files:compose` uses disposable Compose resources, a real volume and
Postgres, public API upload/finalize/assertion/download, immediate authorization
revocation, scheduled deletion of an expired upload and late-upload rejection. Build
`retainer:files-review` from `docker/Dockerfile` first. This command removes only
its own project and volumes. Integration tests also cover quota races, cross-
workspace/installation ownership, revocation, retained history, record merges,
orphan/attachment races, MCP and workspace cascades.

When isolated extension runners upload files, also use
`docker/compose.extensions-files.yml`; it gives only the trusted proxy an exact
private byte-origin exception. See [execution networking](extensions-execution.md#isolated-transcript-uploads-with-local-file-storage).
`pnpm test:extensions:files` verifies this path from a signed public callback to a
finalized source-bound transcript and authorized download with real Compose
services.
