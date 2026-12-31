/** One thing a person's agent did for them, as Home lists it (agent-trust spec 9). */
export type AgentChange = {
  kind: 'view' | 'dashboard';
  id: string;
  title: string;
  summary: string | null;
  agent: string;
  at: string;
  /** It went live, rather than changed something already there. */
  live: boolean;
  /** For a view or dashboard. */
  change?: 'created' | 'edited' | 'deleted';
  undo: { id: string } | null;
  undone: boolean;
  /** Where it is now; null for one that was deleted. */
  path: string | null;
};

/** What undoing a change did, whatever made it. */
export type Undone = {
  undone: true;
  kind: AgentChange['kind'];
  /** The view or dashboard. */
  id: string;
  summary: string;
};
export type AgentChanges = { changes: AgentChange[] };
