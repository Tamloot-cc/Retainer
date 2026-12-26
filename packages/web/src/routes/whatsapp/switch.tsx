import { useLingui } from '@lingui/react/macro';
import { useMutation } from '@tanstack/react-query';
import { api, useWorkspace } from '../../api/client.js';
import { isolate } from '../../locales/format.js';
import { Notice, Switch } from '../../ui/index.js';
import { QueryError } from '../state.js';
import { useKeepWhatsAppPage, useWhatsAppPage } from './state.js';

/** An Admin's switch for the page. A workspace without WhatsApp sees it only to turn it off. */
export function WhatsAppPageSwitch() {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const page = useWhatsAppPage();
  const keep = useKeepWhatsAppPage();
  const set = useMutation({
    mutationFn: (on: boolean) => api.setWhatsAppPage(on),
    onSuccess: keep,
  });
  const workspace = isolate(session.workspace.name);
  if (page.error && !page.data)
    return (
      <QueryError
        error={page.error}
        title={t`Couldn’t load the WhatsApp page setting`}
        retry={() => void page.refetch()}
        retrying={page.isFetching}
      />
    );
  if (!page.data || (!page.data.on && !page.data.numbers.some(({ connected }) => connected)))
    return null;
  return (
    <>
      <Switch
        variant="card"
        label={t`WhatsApp page`}
        description={t`Everyone in ${workspace} will see the chats on these numbers.`}
        checked={set.isPending ? set.variables : page.data.on}
        disabled={set.isPending}
        onChange={(event) => set.mutate(event.currentTarget.checked)}
      />
      {set.error ? <Notice error>{t`Couldn’t change the WhatsApp page. Try again.`}</Notice> : null}
    </>
  );
}
