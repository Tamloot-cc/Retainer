import { MODEL_USE_NOTICE } from '@retainer/extension';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, canMutate, useWorkspace } from '../api/client.js';
import { extensionAiKey, useExtensionAi } from '../routes/extensions/model.js';
import { Notice, Stack, Switch } from '../ui/index.js';

export function ExtensionAiSetting() {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const current = useExtensionAi(true);
  const save = useMutation({
    mutationFn: (value: boolean) => api.setExtensionAiConsent(value),
    onSuccess: (value) => client.setQueryData(extensionAiKey(session.workspace.id), value),
  });
  return (
    <Stack>
      <Switch
        label={MODEL_USE_NOTICE}
        checked={save.isPending ? save.variables : current.data?.enabled === true}
        disabled={!current.data || save.isPending || !canMutate(session, 'admin')}
        onChange={(event) => save.mutate(event.target.checked)}
      />
      {save.error || current.error ? (
        <Notice error>{(save.error ?? current.error)?.message}</Notice>
      ) : null}
    </Stack>
  );
}
