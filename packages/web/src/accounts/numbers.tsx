import { Trans, useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { linkClass } from '../routes/jobs/decision.js';
import { QueryError } from '../routes/state.js';
import { useVoiceNumbers } from '../routes/voice-agents/numbers.js';
import { WhatsAppPageSwitch } from '../routes/whatsapp/switch.js';
import { Badge, Empty, Muted, Notice, Table, Td, Tr } from '../ui/index.js';
import { SettingsSection } from '../ui/settings-section.js';

/**
 * The workspace's phone numbers and the automation that answers each, with
 * the WhatsApp page's switch. The operator adds numbers, and an automation's Setup
 * chooses the ones it answers.
 */
export function WorkspaceNumbers() {
  const { t } = useLingui();
  const list = useVoiceNumbers();
  const numbers = list.data?.numbers;
  return (
    <SettingsSection
      title={t`Phone numbers`}
      hint={t`Whoever runs Retainer for you adds numbers. Choose which one an automation answers in its setup.`}
    >
      {list.error ? (
        <QueryError
          error={list.error}
          title={t`Couldn’t load phone numbers`}
          retry={() => void list.refetch()}
          retrying={list.isFetching}
        />
      ) : null}
      {!numbers ? (
        list.error ? null : (
          <Notice>
            <Trans>Loading phone numbers…</Trans>
          </Notice>
        )
      ) : numbers.length === 0 ? (
        <Empty
          title={t`No phone numbers yet`}
          description={t`Ask whoever runs Retainer for you to add one.`}
        />
      ) : (
        <Table
          stackOnMobile={true}
          label={t`Phone numbers`}
          headers={[{ label: t`Number` }, { label: t`Works with` }, { label: t`Automation` }]}
        >
          {numbers.map(({ id, number, whatsapp, answeredBy }) => (
            <Tr key={id}>
              <Td first>
                <bdi dir="ltr" className="whitespace-nowrap tabular-nums">
                  {number}
                </bdi>
              </Td>
              <Td mobileLabel={t`Works with`}>
                <span className="inline-flex flex-wrap gap-1.5">
                  <Badge>
                    <Trans>Calls</Trans>
                  </Badge>
                  {whatsapp ? (
                    <Badge>
                      <Trans>WhatsApp</Trans>
                    </Badge>
                  ) : null}
                </span>
              </Td>
              <Td mobileLabel={t`Automation`}>
                {answeredBy ? (
                  <Link
                    to="/automations/$id"
                    params={{ id: answeredBy.agentId }}
                    search={{ tab: 'setup', section: 'phone' }}
                    className={`${linkClass} wrap-anywhere`}
                  >
                    <bdi dir="auto">{answeredBy.name}</bdi>
                  </Link>
                ) : (
                  <Muted>
                    <Trans>Not answered</Trans>
                  </Muted>
                )}
              </Td>
            </Tr>
          ))}
        </Table>
      )}
      <WhatsAppPageSwitch />
    </SettingsSection>
  );
}
