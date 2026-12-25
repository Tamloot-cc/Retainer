import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { CoreRole, FieldView, SchemaOwner } from '@retainer/shared';
import { Bot, Building2, Cog, type LucideIcon } from 'lucide-react';
import { fields, fieldTypeLabel } from '../../fields/index.js';
import { Badge } from '../../ui/index.js';

export const CORE_ROLE_TEXT: Record<CoreRole, MessageDescriptor> = {
  title: msg`Core field: the event’s title, which names it. It can be renamed but not deleted.`,
  summary: msg`Core field: the event’s summary. It can be renamed but not deleted.`,
};

export const OWNERS: Record<
  SchemaOwner,
  { label: MessageDescriptor; icon: LucideIcon; hint: MessageDescriptor }
> = {
  system: { label: msg`System`, icon: Cog, hint: msg`Standard; part of every workspace` },
  workspace: { label: msg`Workspace`, icon: Building2, hint: msg`Added by a template or a person` },
  agent: { label: msg`Agent`, icon: Bot, hint: msg`Proposed by an agent and approved` },
};

export function OwnerBadge({ owner, quiet = false }: { owner: SchemaOwner; quiet?: boolean }) {
  const { i18n } = useLingui();
  const { label, icon: Icon } = OWNERS[owner];
  return (
    <Badge tone={quiet ? 'quiet' : undefined}>
      <Icon size={12} aria-hidden />
      {i18n._(label)}
    </Badge>
  );
}

export function FieldTypeLabel({ field }: { field: FieldView }) {
  const { i18n } = useLingui();
  const type = fields[field.type];
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <type.icon size={14} aria-hidden />
      {fieldTypeLabel(field.type, i18n)}
    </span>
  );
}
