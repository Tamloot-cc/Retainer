import type { WorkspaceBindingsInput } from '@retainer/shared';
import {
  STARTER_ENTITY_OPERATIONS,
  STARTER_EVENT_OPERATIONS,
  STARTER_FIELD_IDS,
  STARTER_OBJECT_IDS,
  STARTER_WORKSPACE_BINDINGS,
  TEXT_ASSIGNEE,
} from './base.js';
import { clinic } from './clinic.js';
import { realEstate } from './real-estate.js';
import { recruiting } from './recruiting.js';
import { sales } from './sales.js';
import { services } from './services.js';
import type { Template, TemplateName } from './types.js';

export {
  INTERNAL_OPERATIONS,
  STARTER_ENTITY_OPERATIONS,
  STARTER_EVENT_OPERATIONS,
  STARTER_OBJECT_IDS,
} from './base.js';
export { TEMPLATE_NAMES, type Template, type TemplateName } from './types.js';

export const TEMPLATES: Record<TemplateName, Template> = {
  sales,
  services,
  clinic,
  real_estate: realEstate,
  recruiting,
  starter: {
    name: 'starter',
    version: 5,
    label: 'Starter',
    description: 'People, companies, tasks and conversations',
    operations: [...STARTER_ENTITY_OPERATIONS, ...STARTER_EVENT_OPERATIONS],
  },
};

export function getTemplate(name: string): Template | undefined {
  return Object.hasOwn(TEMPLATES, name) ? TEMPLATES[name as TemplateName] : undefined;
}

/**
 * What applying a template does. Without members, as on an install without
 * accounts, Task's Assignee is text and every other member field is left out
 * (member-field spec §10).
 */
export function templateOperations(template: Template, members = true): Template['operations'] {
  return members ? inheritedOperations(template) : withoutMembers(inheritedOperations(template));
}

/** Operations for a workspace nobody signs in to. */
export function withoutMembers(operations: Template['operations']): Template['operations'] {
  return operations.flatMap((operation): Template['operations'] => {
    if (operation.op === 'create_field')
      return operation.field.type === 'member' ? [] : [operation];
    if (operation.op !== 'create_object') return [operation];
    const fields = operation.object.fields.flatMap((field) =>
      field.type !== 'member'
        ? [field]
        : field.universalId === STARTER_FIELD_IDS.taskAssignee
          ? [TEXT_ASSIGNEE]
          : [],
    );
    const { calendar } = operation.object;
    return [
      {
        ...operation,
        object: {
          ...operation.object,
          fields,
          ...(calendar?.blocks && { calendar: { ...calendar, blocks: undefined } }),
        },
      },
    ];
  });
}

function inheritedOperations(template: Template): Template['operations'] {
  if (!template.extends) return template.operations;
  const inherited = inheritedOperations(TEMPLATES[template.extends]);
  return [...adapt(inherited, template), ...template.operations];
}

/** Inherited operations, without what the template omits and under its own names. */
function adapt(
  operations: Template['operations'],
  { omits = [], renames = {} }: Template,
): Template['operations'] {
  const renamed = <T extends { universalId?: string }>(definition: T): T => ({
    ...definition,
    ...(definition.universalId ? renames[definition.universalId] : undefined),
  });
  return operations.flatMap((operation): Template['operations'] => {
    if (operation.op !== 'create_object') return [operation];
    const { object } = operation;
    if (object.universalId && omits.includes(object.universalId)) return [];
    const fields = object.fields
      .filter(({ settings }) => !settings?.targetObject || !omits.includes(settings.targetObject))
      .map(renamed);
    return [{ ...operation, object: { ...renamed(object), fields } }];
  });
}

/** The starter bindings, under the template's name for a person. */
export function templateBindings(template: Template): WorkspaceBindingsInput {
  const { contact, conversation } = STARTER_WORKSPACE_BINDINGS;
  const object = objectNames(template).get(STARTER_OBJECT_IDS.person) ?? contact.object;
  return {
    contact: {
      ...contact,
      object,
      ...(template.contactLinkedIn ? { linkedin: template.contactLinkedIn } : {}),
    },
    conversation,
  };
}

/** The API names of the objects a template creates, by universal ID. */
export function objectNames(template: Template): Map<string, string> {
  return new Map(
    templateOperations(template).flatMap((operation) =>
      operation.op === 'create_object' && operation.object.universalId
        ? [[operation.object.universalId, operation.object.nameSingular] as const]
        : [],
    ),
  );
}
