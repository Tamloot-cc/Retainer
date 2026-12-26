import { Trans, useLingui } from '@lingui/react/macro';
import type { DashboardSummary, UpdateDashboard } from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { ActionGroup, Button, Dialog, Input, Notice } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { useReport } from '../state.js';
import { UndoReport } from '../undo-report.js';
import { dashboardKey } from './keys.js';

/** Changes one dashboard's name or sharing, and brings what is on screen up to date. */
export function useChangeDashboard() {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const base = dashboardKey(session.workspace.id);
  return useMutation({
    mutationFn: ({ id, ...input }: UpdateDashboard & { id: string }) =>
      api.updateDashboard(id, input),
    onSuccess: async (updated) => {
      const detail = [...base, 'detail', updated.id];
      // A read still on its way may hold the dashboard as it was before.
      await client.cancelQueries({ queryKey: detail });
      client.setQueryData(detail, updated);
      void client.invalidateQueries({ queryKey: [...base, 'list'] });
      if (updated.chatId)
        void client.invalidateQueries({ queryKey: [...base, 'chat', updated.chatId] });
    },
  });
}

export type DashboardDialog = { kind: 'rename' | 'delete'; dashboard: DashboardSummary };

export function RenameDashboard({
  dashboard,
  onClose,
}: {
  dashboard: DashboardSummary;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const change = useChangeDashboard();
  const [name, setName] = useState(dashboard.name);
  const field = useId();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !change.isPending) onClose();
      }}
      title={t`Rename dashboard`}
      closeDisabled={change.isPending}
    >
      {change.error ? (
        <Notice error>
          <OperationFailure error={change.error} />
        </Notice>
      ) : null}
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim())
            change.mutate(
              { id: dashboard.id, name: name.trim(), expectedUpdatedAt: dashboard.updatedAt },
              { onSuccess: onClose },
            );
        }}
      >
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor={field}>
            <Trans>Name</Trans>
          </label>
          <Input
            id={field}
            value={name}
            maxLength={100}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <ActionGroup className="justify-end">
          <Button type="button" onClick={onClose} disabled={change.isPending}>
            <Trans>Cancel</Trans>
          </Button>
          <Button type="submit" variant="primary" disabled={change.isPending || !name.trim()}>
            <Trans>Rename</Trans>
          </Button>
        </ActionGroup>
      </form>
    </Dialog>
  );
}

export function DeleteDashboard({
  dashboard,
  onClose,
}: {
  dashboard: DashboardSummary;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const report = useReport();
  const base = dashboardKey(session.workspace.id);
  const remove = useMutation({
    mutationFn: () => api.deleteDashboard(dashboard.id),
    onSuccess: async ({ undo }) => {
      const list = [...base, 'list'];
      // Its source chat offers to update it, so that changes too.
      const refresh = () =>
        Promise.all([
          client.invalidateQueries({ queryKey: list }),
          client.invalidateQueries({ queryKey: [...base, 'chat'] }),
        ]);
      // Take it off the tabs first, or /dashboards could open it again.
      await client.cancelQueries({ queryKey: list });
      client.setQueryData<{ dashboards: DashboardSummary[] }>(
        list,
        (old) => old && { dashboards: old.dashboards.filter(({ id }) => id !== dashboard.id) },
      );
      await navigate({ to: '/dashboards' });
      client.removeQueries({ queryKey: [...base, 'detail', dashboard.id] });
      void refresh();
      report(
        <UndoReport id={undo.id} onUndone={refresh}>
          <Trans>
            Deleted <bdi>{dashboard.name}</bdi>.
          </Trans>
        </UndoReport>,
      );
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !remove.isPending) onClose();
      }}
      title={t`Delete dashboard?`}
      closeDisabled={remove.isPending}
      description={t`“${dashboard.name}” will be removed from Dashboards.`}
    >
      {remove.error ? (
        <Notice error>
          <OperationFailure error={remove.error} />
        </Notice>
      ) : null}
      <ActionGroup className="justify-end">
        <Button onClick={onClose} disabled={remove.isPending}>
          <Trans>Cancel</Trans>
        </Button>
        <Button variant="destructive" onClick={() => remove.mutate()} disabled={remove.isPending}>
          <Trans>Delete dashboard</Trans>
        </Button>
      </ActionGroup>
    </Dialog>
  );
}
