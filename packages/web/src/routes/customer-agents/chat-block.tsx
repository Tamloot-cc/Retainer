import { customerAgentDefinition } from '@retainer/shared';
import { useMutation } from '@tanstack/react-query';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Notice } from '../../ui/index.js';
import { BuildPreview, BuildProblems } from '../builds/preview.js';

export default function CustomerAgentChatBlock({
  code,
  complete,
  streaming,
}: {
  code: string;
  complete: boolean;
  streaming: boolean;
}) {
  const { session } = useWorkspace();
  const prepare = useMutation({
    mutationFn: (definition: ReturnType<typeof customerAgentDefinition.parse>) =>
      api.prepareBuild({ feature: 'customer_agent', definition }),
  });
  if (!complete || streaming) return <Notice>Drafting a customer agent…</Notice>;
  let json: unknown;
  try {
    json = JSON.parse(code);
  } catch {
    return <Notice error>The customer agent draft is not valid JSON.</Notice>;
  }
  const parsed = customerAgentDefinition.safeParse(json);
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
      <BuildPreview
        draftId={prepare.data.draftId}
        feature="customer_agent"
        title={parsed.data.name}
      />
    );
  return (
    <div className="space-y-2">
      <h2 className="text-sm font-semibold">{parsed.data.name}</h2>
      {canMutate(session) && (
        <Button
          size="small"
          variant="outline"
          disabled={prepare.isPending}
          onClick={() => prepare.mutate(parsed.data)}
        >
          {prepare.isPending ? 'Preparing preview…' : 'Prepare preview'}
        </Button>
      )}
      {prepare.error && <Notice error>{prepare.error.message}</Notice>}
      {prepare.data && !prepare.data.ok && <BuildProblems problems={prepare.data.problems} />}
    </div>
  );
}
