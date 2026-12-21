import { Trans, useLingui } from '@lingui/react/macro';
import { voiceAgentDefinition } from '@retainer/shared';
import { useMutation } from '@tanstack/react-query';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Notice } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { BuildPreview, BuildProblems } from '../builds/preview.js';

export default function VoiceAgentChatBlock({
  code,
  complete,
  streaming,
}: {
  code: string;
  complete: boolean;
  streaming: boolean;
}) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const prepare = useMutation({
    mutationFn: (definition: ReturnType<typeof voiceAgentDefinition.parse>) =>
      api.prepareBuild({ feature: 'voice_agent', definition }),
  });
  if (!complete || streaming)
    return (
      <Notice>
        <Trans>Drafting voice settings…</Trans>
      </Notice>
    );
  let json: unknown;
  try {
    json = JSON.parse(code);
  } catch {
    return (
      <Notice error>
        <Trans>The voice draft is not valid JSON.</Trans>
      </Notice>
    );
  }
  const parsed = voiceAgentDefinition.safeParse(json);
  if (!parsed.success)
    return (
      <BuildProblems
        problems={parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        }))}
      />
    );
  if (prepare.data?.ok)
    return (
      <BuildPreview draftId={prepare.data.draftId} feature="voice_agent" title={parsed.data.name} />
    );
  return (
    <DraftCard>
      <h2 className="text-sm font-semibold">{parsed.data.name}</h2>
      {canMutate(session) && (
        <Button
          touch
          variant="primary"
          disabled={prepare.isPending}
          onClick={() => prepare.mutate(parsed.data)}
        >
          {prepare.isPending ? t`Preparing preview…` : t`Prepare preview`}
        </Button>
      )}
      {prepare.error && (
        <Notice error>
          <Trans>
            Couldn’t confirm the voice preview was prepared. Check the chat for a saved preview
            before trying again.
          </Trans>
        </Notice>
      )}
      {prepare.data && !prepare.data.ok && <BuildProblems problems={prepare.data.problems} />}
    </DraftCard>
  );
}
