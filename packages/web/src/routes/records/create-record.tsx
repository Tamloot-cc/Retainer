import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import type { ObjectView } from '@retainer/shared';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { type Ref, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import type { InputProps } from '../../fields/common.js';
import { fields } from '../../fields/index.js';
import { isolate } from '../../locales/format.js';
import { cn, focusFirst } from '../../ui/core.js';
import {
  ApiName,
  Button,
  DescriptionLine,
  Dialog,
  Form,
  FormField,
  Notice,
  ObjectIcon,
  RecordLink,
  Row,
} from '../../ui/index.js';
import { DISMISS_SHORTCUT, SUBMIT_SHORTCUT } from '../../ui/keyboard.js';
import { useAgentDescription, useApiName, useSimple } from '../developer.js';
import { CreateProperty, hasPropertyPicker } from './create-property.js';
import { fieldValueHint, recordWriteFailure } from './words.js';
import {
  creatableFields,
  initialDraft,
  prepareCreateValues,
  serverFieldErrors,
} from './write-model.js';

/**
 * A form built from the object's fields. The idempotency key lives as long
 * as the dialog, so a retry after a lost response cannot create a second
 * record; a new dialog is a new key.
 */
export function CreateRecordDialog({
  object,
  initial,
  returnFocus,
  onClose,
  onCreated,
}: {
  object: ObjectView;
  /** Values the form starts with, such as a board column's. */
  initial?: Record<string, unknown>;
  returnFocus?: HTMLElement;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace(),
    client = useQueryClient(),
    apiName = useApiName(),
    agentDescription = useAgentDescription();
  const simple = useSimple();
  const [moreDetails, setMoreDetails] = useState(false);
  const list = useMemo(() => creatableFields(object), [object]);
  const [draft, setDraft] = useState(() => ({ ...initialDraft(list), ...initial })),
    [openProperty, setOpenProperty] = useState<string | null>(null),
    [errors, setErrors] = useState<Record<string, MessageDescriptor>>({}),
    [error, setError] = useState<MessageDescriptor | null>(null),
    [conflict, setConflict] = useState(''),
    [saving, setBusy] = useState(false),
    [uploads, setUploads] = useState<Record<string, boolean>>({}),
    [key] = useState(() => crypto.randomUUID());
  const busy = saving || Object.values(uploads).some(Boolean);
  const noun = isolate(object.labelSingular);
  const formId = useId();
  const label = list.find((field) => field.name === object.labelField);
  const description = list.find(
    (field) => field !== label && field.name === 'description' && field.type === 'text',
  );
  const remaining = list.filter((field) => field !== label && field !== description);
  const required = remaining.filter((field) => !field.isNullable);
  const properties = remaining.filter((field) => field.isNullable);
  const important = (field: (typeof list)[number]) =>
    object.summaryFields?.includes(field.name) ||
    !fields[field.type].isEmpty(draft[field.name]) ||
    !!errors[field.name] ||
    openProperty === field.name ||
    !field.isNullable;
  const collapsed = (field: (typeof list)[number]) => simple && !moreDetails && !important(field);
  const hasMore = [...properties, ...(description ? [description] : [])].some(
    (field) => !important(field),
  );
  const firstInvalidField = useRef<HTMLDivElement>(null);
  const focusError = useRef(false);
  const dismissed = useRef(false);
  const firstInvalidName = list.find((field) => errors[field.name])?.name;
  const openEditor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (openProperty && !simple && !openEditor.current?.contains(document.activeElement))
      focusFirst(openEditor.current);
  }, [openProperty, simple]);
  useEffect(() => {
    if (focusError.current && Object.keys(errors).length > 0) focusFirst(firstInvalidField.current);
    focusError.current = false;
  }, [errors]);

  function reportFieldErrors(next: Record<string, MessageDescriptor>) {
    focusError.current = true;
    setErrors(next);
    const first = list.find((field) => next[field.name]);
    if (first && !hasPropertyPicker(first) && properties.includes(first)) {
      setOpenProperty(first.name);
    }
  }

  function dismiss() {
    if (busy) return;
    dismissed.current = true;
    onClose();
  }

  async function create() {
    if (busy) return;
    const { values, errors } = prepareCreateValues(list, draft);
    reportFieldErrors(errors);
    setError(null);
    if (Object.keys(errors).length) return;
    setBusy(true);
    try {
      const result = await api.createRecord(object.nameSingular, { values }, key);
      onCreated(result.id);
      void client.invalidateQueries({ queryKey: [session.workspace.id] });
    } catch (e) {
      const failure = e instanceof RetainerApiError ? e : null;
      const fieldErrors = Object.fromEntries(
        Object.keys(serverFieldErrors(failure?.details)).map((name) => {
          const field = list.find((f) => f.name === name);
          return [
            name,
            failure?.code === 'unique_conflict'
              ? msg`This value is already in use.`
              : fieldValueHint(field?.type ?? ''),
          ];
        }),
      );
      const holder = (failure?.details as { recordId?: unknown } | undefined)?.recordId;
      reportFieldErrors(fieldErrors);
      setConflict(failure?.code === 'unique_conflict' && typeof holder === 'string' ? holder : '');
      // A failed request rolls its key back, so the same key is safe to retry.
      // It is only taken when an earlier attempt succeeded unseen and the
      // form changed since.
      setError(
        failure?.code === 'idempotency_key_reused'
          ? msg`A record may already have been created from this form. Check the list before creating another.`
          : Object.keys(fieldErrors).length
            ? msg`Some values need a change.`
            : recordWriteFailure(e),
      );
    } finally {
      setBusy(false);
    }
  }

  function inputProps(field: InputProps['field']) {
    const fieldError = errors[field.name];
    return {
      field,
      value: draft[field.name] ?? null,
      apiName: apiName(field.name),
      descriptionLine: agentDescription(field.description),
      error: fieldError ? t`${isolate(field.label)} ${i18n._(fieldError)}` : undefined,
      onChange: (value: unknown) => {
        setDraft((previous) => ({ ...previous, [field.name]: value }));
        setErrors((previous) => {
          if (!previous[field.name]) return previous;
          const next = { ...previous };
          delete next[field.name];
          return next;
        });
      },
      onBusyChange: (busy: boolean) =>
        setUploads((previous) => ({ ...previous, [field.name]: busy })),
    };
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
      onCloseAutoFocus={(event) => {
        if (!dismissed.current || !returnFocus?.isConnected) return;
        event.preventDefault();
        returnFocus.focus({ preventScroll: true });
      }}
      title={t`New ${noun}`}
      layout="composer"
      icon={<ObjectIcon name={object.nameSingular} objectClass={object.class} size={18} />}
      closeDisabled={busy}
      onEscapeKeyDown={(event) => {
        if (simple || !openProperty) return;
        event.preventDefault();
        setOpenProperty(null);
        const id = `${formId}-${openProperty}`;
        document.querySelector<HTMLElement>(`button[aria-controls="${CSS.escape(id)}"]`)?.focus();
      }}
    >
      <Form
        className="min-h-0 gap-0"
        autoFocus={list.length > 0}
        shortcut="Enter"
        onSubmit={() => void create()}
      >
        <div className="min-h-0 overflow-y-auto overscroll-contain px-5 scroll-py-3 sm:px-7">
          {label || description ? (
            <div className="space-y-2 pt-4 pb-6 sm:pt-6 sm:pb-8">
              {label ? (
                <DraftField
                  {...inputProps(label)}
                  writing={label.type === 'text' ? 'title' : undefined}
                  ref={label.name === firstInvalidName ? firstInvalidField : undefined}
                />
              ) : null}
              {description ? (
                <div hidden={collapsed(description)}>
                  <DraftField
                    {...inputProps(description)}
                    writing="description"
                    ref={description.name === firstInvalidName ? firstInvalidField : undefined}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
          {required.length > 0 ? (
            <div className="space-y-3 pb-5">
              {required.map((field) => (
                <DraftField
                  key={field.name}
                  {...inputProps(field)}
                  ref={field.name === firstInvalidName ? firstInvalidField : undefined}
                />
              ))}
            </div>
          ) : null}
          {properties.length > 0 || (simple && hasMore) ? (
            <div className="pb-4 sm:pb-5">
              {simple && hasMore && (
                <Button
                  className="mb-3"
                  variant="ghost"
                  touch
                  aria-expanded={moreDetails}
                  onClick={() => setMoreDetails(!moreDetails)}
                >
                  {moreDetails ? t`Fewer details` : t`More details`}
                </Button>
              )}
              <div className="flex flex-wrap gap-2">
                {properties.map((field) => (
                  <div
                    key={field.name}
                    hidden={(simple && !hasPropertyPicker(field)) || collapsed(field)}
                  >
                    <CreateProperty
                      {...inputProps(field)}
                      editorId={`${formId}-${field.name}`}
                      expanded={openProperty === field.name}
                      onToggle={() =>
                        setOpenProperty((open) => (open === field.name ? null : field.name))
                      }
                      ref={
                        hasPropertyPicker(field) && field.name === firstInvalidName
                          ? firstInvalidField
                          : undefined
                      }
                    />
                  </div>
                ))}
              </div>
              {properties
                .filter((field) => !hasPropertyPicker(field))
                .map((field) => {
                  const expanded = simple ? !collapsed(field) : openProperty === field.name;
                  return (
                    <div
                      key={field.name}
                      id={`${formId}-${field.name}`}
                      hidden={!expanded}
                      ref={openProperty === field.name ? openEditor : undefined}
                      onFocusCapture={() => {
                        if (simple) setOpenProperty(field.name);
                      }}
                      className={
                        simple ? 'mt-3' : 'mt-3 rounded-xl border border-border bg-muted/25 p-3'
                      }
                    >
                      <DraftField
                        {...inputProps(field)}
                        ref={field.name === firstInvalidName ? firstInvalidField : undefined}
                      />
                    </div>
                  );
                })}
            </div>
          ) : null}
        </div>
        <div className="shrink-0 space-y-3 border-t border-border/75 px-5 py-3 sm:px-7 sm:py-4">
          {error ? (
            <Notice error>
              <Row>
                {i18n._(error)}
                {conflict ? (
                  <RecordLink id={conflict}>
                    <Trans>View that record</Trans>
                  </RecordLink>
                ) : null}
              </Row>
            </Notice>
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
            {list.length > 0 ? (
              <p className="me-auto text-xs text-muted-foreground">
                <Trans>Values are recorded as yours.</Trans>
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="ghost"
                className="h-9 pointer-coarse:min-h-11"
                disabled={busy}
                shortcut={DISMISS_SHORTCUT}
                onClick={dismiss}
              >
                <Trans>Cancel</Trans>
              </Button>
              <Button
                type="submit"
                shortcut={SUBMIT_SHORTCUT}
                variant="primary"
                className="h-auto min-h-9 rounded-lg whitespace-normal px-3.5 py-1.5 pointer-coarse:min-h-11"
                disabled={busy}
              >
                {busy ? t`Creating…` : t`Create ${noun}`}
                {busy ? null : <ArrowRight size={14} aria-hidden className="rtl:rotate-180" />}
              </Button>
            </div>
          </div>
        </div>
      </Form>
    </Dialog>
  );
}

function DraftField({
  writing,
  apiName,
  descriptionLine,
  error,
  ref,
  ...input
}: InputProps & {
  writing?: 'title' | 'description';
  apiName?: string;
  descriptionLine?: string | undefined;
  error?: string;
  ref?: Ref<HTMLDivElement>;
}) {
  const { t, i18n } = useLingui();
  const { field, value, onChange } = input;
  const id = useId();
  const errorId = `${id}-error`;
  const controlState = {
    'aria-invalid': !!error,
    'aria-describedby': error ? errorId : undefined,
  };
  const { Input } = fields[field.type];
  if (writing) {
    const Control = writing === 'title' ? 'input' : 'textarea';
    return (
      <div ref={ref} className="min-w-0">
        <label htmlFor={id} className="sr-only">
          {field.label}
        </label>
        <Control
          id={id}
          aria-required={!field.isNullable}
          {...controlState}
          dir="auto"
          value={String(value ?? '')}
          placeholder={writing === 'title' ? field.label : t`Add ${isolate(field.label)}…`}
          onChange={(event) => onChange(event.currentTarget.value)}
          className={cn(
            'w-full border-b border-transparent bg-transparent text-foreground caret-primary outline-none placeholder:text-muted-foreground focus-visible:border-input/80',
            writing === 'title'
              ? 'py-1.5 text-2xl! font-semibold tracking-tight sm:text-3xl! pointer-coarse:min-h-11'
              : 'field-sizing-content min-h-20 max-h-56 resize-y overflow-y-auto py-2 text-base supports-[field-sizing:content]:resize-none',
          )}
        />
        {apiName ? <ApiName>{apiName}</ApiName> : null}
        <DescriptionLine className="mt-1">{descriptionLine}</DescriptionLine>
        {error ? (
          <p id={errorId} className="mt-1 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    );
  }
  return (
    <FormField
      ref={ref}
      label={field.label}
      apiName={apiName}
      descriptionLine={descriptionLine}
      hint={field.isNullable ? undefined : t`Required`}
      error={error}
      errorId={errorId}
      className="pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_input:not([type=checkbox],[type=radio])]:min-h-11 pointer-coarse:[&_input:not([type=checkbox],[type=radio])]:text-base"
    >
      <Input {...input} controlState={controlState} />
    </FormField>
  );
}
