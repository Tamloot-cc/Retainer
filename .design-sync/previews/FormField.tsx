import { FormField, Input, Stack, Textarea } from '@retainer/web-ui';

export const HintAndError = () => (
  <div className="max-w-sm">
    <Stack>
      <FormField label="Name">
        <Input defaultValue="Priya Raman" />
      </FormField>
      <FormField label="Phone" hint="With country code">
        <Input placeholder="+1 555 010 4477" />
      </FormField>
      <FormField label="Email" error="Enter a full email address.">
        <Input defaultValue="priya@" aria-invalid />
      </FormField>
      <FormField label="Summary">
        <Textarea prose defaultValue="Met at the Boston demo day. Wants a pilot in Q1." />
      </FormField>
    </Stack>
  </div>
);
