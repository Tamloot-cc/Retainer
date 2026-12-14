import { type AutomationFilter, automationFilter, automationStatusInput } from '@retainer/shared';

export type AutomationsSearch = { filter?: AutomationFilter; q?: string; setup?: string };

export function validateAutomationsSearch(raw: Record<string, unknown>): AutomationsSearch {
  const filter = automationFilter.safeParse(raw.filter);
  const setup = automationStatusInput.shape.requestId.safeParse(raw.setup);
  return {
    ...(setup.success && { setup: setup.data }),
    ...(filter.success && filter.data !== 'all' ? { filter: filter.data } : {}),
    ...(typeof raw.q === 'string' && raw.q.trim() ? { q: raw.q.trim().slice(0, 160) } : {}),
  };
}

declare module '@tanstack/react-router' {
  interface HistoryState {
    automationsSearch?: AutomationsSearch;
    automationItem?: string;
  }
}
