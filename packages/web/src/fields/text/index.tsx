import { cn } from '../../ui/core.js';
import { Markdown, Textarea } from '../../ui/index.js';
import {
  type DisplayProps,
  FieldDisplay,
  FieldInput,
  type InputProps,
  isEmptyFor,
} from '../common.js';

export { Type as icon } from 'lucide-react';
export { FieldFilter as Filter } from '../common.js';

export const isEmpty = (value: unknown) => isEmptyFor('text', value);
export const label = 'Text';

export function Display(props: DisplayProps) {
  if (props.renderMarkdown && !props.compact && typeof props.value === 'string' && props.value) {
    return (
      <Markdown
        allowImages={false}
        className={cn(
          'w-full min-w-0 [overflow-wrap:anywhere] [&_h1]:mb-1 [&_h1]:mt-3 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mb-1 [&_h2]:mt-3 [&_h2]:font-semibold [&_h3]:mt-2 [&_h3]:font-semibold',
          props.field.coreRole === 'summary' && '[&_p]:whitespace-pre-line',
        )}
      >
        {props.value}
      </Markdown>
    );
  }
  return <FieldDisplay {...props} />;
}

export function Input(props: InputProps) {
  const { field, value, onChange, controlState } = props;
  if (field.settings.format !== 'markdown') return <FieldInput {...props} />;
  return (
    <Textarea
      {...controlState}
      aria-label={field.label}
      dir="auto"
      prose
      value={String(value ?? '')}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}
