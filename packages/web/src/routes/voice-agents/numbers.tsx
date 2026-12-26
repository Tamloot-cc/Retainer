import { Trans, useLingui } from '@lingui/react/macro';
import type { VoiceLineInput } from '@retainer/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { staleRead } from '../../api/read-errors.js';
import { isolate } from '../../locales/format.js';
import { Badge, Button, Notice, SelectMenu } from '../../ui/index.js';
import { linkClass } from '../jobs/decision.js';
import { voiceAgentsKey } from './preview.js';

/** The workspace's phone numbers, and who answers each. */
export function useVoiceNumbers(enabled = true) {
  const { session } = useWorkspace();
  return useQuery({
    queryKey: [...voiceAgentsKey(session.workspace.id), 'numbers'],
    queryFn: staleRead(({ signal }) => api.voiceNumbers(signal)),
    enabled,
  });
}

/** The phone numbers a voice agent answers. An Admin chooses them from the workspace's numbers. */
export function VoiceNumbers({
  id,
  numbers,
  whatsapp,
  admin,
  onChange,
}: {
  id: string;
  numbers: string[];
  whatsapp: string[];
  admin: boolean;
  onChange: () => void;
}) {
  const { t } = useLingui();
  const [chosen, setChosen] = useState<string | null>(null);
  const all = useVoiceNumbers(admin);
  const set = useMutation({
    mutationFn: (line: VoiceLineInput) => api.setVoiceLine(line),
    onSuccess: () => {
      setChosen(null);
      onChange();
    },
  });
  const others = (all.data?.numbers ?? []).filter(({ answeredBy }) => answeredBy?.agentId !== id);
  const done = set.data?.kind === 'phone' ? set.data : undefined;
  return (
    <div className="flex flex-col items-start gap-2">
      {numbers.length ? (
        <ul className="flex flex-col gap-1">
          {numbers.map((number) => {
            const own = all.data?.numbers.find((item) => item.number === number);
            return (
              <li key={number} className="flex flex-wrap items-center gap-2">
                <a className="hover:underline focus-visible:underline" href={`tel:${number}`}>
                  <bdi dir="ltr">{number}</bdi>
                </a>
                {whatsapp.includes(number) && (
                  <Badge>
                    <Trans>WhatsApp</Trans>
                  </Badge>
                )}
                {admin && own ? (
                  <button
                    type="button"
                    className={linkClass}
                    disabled={set.isPending}
                    onClick={() => set.mutate({ kind: 'phone', numberId: own.id, agentId: null })}
                  >
                    <Trans>Stop answering</Trans>
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p>
          {!admin
            ? t`No number yet. An Admin chooses one.`
            : all.data && !others.length
              ? t`No number yet. Ask whoever runs Retainer for you to add one.`
              : t`No number yet`}
        </p>
      )}
      {admin && others.length ? (
        <div className="flex flex-wrap items-center gap-2">
          <SelectMenu
            label={t`Another phone number`}
            placeholder={t`Choose a number…`}
            value={chosen}
            onChange={setChosen}
            options={others.map(({ id: value, number, answeredBy }) => {
              const shown = isolate(number);
              const current = answeredBy && isolate(answeredBy.name);
              return {
                value,
                label: current ? t`${shown}, answered by ${current}` : shown,
              };
            })}
          />
          <Button
            touch
            disabled={!chosen || set.isPending}
            onClick={() => chosen && set.mutate({ kind: 'phone', numberId: chosen, agentId: id })}
          >
            <Trans>Answer this number</Trans>
          </Button>
        </div>
      ) : null}
      {done?.undo ? (
        <p role="status" className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <Trans>Number updated.</Trans>
          <button
            type="button"
            className={linkClass}
            disabled={set.isPending}
            onClick={() => done.undo && set.mutate(done.undo)}
          >
            <Trans>Undo</Trans>
          </button>
        </p>
      ) : null}
      {set.error || all.error ? (
        <Notice error>
          {set.error
            ? t`Couldn’t change the number. Try again.`
            : t`Couldn’t load the numbers. Reload to try again.`}
        </Notice>
      ) : null}
    </div>
  );
}
