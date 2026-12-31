import { WORKSPACE_ROLE_SCOPES } from '@retainer/shared';
import { createMiddleware } from 'hono/factory';
import { cliVia } from '../db/cli.js';
import { isUuid } from '../db/ids.js';
import { AppError, forbidden } from '../errors.js';
import type { AppEnv } from '../http/response.js';

const id = '[0-9a-fA-F-]{36}';
const object = '[A-Za-z][A-Za-z0-9_]*';
const record = `(?:${id}|me|workspace)`;
const v1Reads = new RegExp(
  `^/v1/(automations(?:/capabilities|/${id}(?:/conversations)?|/agent-changes|/(?:job|plan|voice_agent|question)/${id}|/requests/${id}/status)?|agent-briefing|templates|review|assigned|members(?:/${id}/assignments)?|deletion-requests/${id}|assertions/${id}|schema(?:/changes(?:/${id})?)?|extensions(?:/catalog|/${id})?|voice-numbers|voice-agents(?:/${id})?|records/(?:${id}(?:/(?:assertions|events|linked|delete-impact))?|${record}/(?:context|timeline|facts))|builds/${id}/status|dashboards(?:/${id})?|pages(?:/${id}(?:/links|/files/[^/]+)?)?|page-submissions(?:/${id})?|whatsapp-chats(?:/page|/${id})?|views/${id}|objects/${object}/views|events/${id}(?:/content)?)$`,
);
/** Agents and assignments (agents-rebuild-step-1 §9). The routes exist only with RETAINER_AGENTS on. */
const agentReads = new RegExp(
  `^/v1/(?:agent-updates|agents(?:/capabilities|/${id}(?:/versions(?:/${id})?|/triggers/activity|/conversations(?:/[a-z0-9.-]+)?)?)?|assignments(?:/${id}(?:/(?:runs|actions))?)?)$`,
);
const agentWrites = new RegExp(
  `^/v1/(?:agents(?:/${id}/(?:versions(?:/${id}/restore)?|state|test|assignments|messages))?|assignments/${id}/(?:messages|stop|questions/${id}/answer|actions/${id}/resolve))$`,
);
const jobReads = new RegExp(
  `^/v1/(job-record-actions|job-drafts/${id}|job-plans(?:/${id}(?:/authoring|/stats|/sweeps|/versions/${id}/preview/${id})?)?|jobs(?:/capabilities|/${id}(?:/(?:runs|actions))?)?)$`,
);
const jobReadPosts = new RegExp(`^/v1/job-plans/${id}/(?:jobs/bulk-reviews|triggers/preview)$`);
const v1ReadPosts = new RegExp(
  `^/v1/(builds|record-actions|deletion-requests|search|events/query|calendar/query|pages/${id}/preview|records/delete-impact|objects/${object}/(?:query|aggregate|views/check)|views/check)$`,
);
const v1Decisions = new RegExp(
  `^/v1/(assertions/${id}/(?:accept|reject)|review/merges/${id}/(?:merge|dismiss)|schema/changes/${id}/(?:approve|reject)|extensions(?:/${id}/(?:disable|uninstall|enable|upgrade))?|events/${id}/correction)$`,
);
// Browser-session review routes stay outside CLI decision admission.
const jobDecisions = new RegExp(
  `^/v1/(job-plans/${id}/(?:archive|held|run-now|jobs/stop|jobs/retry))$`,
);
const unattendedJobs = new RegExp(`^/v1/job-plans/${id}/jobs/bulk-reviews/${id}/start$`);
const v1WritePosts = new RegExp(
  `^/v1/(automations/(?:prepare|changes|voice-test|requests/${id}/preview)|undo/${id}|dashboards|pages(?:/${id}/(?:publish|unpublish|restore|share|use-version))?|page-links/${id}/stop|page-submissions/${id}/restore|job-drafts|job-plans/${id}/(?:versions/${id}/preview|pause|resume)|jobs/${id}/(?:stop|retry|deliveries)|objects/${object}/(?:records|upsert|views)|records/(?:upsert|${record}/facts)|events(?:/${id}/links)?)$`,
);
/** Uploading a file, for a page or a record to use. */
const uploadPosts = new RegExp(`^/v1/files/(?:intents|${id}/finalize)$`);
const schemaPosts = new RegExp(
  `^/v1/(schema/changes|extensions/preview|templates/${object}/apply)$`,
);
const v1WritePatches = new RegExp(`^/v1/(?:records|views|dashboards|pages)/${id}$`);
const v1WriteDeletes = new RegExp(`^/v1/(?:views|dashboards|pages|page-submissions)/${id}$`);
const v1DecisionPatches = new RegExp(`^/v1/extensions/${id}/settings$`);

/**
 * Chats with the workspace agent (agent spec §6.7): the CLI reaches them as
 * itself, with the current member role. The agent never reaches a decision route.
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

type WriteNoticeType = Extract<
  import('@retainer/shared').CliNoticeEvent,
  { target?: string }
>['type'];
const writeKinds: Record<WriteNoticeType, string> = {
  created_records: 'Created records',
  upserted_records: 'Upserted records',
  updated_records: 'Updated records',
  remembered_facts: 'Remembered facts',
  linked_events: 'Linked events',
  created_events: 'Created events',
  prepared_automation_work: 'Prepared automation work',
  changed_job_plans: 'Changed job plans',
  changed_jobs: 'Changed jobs',
  prepared_job_plans: 'Prepared job plans',
  changed_agents: 'Changed agents',
  changed_assignments: 'Changed assignments',
  changed_views: 'Changed views',
  changed_dashboards: 'Changed dashboards',
  undid_change: 'Undid a change',
  changed_pages: 'Changed pages',
  revealed_page_link: 'Revealed a page link',
};

function writeNoticeType(method: string, area: string | undefined, action: string | undefined) {
  switch (area) {
    case 'objects':
      if (action === 'views') return 'changed_views';
      return action === 'upsert' ? 'upserted_records' : 'created_records';
    case 'views':
      return 'changed_views';
    case 'dashboards':
      return 'changed_dashboards';
    case 'pages':
    case 'page-links':
    case 'page-submissions':
      return 'changed_pages';
    case 'undo':
      return 'undid_change';
    case 'records':
      if (method === 'PATCH') return 'updated_records';
      return action === 'facts' ? 'remembered_facts' : 'upserted_records';
    case 'events':
      return action === 'links' ? 'linked_events' : 'created_events';
    case 'automations':
      return 'prepared_automation_work';
    case 'job-plans':
      return 'changed_job_plans';
    case 'jobs':
      return 'changed_jobs';
    case 'agents':
      return 'changed_agents';
    case 'assignments':
      return 'changed_assignments';
    case 'job-drafts':
      return 'prepared_job_plans';
    default:
      throw new Error('The CLI write route needs an unattended notice.');
  }
}

// These routes make ordinary writes as the CLI. Their notices share the same transaction.
function writeNotice(method: string, path: string) {
  const [, , area, target, action] = path.split('/');
  const type: WriteNoticeType = writeNoticeType(method, area, action);
  const kind = writeKinds[type];
  return {
    kind,
    event: { type, target },
    detail: target ? `${kind}: ${target}` : kind,
  };
}

export function admitCliRoutes() {
  return createMiddleware<AppEnv>(async (c, next) => {
    const caller = c.get('caller');
    if (!caller.cli) return next();
    const { method, path } = c.req;
    const cli = caller.cli;
    if (method === 'GET' && (v1Reads.test(path) || jobReads.test(path) || agentReads.test(path)))
      return next();
    if (method === 'POST' && (v1ReadPosts.test(path) || jobReadPosts.test(path))) return next();
    // Reads nothing of the workspace, but only its admins choose the address.
    if (method === 'GET' && path === '/v1/extensions/resend-inbox/address') {
      if (cli.role !== 'admin') throw forbidden('Only a workspace admin can check an address');
      c.set('caller', { ...caller, scopes: ['read', 'admin'] });
      return next();
    }
    if (method === 'POST' && schemaPosts.test(path)) {
      if (cli.role !== 'admin') throw forbidden('This action needs schema write access');
      c.set('caller', {
        ...caller,
        scopes: ['read', 'write', 'schema:write'],
      });
      return next();
    }
    const upload = method === 'POST' && uploadPosts.test(path);
    if (
      upload ||
      (method === 'POST' && (v1WritePosts.test(path) || agentWrites.test(path))) ||
      (method === 'PATCH' && v1WritePatches.test(path)) ||
      (method === 'DELETE' && v1WriteDeletes.test(path))
    ) {
      if (cli.role === 'viewer') throw forbidden('This action needs write access');
      c.set('caller', {
        ...caller,
        scopes: ['read', 'write'],
        ...(cli.windowId && !upload ? { cli: { ...cli, notice: writeNotice(method, path) } } : {}),
      });
      return next();
    }
    if (agentChatRoute(method, path)) return next();
    if (
      !(method === 'PUT' && ['/v1/voice-lines', '/v1/whatsapp-chats/page'].includes(path)) &&
      !(method === 'PATCH' && v1DecisionPatches.test(path)) &&
      (method !== 'POST' ||
        (!(cli.windowId && unattendedJobs.test(path)) &&
          !v1Decisions.test(path) &&
          !jobDecisions.test(path)))
    ) {
      throw forbidden('The Retainer CLI cannot call this route.');
    }
    const approvalId = c.req.header('x-retainer-approval');
    if (approvalId && !isUuid(approvalId))
      throw new AppError(400, 'invalid_request', 'Use an approval ID.');
    const { userId, userName, role } = cli;
    c.set('caller', {
      ...caller,
      cli: {
        ...cli,
        approvalId,
        notice: {
          kind: 'Workspace decisions',
          detail: `${method} ${path}`,
          event: { type: 'workspace_decision', method, path },
        },
      },
      actor: { type: 'user', id: userId, name: userName, via: cliVia(cli) },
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
