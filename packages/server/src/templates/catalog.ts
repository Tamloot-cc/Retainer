import { objectNames, TEMPLATES, type Template, templateOperations } from './index.js';

export type TemplateView = {
  name: string;
  version: number;
  label: string;
  description: string;
  applied: boolean;
  /** What applying the template adds (3.1). */
  adds: {
    objects: { name: string; fields: string[] }[];
    fields: { object: string; field: string }[];
  };
};

function describeTemplate(template: Template, applied: boolean, members: boolean): TemplateView {
  const names = objectNames(template);
  const objects: TemplateView['adds']['objects'] = [];
  const fields: TemplateView['adds']['fields'] = [];
  for (const operation of templateOperations(template, members)) {
    if (operation.op === 'create_object') {
      objects.push({
        name: operation.object.nameSingular,
        fields: operation.object.fields.map((f) => f.name),
      });
    } else if (operation.op === 'create_field') {
      fields.push({
        object: names.get(operation.object) ?? operation.object,
        field: operation.field.name,
      });
    }
  }
  return {
    name: template.name,
    version: template.version,
    label: template.label,
    description: template.description,
    applied,
    adds: { objects, fields },
  };
}

export function listTemplates(appliedNames: readonly string[], members = true): TemplateView[] {
  return Object.values(TEMPLATES).map((t) =>
    describeTemplate(t, appliedNames.includes(t.name), members),
  );
}
