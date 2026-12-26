import {
  addsPeople,
  bindableField,
  type ExtensionBinding,
  type ExtensionBindingChoices,
  type ExtensionBindingPlan,
  type ExtensionInstallation,
  type ExtensionManifest,
} from '@retainer/extension';
import { HIDDEN_TYPE_IDS } from '@retainer/shared';
import { AppError } from '../errors.js';
import type { FieldState, ObjectState, SchemaState } from '../schema/types.js';

export type StoredBinding = {
  objects: string[];
  fields: Record<string, { id: string; values: Record<string, string> } | null>;
};

export type StoredBindingPlan = {
  /** The release's reviewed contract, also available when the bundle is absent. */
  extension: string;
  declarations: ExtensionBinding[];
  createPeople: ExtensionManifest['createPeople'];
  destinations: Record<string, StoredBinding | null>;
};

/** The waiting outputs a configure run is asked to fill, as `binding` or `binding.field`. */
export function waitingOutputs(plan: StoredBindingPlan | null) {
  return waitingDestinations(plan).map((item) =>
    item.kind === 'field' ? `${item.binding}.${item.key}` : item.binding,
  );
}

export function waitingDestinations(
  plan: StoredBindingPlan | null,
  suggestions?: ExtensionBindingChoices | null,
) {
  return (
    plan?.declarations.flatMap<NonNullable<ExtensionInstallation['waiting']>[number]>((binding) => {
      const dest = plan?.destinations[binding.key];
      const suggestion = suggestions?.[binding.key];
      if (dest === undefined)
        return [
          {
            kind: 'binding',
            binding: binding.key,
            key: binding.key,
            label: binding.label,
            suggestion,
          },
        ];
      if (!dest) return [];
      return binding.fields
        .filter((rule) => !Object.hasOwn(dest.fields, rule.key))
        .map((rule) => ({
          kind: 'field',
          binding: binding.key,
          key: rule.key,
          label: rule.label,
          suggestion:
            suggestion && suggestion.action !== 'skip' ? suggestion.fields?.[rule.key] : undefined,
        }));
    }) ?? []
  );
}

/** Buttons follow the approved destination's stable ID, including after an object rename. */
export function recordButtonsFor(
  manifest: ExtensionManifest,
  plan: StoredBindingPlan | null,
  objectId: string,
) {
  return manifest.functions.filter(
    (fn): fn is typeof fn & { trigger: Extract<typeof fn.trigger, { kind: 'recordButton' }> } =>
      fn.trigger.kind === 'recordButton' &&
      plan?.destinations[fn.trigger.binding]?.objects.includes(objectId) === true,
  );
}

export type BindingIssue = {
  binding: string;
  field?: string;
  message: string;
};

export function visibleObject(object: ObjectState, declaration: ExtensionBinding): boolean {
  return (
    object.status === 'active' &&
    object.class === declaration.class &&
    !HIDDEN_TYPE_IDS.has(object.universalId)
  );
}

export function eligibleField(field: FieldState, rule: ExtensionBinding['fields'][number]) {
  return field.status === 'active' && bindableField(field, rule);
}

export function createsRecords(
  declaration: ExtensionBinding,
  createPeople: StoredBindingPlan['createPeople'],
): boolean {
  return declaration.creates === true || (!!declaration.match && addsPeople(createPeople));
}

/** A managed path may insert only through its own reviewed destination. */
export function requireBindingCreation(plan: StoredBindingPlan | null, key: string) {
  const declaration = plan?.declarations.find((entry) => entry.key === key);
  if (
    !plan?.destinations[key] ||
    !declaration ||
    declaration.access !== 'write' ||
    !createsRecords(declaration, plan.createPeople)
  ) {
    throw new AppError(
      409,
      'binding_unavailable',
      'The approved binding does not allow records to be created.',
    );
  }
}

export function validateBindingPlan(state: SchemaState, plan: StoredBindingPlan): BindingIssue[] {
  const issues: BindingIssue[] = [];
  const objects = new Map(state.objects.map((object) => [object.universalId, object]));
  for (const declaration of plan.declarations) {
    const binding = plan.destinations[declaration.key];
    const issue = (message: string, field?: string) =>
      issues.push({ binding: declaration.key, ...(field ? { field } : {}), message });
    if (!binding) continue;

    const many = declaration.class === 'event' && declaration.access === 'read';
    if (
      !binding.objects.length ||
      (!many && binding.objects.length !== 1) ||
      new Set(binding.objects).size !== binding.objects.length
    ) {
      issue(
        `Choose ${many ? 'one or more distinct event types' : 'one object'} for ${declaration.label}.`,
      );
      continue;
    }
    const targets = binding.objects.map((id) => objects.get(id));
    if (targets.some((object) => !object || !visibleObject(object, declaration))) {
      issue(
        `Choose an active ${declaration.class === 'event' ? 'event type' : 'object'} for ${declaration.label}.`,
      );
      continue;
    }

    const [object] = targets;
    if (!object) continue;
    const fields = new Map(object.fields.map((field) => [field.universalId, field]));
    const seen = new Map<string, boolean>();
    const creating = createsRecords(declaration, plan.createPeople);
    for (const rule of declaration.fields) {
      const choice = binding.fields[rule.key];
      if (!choice) continue;
      const field = fields.get(choice.id);
      if (!field || !eligibleField(field, rule) || targets.length !== 1) {
        issue(`Choose an active ${rule.types.join(' or ')} field for ${rule.label}.`, rule.key);
        continue;
      }
      const write =
        declaration.access === 'write' &&
        !rule.lookup &&
        (rule.key !== declaration.match || creating);
      if ((seen.has(choice.id) && write) || seen.get(choice.id)) {
        issue(
          `Choose a different field for ${rule.label}. ${field.label} is already used by this binding.`,
          rule.key,
        );
      }
      seen.set(choice.id, write);

      if (rule.key === declaration.match && addsPeople(plan.createPeople) && !field.isUnique)
        issue(
          `Make ${field.label} unique before creating contacts through ${declaration.label}.`,
          rule.key,
        );

      if (rule.target) {
        const target = plan.destinations[rule.target]?.objects;
        if (
          target &&
          (target.length !== 1 ||
            field.settings.targetObjectId !== target[0] ||
            field.settings.relationCardinality !== 'many_to_one')
        )
          issue(`${field.label} must link to the selected ${rule.target} object.`, rule.key);
      }

      for (const value of rule.values ?? []) {
        if (!field.settings.options?.some((option) => option.value === choice.values[value]))
          issue(`Choose an option in ${field.label} for “${value}”.`, rule.key);
      }
    }
  }
  return issues;
}

export function presentBindingPlan(
  state: SchemaState,
  plan: StoredBindingPlan,
  revision: number,
): ExtensionBindingPlan {
  const issues = validateBindingPlan(state, plan);
  return {
    bindings_revision: revision,
    createPeople: plan.createPeople,
    bindings: Object.fromEntries(
      plan.declarations.map((declaration) => {
        const target = plan.destinations[declaration.key];
        if (!target) return [declaration.key, null];
        const objects = target.objects.flatMap((id) => {
          const object = state.objects.find(
            (entry) => entry.universalId === id && visibleObject(entry, declaration),
          );
          return object?.id ? [{ ...object, id: object.id }] : [];
        });
        const fields = Object.fromEntries(
          Object.entries(target.fields).flatMap(([key, choice]) => {
            if (!choice) return [];
            const field = objects[0]?.fields.find(
              (entry) => entry.universalId === choice.id && entry.status === 'active',
            );
            return field?.id
              ? [
                  [
                    key,
                    {
                      id: field.id,
                      name: field.name,
                      label: field.label,
                      values: choice.values,
                    },
                  ],
                ]
              : [];
          }),
        );
        return [
          declaration.key,
          {
            status:
              objects.length < target.objects.length
                ? 'missing'
                : issues.some((issue) => issue.binding === declaration.key)
                  ? 'incompatible'
                  : 'ok',
            objects: objects.map((object) => ({
              id: object.id,
              name: object.nameSingular,
              label: object.labelSingular,
            })),
            fields,
          },
        ];
      }),
    ),
  };
}
