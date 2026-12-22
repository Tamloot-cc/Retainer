import type { AggregateOp, FilterOperator } from './api.js';
import type { FieldType } from './field-types.js';
export type JobSdkFilter = { and?: JobSdkFilter[]; or?: JobSdkFilter[]; not?: JobSdkFilter } & {
  [key: string]: unknown;
};
export type ToolEffect = 'read' | 'write' | 'send';

export type ToolContract = {
  registrationId: string;
  effect: ToolEffect;
  connection: 'workspace' | 'member';
  model: boolean;
};

export type JobSdkField = {
  key: string;
  name: string;
  label: string;
  type: FieldType;
  description: string | null;
  filterable: boolean;
  /** What the API takes for this field, from its own rules: the generated types follow them. */
  operators: FilterOperator[];
  sortable: boolean;
  aggregates: AggregateOp[];
  nullable: boolean;
  /** Whether a create must set it and whether a write takes null (`writeRules`). */
  required: boolean;
  acceptsNull: boolean;
  /** For `select` and `multi_select`: the option values. */
  options?: string[];
  /** For `relation`: the target object's API name. */
  target?: string;
  /** For `relation` and `member`: whether it holds several IDs. */
  many?: boolean;
  /** Event core fields and relation inverses are read only through the SDK. */
  readOnly?: boolean;
};
export type JobSdkObject = {
  name: string;
  universalId: string;
  label: string;
  description: string | null;
  isEvent: boolean;
  fields: JobSdkField[];
};
export type JsonSchemaSubset = {
  nullable?: true;
  type: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'null';
  description?: string;
  properties?: Record<string, JsonSchemaSubset>;
  required?: string[];
  additionalProperties?: false;
  maxLength?: number;
  items?: JsonSchemaSubset;
  maxItems?: number;
};
export type JobSdkProblem = {
  part: 'manifest' | 'code';
  /** For the manifest, a dotted path; for the code, `line:column`. */
  at?: string;
  code: string;
  message: string;
};
export type JobSdkRecord = {
  id: string;
  object: string;
  createdAt: string;
  updatedAt: string;
  /** Event records: when it happened. */
  occurredAt?: string;
  /** Event records: the linked participant and `about` record IDs. */
  participants?: string[];
  about?: string[];
} & Record<string, unknown>;
const RESERVED_SDK_NAMES = new Set(['files', 'events', 'tools', 'ai', 'remember', 'then']);
export const isReservedJobName = (name: string) => RESERVED_SDK_NAMES.has(name);

const tsString = (value: string) => JSON.stringify(value);
const comment = (text: string | null | undefined, indent = '') =>
  text ? `${indent}/** ${text.replaceAll('*/', '* /').replaceAll('\n', ' ')} */\n` : '';
const propertyKey = (key: string) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : tsString(key));

function valueType(field: Pick<JobSdkField, 'type' | 'options' | 'many'>): string {
  switch (field.type) {
    case 'text':
    case 'date':
    case 'date_time':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'select':
      return field.options?.length ? field.options.map(tsString).join(' | ') : 'string';
    case 'multi_select':
      return `(${field.options?.length ? field.options.map(tsString).join(' | ') : 'string'})[]`;
    case 'money':
      return 'Money';
    case 'emails':
      return 'Emails';
    case 'phones':
      return 'Phones';
    case 'links':
      return 'Links';
    case 'full_name':
      return 'FullName';
    case 'address':
      return 'Address';
    case 'relation':
      return field.many ? 'RecordId[]' : 'RecordId';
    case 'member':
      return field.many ? 'MemberId[]' : 'MemberId';
    case 'files':
      return 'FileId[]';
    case 'json':
      return 'JsonValue';
    default:
      return 'unknown';
  }
}

function schemaType(schema: JsonSchemaSubset, depth = 0): string {
  if (depth > 20) return 'unknown';
  if (schema.nullable) return `${schemaType({ ...schema, nullable: undefined }, depth)} | null`;
  switch (schema.type) {
    case 'null':
      return 'null';
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'array':
      return `${schema.items ? `(${schemaType(schema.items, depth + 1)})` : 'unknown'}[]`;
    case 'object': {
      const required = new Set(schema.required ?? []);
      const props = Object.entries(schema.properties ?? {}).map(
        ([key, child]) =>
          `${comment(child.description)}${propertyKey(key)}${required.has(key) ? '' : '?'}: ${schemaType(child, depth + 1)};`,
      );
      return `{ ${props.join(' ')} }`;
    }
  }
}

export { schemaType as jsonSchemaTypeScript, valueType as jobFieldTypeScript };
