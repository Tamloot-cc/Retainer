import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { account } from '../api/account.js';
import { useUiLanguage } from '../locales/context.js';
import { LocalizedQueryError } from '../routes/state.js';
import { cn } from '../ui/core.js';
import { Label } from '../ui/index.js';

export function WorkspaceTemplateField() {
  const { t } = useLingui();
  const { preview } = useUiLanguage();
  const templates = useQuery({
    queryKey: ['workspace-templates'],
    queryFn: account.templates,
    staleTime: Infinity,
  });
  return (
    <>
      <Label>
        <Trans>Template</Trans>
        <select
          className={cn(
            'h-9 rounded-md border bg-background px-2',
            preview && 'pointer-coarse:min-h-11',
          )}
          name="template"
        >
          <option value="">
            <Trans>Empty workspace</Trans>
          </option>
          {templates.data?.templates.map((template) => (
            <option key={template.name} value={template.name} dir="auto">
              {template.label}
            </option>
          ))}
        </select>
      </Label>
      {preview && templates.error ? (
        <LocalizedQueryError
          error={templates.error}
          title={t`Could not load workspace templates`}
          retry={() => void templates.refetch()}
          retrying={templates.isFetching}
        />
      ) : null}
    </>
  );
}
