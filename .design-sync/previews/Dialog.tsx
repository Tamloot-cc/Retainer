import { Button, Dialog, FormField, Input, Row, Stack, Textarea } from '@retainer/web-ui';

export const NewPerson = () => (
  <Dialog
    open
    onOpenChange={() => {}}
    onOpenAutoFocus={(event) => event.preventDefault()}
    title="New person"
    description="Added to this workspace as your own entry."
  >
    <Stack>
      <FormField label="Name">
        <Input defaultValue="Dana Whitfield" />
      </FormField>
      <FormField label="Email" hint="Optional">
        <Input type="email" placeholder="name@company.com" />
      </FormField>
      <FormField label="Notes">
        <Textarea prose placeholder="How you know them" />
      </FormField>
      <Row>
        <Button variant="primary">Create person</Button>
        <Button variant="ghost">Cancel</Button>
      </Row>
    </Stack>
  </Dialog>
);
