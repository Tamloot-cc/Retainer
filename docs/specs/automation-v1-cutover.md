# One-time Automations v1 cutover

The initial transition permits dropping pre-v1 test automations. Run it
in a maintenance window on explicitly inventoried workspaces. Ordinary
migrations create the new schema and never run this reset.

1. Inventory the workspace UUID and exact test plan, Voice, Voice draft
   and incompatible Chat IDs. Include plans that depend on a selected
   Voice. Keep unrelated Chats, records, events, recordings,
   connections and credentials out of the inventory. Save a backup.
2. Stop admissions, workers and relevant webhook/queue consumers. Let
   active conversations and submitted provider effects settle. Resolve
   unknown provider outcomes with evidence before retries or deletion.
   Confirm the old processes stay stopped.
3. Apply the generated schema and runtime grants with `pnpm db:migrate`.
   Write an inventory file with `workspaceId`, `planIds`, `voiceIds`,
   `voiceDraftIds` and `chatIds`. Each list contains UUIDs.
4. With the owner database connection, inspect the scoped inventory and
   blockers, then confirm the exact workspace. The command runs in one
   transaction. It detaches selected assignments without releasing
   numbers from Twilio, fences and purges the selected test plans,
   removes the selected drafts and Chats, and keeps old Voice rows
   when call history may still reference them.

   ```sh
   pnpm --filter @retainer/server exec tsx scripts/automation-v1-cutover.ts --inventory /path/to/test-inventory.json
   pnpm --filter @retainer/server exec tsx scripts/automation-v1-cutover.ts --inventory /path/to/test-inventory.json --confirm-workspace <uuid>
   ```

5. Deploy the matching server, web app and workers. Verify a new setup,
   publish, resume and follow-up edit with synthetic callers, then reopen
   admissions. Keep workers stopped on a failed check, resolve the specific
   failure and repeat the verification. Old workers must stay stopped.

The fixture rehearsal in `test/api/job-calls.test.ts` exercises the scoped
reset against a live test plan, its caller and event, a purchased-number
fixture and an unrelated plan.
