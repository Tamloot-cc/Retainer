import {
  automationChangeDecision,
  automationChangeInput,
  automationConversationsInput,
  automationDetailInput,
  automationListInput,
  automationPrepareInput,
  automationPreviewInput,
  automationSetupDecision,
  automationVoiceTest,
  JOB_RUNTIME_LIMITS,
} from '@retainer/shared';
import type { Hono } from 'hono';
import { requireScope } from '../../auth/middleware.js';
import type { Automations } from '../../automations/service.js';
import { pendingAccessRequests } from '../../db/automation-access.js';
import type { Sql } from '../../db/client.js';
import { inWorkspace } from '../../db/tx.js';
import { idParam, limitParam, readBody, zodError } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import { lockPerson } from '../../memory/profiles.js';
import {
  getAutomationOverview,
  listAutomationConversations,
} from '../../reads/automation-overview.js';
import { type AutomationAvailability, listAutomations } from '../../reads/automations.js';

export function automationRoutes(
  app: Hono<AppEnv>,
  sql: Sql,
  availability: AutomationAvailability,
  service?: Automations,
) {
  for (const route of ['/automations', '/voice-agents/:id/used-by']) {
    app.get(route, requireScope('read'), async (c) => {
      const input = automationListInput.safeParse({
        filter: c.req.query('filter'),
        view: c.req.param('id') ? undefined : c.req.query('view'),
        q: c.req.query('q'),
        limit: limitParam(c, 30, 100),
        cursor: c.req.query('cursor'),
      });
      if (!input.success) throw zodError(input.error);
      return c.json(
        await listAutomations(
          sql,
          c.get('caller'),
          availability,
          input.data,
          c.req.param('id') ? idParam(c) : undefined,
        ),
      );
    });
  }
  app.get('/automations/access-requests', requireScope('read'), async (c) => {
    const caller = c.get('caller');
    c.header('Cache-Control', 'no-store');
    if (
      !caller.userId ||
      caller.actor.type !== 'user' ||
      caller.staff ||
      caller.person?.check.kind !== 'session'
    )
      return c.json({ items: [] });
    const items = await inWorkspace(sql, caller.workspaceId, async (tx) => {
      await lockPerson(tx, caller);
      return (await pendingAccessRequests(tx, caller.workspaceId, caller.userId)).map(
        ({ kind, candidateId, title, path }) => ({ kind, candidateId, title, path }),
      );
    });
    return c.json({ items });
  });
  // Both take the ID of a voice agent or of a plan: together they are one automation.
  app.get('/automations/:id{[0-9a-f-]{36}}/conversations', requireScope('read'), async (c) => {
    const input = automationConversationsInput.safeParse({
      id: idParam(c),
      channel: c.req.query('channel'),
      limit: limitParam(c, 30, 100),
      cursor: c.req.query('cursor'),
    });
    if (!input.success) throw zodError(input.error);
    c.header('Cache-Control', 'no-store');
    return c.json(await listAutomationConversations(sql, c.get('caller'), input.data));
  });
  app.get('/automations/:id{[0-9a-f-]{36}}', requireScope('read'), async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await getAutomationOverview(sql, c.get('caller'), idParam(c)));
  });
  if (!service) return;
  app.get('/automations/capabilities', requireScope('read'), async (c) =>
    c.json(await service.capabilities(c.get('caller'), 'rest')),
  );
  app.get('/automations/agent-changes', requireScope('read'), async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await service.agentChanges(c.get('caller'), 'rest'));
  });
  app.get('/automations/requests/:id/status', requireScope('read'), async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await service.status(c.get('caller'), 'rest', idParam(c)));
  });
  app.post('/automations/changes', requireScope('write'), async (c) => {
    const input = await readBody(c, automationChangeInput, 16 * 1024);
    c.header('Cache-Control', 'no-store');
    return c.json(await service.requestChange(c.get('caller'), 'rest', input), 202);
  });
  app.post('/automations/requests/:id/decision', requireScope('write'), async (c) => {
    const input = await readBody(c, automationChangeDecision, 16 * 1024);
    c.header('Cache-Control', 'no-store');
    return c.json(await service.decideChange(c.get('caller'), idParam(c), input));
  });
  app.post('/automations/requests/:id/setup-decision', requireScope('write'), async (c) => {
    const input = await readBody(c, automationSetupDecision, 16 * 1024);
    c.header('Cache-Control', 'no-store');
    return c.json(await service.decideSetup(c.get('caller'), idParam(c), input));
  });
  app.post('/automations/prepare', requireScope('write'), async (c) => {
    const input = await readBody(c, automationPrepareInput, JOB_RUNTIME_LIMITS.planBodyBytes);
    c.header('Cache-Control', 'no-store');
    return c.json(await service.prepare(c.get('caller'), 'rest', input), 202);
  });
  app.post('/automations/voice-test', requireScope('write'), async (c) => {
    const input = await readBody(c, automationVoiceTest, JOB_RUNTIME_LIMITS.planBodyBytes);
    c.header('Cache-Control', 'no-store');
    return c.json(await service.testVoice(c.get('caller'), 'rest', input));
  });
  app.post('/automations/requests/:id/preview', requireScope('write'), async (c) => {
    const input = await readBody(c, automationPreviewInput, 64 * 1024);
    c.header('Cache-Control', 'no-store');
    return c.json(await service.preview(c.get('caller'), 'rest', idParam(c), input), 202);
  });
  app.get('/automations/:kind/:id', requireScope('read'), async (c) => {
    const input = automationDetailInput.safeParse({
      target: { kind: c.req.param('kind'), id: idParam(c) },
      historyCursor: c.req.query('historyCursor'),
      limit: limitParam(c, 30, 100),
      cursor: c.req.query('cursor'),
    });
    if (!input.success) throw zodError(input.error);
    c.header('Cache-Control', 'no-store');
    return c.json(await service.detail(c.get('caller'), 'rest', input.data));
  });
}
