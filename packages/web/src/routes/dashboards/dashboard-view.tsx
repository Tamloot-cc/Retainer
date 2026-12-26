import { useLingui } from '@lingui/react/macro';
import { type OpenUIError, Renderer } from '@openuidev/react-lang';
import type { BuildContext } from '@retainer/sdk';
import type { DashboardIssue } from '@retainer/shared';
import { useMemo, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { useDraftPreview } from '../../api/feature-activity.js';
import { DashboardIssues, DashboardTitleShown, Details, dashboardLibrary } from './library.js';
import { renderableProgram } from './program.js';
import { dashboardTools } from './tools.js';

const NO_ISSUES: DashboardIssue[] = [];

export function DashboardView({
  program,
  issues = NO_ISSUES,
  streaming = false,
  saved = false,
  live = true,
  build,
}: {
  program: string;
  issues?: DashboardIssue[];
  streaming?: boolean;
  saved?: boolean;
  live?: boolean;
  build?: BuildContext | undefined;
}) {
  const { t, i18n } = useLingui();
  const { schema } = useWorkspace();
  const [errors, setErrors] = useState<OpenUIError[]>([]);
  const providers = useMemo(() => dashboardTools(api, schema, i18n), [schema, i18n.locale, i18n]);
  const safe = useMemo(() => {
    try {
      return renderableProgram(program, issues, { saved, live });
    } catch {
      return {
        program: '',
        issues: [{ statement: 'root', message: 'Dashboard program could not be parsed' }],
      };
    }
  }, [program, issues, saved, live]);
  useDraftPreview('dashboard', build, !!build, safe.issues.length > 0);
  const messages = [
    ...new Set([
      ...safe.issues.map(({ message }) => message),
      ...errors
        .filter((error) => error.severity !== 'warning' && error.toolName !== '__unavailable')
        .map(({ message }) => message),
    ]),
  ];
  return (
    <DashboardIssues.Provider value={safe.issues}>
      {safe.program && (
        <DashboardTitleShown.Provider value={!saved}>
          <Renderer
            response={safe.program}
            library={dashboardLibrary}
            isStreaming={streaming}
            toolProvider={live ? providers : undefined}
            onError={setErrors}
            publishObservability={false}
          >
            <Renderer.DefaultContent />
          </Renderer>
        </DashboardTitleShown.Provider>
      )}
      {!streaming && messages.length > 0 && (
        <div className="mt-2">
          <Details label={t`Some dashboard data is unavailable`} messages={messages} />
        </div>
      )}
    </DashboardIssues.Provider>
  );
}
