import type { SchemaOperation } from '../schema-engine/operations.js';

export const TEMPLATE_NAMES = [
  'sales',
  'services',
  'clinic',
  'real_estate',
  'recruiting',
  'starter',
] as const;
export type TemplateName = (typeof TEMPLATE_NAMES)[number];

export type Rename = Partial<
  Record<
    | 'name'
    | 'label'
    | 'nameSingular'
    | 'namePlural'
    | 'labelSingular'
    | 'labelPlural'
    | 'description',
    string
  >
>;

/**
 * A template adds the objects and fields a kind of business needs (3.1). It
 * is copied once into an empty workspace through the schema engine.
 */
export type Template = {
  name: TemplateName;
  /** Bumped when a release changes the template; recorded on the workspace. */
  version: number;
  label: string;
  /** Who the template is for. */
  description: string;
  extends?: TemplateName;
  /**
   * Universal IDs of inherited objects this kind of business has no use for.
   * Relations to them are left out too.
   */
  omits?: readonly string[];
  /** What this business calls inherited objects and fields, by universal ID. */
  renames?: Readonly<Record<string, Rename>>;
  operations: SchemaOperation[];
  /** The person field the contact binding's `linkedin` slot names, when the template has one. */
  contactLinkedIn?: string;
};
