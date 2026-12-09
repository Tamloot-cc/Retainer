import { AppError } from '../errors.js';
import type { RoutineConfig } from './capabilities.js';

export function admitsManualRoutineWork(
  config: Pick<RoutineConfig, 'manualCutoverWorkspaces'> | undefined,
  workspaceId: string,
) {
  return !config?.manualCutoverWorkspaces?.includes(workspaceId);
}

export function requireManualRoutineAdmission(config: RoutineConfig, workspaceId: string) {
  if (!admitsManualRoutineWork(config, workspaceId))
    throw new AppError(409, 'routine_manual_cutover', 'Start new manual work through Jobs.');
}
