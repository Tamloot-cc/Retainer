import { WORKSPACE_ROLE_SCOPES } from '@retainer/shared';
import { createMiddleware } from 'hono/factory';
import { CLI_VIA } from '../db/cli.js';
import { isUuid } from '../db/ids.js';
import { AppError, forbidden } from '../errors.js';
import type { AppEnv } from '../http/response.js';

const id = '[0-9a-fA-F-]{36}';
const object = '[A-Za-z][A-Za-z0-9_]*';
const record = `(?:${id}|me|workspace)`;
const v1Reads = new RegExp(
  `^/v1/(review|assertions/${id}|schema(?:/changes(?:/${id})?)?|extensions(?:/catalog|/${id})?|routines(?:/capabilities|/(?:jobs|previews|drafts)/${id}|/${id}(?:/enrollments|/runs/${id})?)?|records/(?:${id}(?:/(?:assertions|events|linked|delete-impact))?|${record}/(?:context|timeline|facts))|builds/${id}/status|enrollments(?:/${id})?|dashboards(?:/${id})?|views/${id}|objects/${object}/views|events/${id}(?:/content)?)$`,
);
const jobReads = new RegExp(
  `^/v1/(job-record-actions|job-drafts/${id}|job-plans(?:/${id}(?:/authoring|/stats|/sweeps|/versions/${id}/preview/${id})?)?|jobs(?:/capabilities|/${id}(?:/(?:runs|actions))?)?)$`,
);
const jobReadPosts = new RegExp(`^/v1/job-plans/${id}/(?:jobs/bulk-reviews|triggers/preview)$`);
const v1ReadPosts = new RegExp(
  `^/v1/(builds|routine-actions|record-actions|search|events/query|records/delete-impact|objects/${object}/(?:query|aggregate|views/check)|views/check|routines/(?:validate|preview))$`,
);
const v1Decisions = new RegExp(
  `^/v1/(assertions/${id}/(?:accept|reject)|review/merges/${id}/(?:merge|dismiss)|schema/changes/${id}/(?:approve|reject)|routines/${id}/(?:versions/${id}/reject|pause|resume|archive)|extensions/${id}/(?:disable|uninstall|enable)|events/${id}/correction)$`,
);
// Browser-session review routes stay outside CLI decision admission.
const jobDecisions = new RegExp(
  `^/v1/(job-plans/${id}/(?:versions/${id}/preview|archive|pause|resume|held|run-now|jobs/stop|jobs/retry)|jobs/${id}/(?:stop|retry|deliveries))$`,
);
const v1WritePosts = new RegExp(
  `^/v1/(job-drafts|routines(?:/${id}/(?:run|enrollments))?|enrollments/${id}/stop|objects/${object}/(?:records|upsert)|records/(?:upsert|${record}/facts)|events(?:/${id}/links)?)$`,
);
const v1WritePatches = new RegExp(`^/v1/records/${id}$`);

/**
 * Chats with the workspace agent (agent spec §6.7): the CLI reaches them as
 * itself, never as the person. The agent writes only while the login is
 * elevated, checked at each write, and never reaches a decision route.
 */
const agentChats = new RegExp(`^/v1/agent/chats(?:/${id}(?:/(token|cancel))?)?$`);
function agentChatRoute(method: string, path: string): boolean {
  const match = agentChats.exec(path);
  if (!match) return false;
  const action = match[1];
  if (path === '/v1/agent/chats') return method === 'GET' || method === 'POST';
  if (action) return method === 'POST';
  return method === 'GET' || method === 'DELETE';
}

export function admitCliRoutes() {
  return createMiddleware<AppEnv>(async (c, next) => {
    const caller = c.get('caller');
    if (!caller.cli) return next();
    const { method, path } = c.req;
    if (method === 'GET' && (v1Reads.test(path) || jobReads.test(path))) return next();
    if (method === 'POST' && (v1ReadPosts.test(path) || jobReadPosts.test(path))) return next();
    if (
      (method === 'POST' && v1WritePosts.test(path)) ||
      (method === 'PATCH' && v1WritePatches.test(path))
    ) {
      if (caller.cli.role === 'viewer') throw forbidden('This action needs write access');
      c.set('caller', { ...caller, scopes: ['read', 'write'] });
      return next();
    }
    if (agentChatRoute(method, path)) return next();
    if (method !== 'POST' || (!v1Decisions.test(path) && !jobDecisions.test(path))) {
      throw forbidden('The Retainer CLI cannot call this route.');
    }
    const approvalId = c.req.header('x-retainer-approval');
    if (approvalId && !isUuid(approvalId))
      throw new AppError(400, 'invalid_request', 'Use an approval ID.');
    const { userId, userName, role } = caller.cli;
    c.set('caller', {
      ...caller,
      cli: { ...caller.cli, approvalId },
      actor: { type: 'user', id: userId, name: userName, via: CLI_VIA },
      scopes: WORKSPACE_ROLE_SCOPES[role],
      userId,
    });
    await next();
  });
}

const accountReads = new RegExp(
  `^/account(?:/?|/connections|/organizations/${id}(?:/invitations)?|/workspaces/${id}/(?:members|keys|connections))$`,
);
const accountPosts = new RegExp(
  `^/account/(cli/actions|cli/remote-links|cli/approvals(?:/${id}/end)?|workspaces(?:/${id}/keys)?|organizations/${id}/invitations)$`,
);
const accountPatches = new RegExp(
  `^/account/(workspaces/${id}|organizations/${id}/members/${id})$`,
);
const accountPuts = new RegExp(`^/account/workspaces/${id}/members/${id}$`);
const accountDeletes = new RegExp(
  `^/account/(cli/login|connections/${id}|workspaces/${id}(?:/(?:members|keys|connections)/${id})?|organizations/${id}/(?:members|invitations)/${id})$`,
);
const approvalStatus = new RegExp(`^/account/cli/approvals/${id}$`);

export function allowsCliAccountRoute(method: string, path: string): boolean {
  return (
    (method === 'GET' && (accountReads.test(path) || approvalStatus.test(path))) ||
    (method === 'POST' && accountPosts.test(path)) ||
    (method === 'PATCH' && accountPatches.test(path)) ||
    (method === 'PUT' && accountPuts.test(path)) ||
    (method === 'DELETE' && accountDeletes.test(path))
  );
}
