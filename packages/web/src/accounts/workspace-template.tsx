import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { account } from '../api/account.js';
import { QueryError } from '../routes/state.js';
import { Label } from '../ui/index.js';
import { NativeSelect } from '../ui/native-select.js';

export function WorkspaceTemplateField() {
  const { t } = useLingui();

  const templates = useQuery({
    queryKey: ['workspace-templates'],
    queryFn: account.templates,
    staleTime: Infinity,
  });
  return (
    <>
      <Label>
        <Trans>Template</Trans>
        <NativeSelect name="template">
          <option value="">
            <Trans>Empty workspace</Trans>
          </option>
          {templates.data?.templates.map((template) => (
            <option key={template.name} value={template.name} dir="auto">
              {template.label}
            </option>
          ))}
        </NativeSelect>
      </Label>
      {templates.error ? (
        <QueryError
          error={templates.error}
          title={t`Could not load workspace templates`}
          retry={() => void templates.refetch()}
          retrying={templates.isFetching}
        />
      ) : null}
    </>
  );
}
