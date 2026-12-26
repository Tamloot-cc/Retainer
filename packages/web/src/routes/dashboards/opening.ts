import type { DashboardSummary } from '@retainer/shared';
import { orderedTabs, savedTabOrder } from '../tab-strip.js';

export const pinnedDashboardKey = (workspace: string) =>
  `retainer:pinned-dashboard:v1:${workspace}`;
const lastDashboardKey = (workspace: string) => `retainer:last-dashboard:v1:${workspace}`;
export const dashboardOrderKey = (workspace: string, actor: string) =>
  `retainer:dashboard-order:v1:${workspace}:${actor}`;

export function rememberDashboard(workspace: string, id: string) {
  try {
    localStorage.setItem(lastDashboardKey(workspace), id);
  } catch {
    /* Not remembering is fine. */
  }
}

/** What `/dashboards` opens: the one chosen to open first, else the last one open, else the first tab. */
export function openingDashboard(
  dashboards: DashboardSummary[],
  workspace: string,
  actor: string,
): DashboardSummary | undefined {
  const byId = (key: string) => {
    try {
      const id = localStorage.getItem(key);
      return dashboards.find((dashboard) => dashboard.id === id);
    } catch {
      return undefined;
    }
  };
  return (
    byId(pinnedDashboardKey(workspace)) ??
    byId(lastDashboardKey(workspace)) ??
    orderedTabs(dashboards, savedTabOrder(dashboardOrderKey(workspace, actor)))[0]
  );
}
