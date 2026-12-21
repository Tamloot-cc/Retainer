import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { Loading, Page } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { LocalizedQueryError } from '../state.js';
import { AgentQuestionCard } from './agent-question.js';

export function QuestionPage() {
  const { t } = useLingui();
  const { id } = useParams({ from: '/review/questions/$id' });
  const { session } = useWorkspace();
  const [answered, setAnswered] = useState<string>();
  const query = useQuery({
    queryKey: [session.workspace.id, 'review', 'question', id, session.actor, session.scopes],
    queryFn: (context) => readWithStaleData(context, () => api.agentQuestion(id, context.signal)),
    // An answered question is gone from the server; its strip stays until you leave.
    enabled: answered !== id,
  });
  return (
    <Page title={t`Question`} breadcrumbs={<AutomationBreadcrumbs current="Question" />}>
      {query.error && answered !== id ? (
        <LocalizedQueryError
          error={query.error}
          title={t`Couldn’t load the question`}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : query.data ? (
        <AgentQuestionCard
          key={id}
          item={query.data}
          writable={canMutate(session)}
          inline
          onAnswered={() => setAnswered(id)}
          onWithdrawn={() => setAnswered(undefined)}
        />
      ) : (
        <Loading>
          <Trans>Loading the question…</Trans>
        </Loading>
      )}
    </Page>
  );
}
