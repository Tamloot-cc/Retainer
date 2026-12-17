# Identity and channel adapters

## Configure the single identity

Copy [identity.example.json](identity.example.json) to a private path, normally `~/.config/retainer-eval/identity.json`. It identifies a dedicated test phone and test mailbox. The profile carries account references and capability evidence, never access tokens or passwords. Use the current authorized connector or provider credential separately.

The profile capability values are `send` and `receive` for WhatsApp and email, and `dial`, `answer`, and `two-way-audio` for voice. Use an ISO 8601 timestamp for each `verified_at` after checking the actual account. Required capability checks are:

- WhatsApp: send a normal person-initiated message, receive a reply, verify the sender number, destination, and provider IDs. If the adapter only supports business templates or replies within a session window, record the restriction and which paths it prevents.
- Voice: originate an actual PSTN call with the identity's caller ID, receive and answer a call to the same number, observe two-way audio, call status and transcript.
- Email: originate a message from the same address stored on the person, receive replies to that address and correlate the thread.

A regular mobile number with a WhatsApp client and a programmable calling adapter is one possible arrangement. A programmable number with an eligible WhatsApp sender is another, subject to actual initiation behavior. Check actual capabilities before treating one number as ready. A verified outbound caller ID alone does not establish incoming-call control. Do not reconfigure someone else's phone, shared mailbox, production line, or existing routing to provision the identity.

Record verified capabilities and timestamps in the profile after observing them. A partially configured identity can be used to diagnose setup, including an explicit `--voice-probe` lock for verifying a dedicated programmable number. Full cross-channel live journeys require the validated unified profile and exclusive claim.

## Exclusivity

`scripts/eval-session.py` uses a per-phone lock under the local private configuration directory. All sessions on this evaluator host must use the same directory. If the identity is shared across machines, use a single controller host or a shared atomic lock store. Use:

```sh
python3 scripts/eval-session.py validate --profile /path/to/identity.json
python3 scripts/eval-session.py claim --profile /path/to/identity.json --workspace WORKSPACE_ID --run-id RUN_ID
python3 scripts/eval-session.py check --profile /path/to/identity.json --workspace WORKSPACE_ID --run-id RUN_ID
python3 scripts/eval-session.py release --profile /path/to/identity.json --workspace WORKSPACE_ID --run-id RUN_ID
```

Run the commands from the skill directory or use absolute script paths. Keep the same claim across calls, messages, automation execution and sequential personas. An existing claim must be respected. If a controller died, verify that its test calls, routing, jobs and other operations have settled before recovering its claim. Retain the run ID for recovery. The local lock coordinates skill users. Provider account control also needs to be exclusive throughout the run.

## Person record and reset

Read Retainer schema and the workspace's person/contact object definitions. Search exact normalized phone and email independently, inspect all matches and linked activity, and confirm ownership. Create a synthetic person through the normal write path with the configured phone and email. Avoid duplicate or conflicting identity records.

For a clean scenario, snapshot the previous result and inspect deletion impact. Stop evaluator-owned pending jobs before removing related artifacts. Use supported record and history cleanup mechanisms and review flows, limited to the evaluator-owned synthetic data and authorized scope. Recreate the person with the same contact identifiers if needed. Inspect related activities, facts, tasks, appointments, provider threads, external test bookings, and automation enrollments. Read back the person match, timeline, pending jobs and context to verify what changed. Soft deletion may preserve history; provider conversation windows and old provider messages may persist independently. Set new provider cursors and record residual context. Do not assume a new record ID resets external or historical context. If fresh history is essential and cannot be isolated, mark the assertion blocked and preserve evidence for triage.

For a continuity scenario, retain the person and prior facts. Use new cursors for evidence while allowing genuine prior context to influence the automation.

## WhatsApp and email

Discover connected tools that act as the evaluator identity, such as WhatsApp MCP and mailbox MCP or provider APIs. Verify the account's actual phone/email matches the profile, then select the actual workspace destination from its published channel configuration. Use normal sends and replies. Capture the message IDs/timestamps and the observed responses, and independently check the workspace's received activity. Do not originate messages to unverified destinations or use the workspace's sending credentials as the customer.

For delayed/no-response scenarios, observe incoming messages without replying until the scenario calls for it. For a missed-call scenario, leave the evaluator line unanswered or use a verified busy/no-answer adapter and observe the actual provider result. Use thread-specific replies where applicable. Avoid modifying shared mailbox state. If the evaluator identity has other traffic, correlate by exact endpoints and baseline cursor.

## Voice

Discover the workspace's published inbound number and outbound caller ID. Use the configured voice adapter to call that workspace number and answer only that workspace caller. Observe call status and conversation media. The bundled Node adapter is based on the Twilio PSTN bridge with two conversation modes:

- **Adaptive (default for persona stress evals)** — OpenAI `gpt-live-1.1` over its Live WebSocket, streaming G.711 mu-law audio at 8 kHz directly in both directions. The model hears the other party while speaking, adapts to replies, and has no backend tools. Configure the customer's `persona.instructions`, Live `persona.voice`, language, and a spoken `finishAfterCustomer` pattern. Keep expected workspace behavior and the grading rubric separate from the persona prompt. See [live-voice-case.example.json](live-voice-case.example.json).
- **Scripted (precise regression tests)** — macOS `say`, timed playback, and `gpt-4o-mini-transcribe` for transcript-gated turns. See [voice-case.example.json](voice-case.example.json).

Both directions use the same Twilio API. The adapter temporarily configures a signed webhook on the evaluator-owned number only for answering, validates caller/callee and restores the idle webhook. In adaptive mode it records timed native Live transcript fragments, model session ID and close/usage evidence, and separately transcribes the captured input/output audio using `gpt-4o-mini-transcribe`. Use the separately transcribed audio and provider recording as independent evidence alongside the Live transcript. A model-generated utterance can be interrupted before being heard; use the provider-side transcript/recording where available to verify delivery.

When needed, run the dependency installation yourself in the skill's scripts directory using `npm ci --ignore-scripts`. Run `npm test` there to validate identity locking and both case modes without provider effects. Runtime requirements are Node, FFmpeg and cloudflared. macOS `say` is required only for scripted calls. Set Twilio credentials using `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`, or configure the profile's AWS secret reference with those JSON keys in lowercase. Set `OPENAI_API_KEY` for GPT-Live 1.1 and the independent transcription pass. Verify the number is owned by the account and its configured idle route matches the profile exactly before calling. Use only synthetic speech. See [voice-case.example.json](voice-case.example.json).

After acquiring a claim, invoke:

```sh
node scripts/voice-eval.mjs check /path/to/case.json /path/to/identity.json WORKSPACE_ID RUN_ID /private/run-directory
node scripts/voice-eval.mjs dial /path/to/case.json /path/to/identity.json WORKSPACE_ID RUN_ID /private/run-directory
node scripts/voice-eval.mjs answer /path/to/case.json /path/to/identity.json WORKSPACE_ID RUN_ID /private/run-directory
```

The `check` command validates the claim, profile and case without provider effects. The case's target number must be independently verified against the target workspace and direction. `answer` logs when ready, then the controller triggers the workspace's outbound call. For `dial`, the adapter originates the call from the test number. In adaptive mode the model responds to the actual audio and a farewell pattern closes the call after the final speech is played. In scripted mode configurable regex gates drive conditional responses. Both modes accept workspace transcript assertions via `mustHear`; adaptive mode also accepts customer transcript assertions via `mustSay`. Inspect the generated report and transcript, including early hangup, silence, failed gates and webhook restoration. Missing transcription or absent speech must be treated as missing evidence. A script completion verdict alone is insufficient for evaluating the automation's conversation quality or CRM effects. If the adapter is interrupted and restoration fails, inspect the recorded backup and current route before restoring the evaluator-owned line. Other voice adapters may be used when verified against the same contact identity.

### Voice-only readiness probe

Use this only when verifying a dedicated test number before unifying the identity. The temporary probe profile requires `phone` and the `voice` object (adapter, same phone, account reference and expected idle webhook). It need not claim verified capabilities before evidence exists. Pass `--voice-probe` to every `eval-session.py claim/check/release` invocation and as the final argument to `voice-eval.mjs` for check/dial/answer. This uses the same per-phone lock as a full workspace run. The probe cannot certify WhatsApp or email identity readiness.

For a dial probe, choose a verified test workspace line and an informational synthetic conversation. For an answer probe, use a controlled caller whose number matches the case's allowed workspace number. The caller can be a provider-side fixture for testing the bridge alone, or a genuine Retainer outbound job for testing the whole automation. Report exactly which source was used. Confirm the voice session finalized, both speakers were independently transcribed, call endpoints/status are correct, and the evaluator route was restored.

### Verified implementation

On 2026-12-17 the adaptive adapter passed a real Hebrew call to a test clinic workspace reception agent and an English incoming call from a controlled Twilio caller fixture. The Hebrew customer recovered after interruptions, asked a follow-up about Friday hours, declined a callback and completed the call. The English customer chose the available afternoon time and confirmed it. Actual received speech was checked against the independent two-channel provider recording, both Live sessions finalized, and the test line's idle webhook was read back and confirmed. The Retainer reception conversation was also linked to the test person.

On the verification host the dedicated voice profile is stored at `~/.config/retainer-eval/voice-probe.json` and includes an evidence reference. Use it for a voice-only probe with the explicit scope above. A full cross-channel run still requires verified WhatsApp and email bindings to the unified identity. The English answer verification used a controlled caller fixture; exercising a workspace's own outbound automation is a separate journey.

The live transport uses the [OpenAI Live WebSocket protocol](https://developers.openai.com/api/docs/guides/voice-websockets) and model `gpt-live-1.1`. The adapter captures provider call IDs, audio for each direction, independently generated transcripts, timed Live transcript fragments, the Live session ID and usage, and terminal reason. Keep the judge independent of the persona.
