import { Button, Checkbox, PanelBody, PanelFooter, PanelHeader, Popover } from '@retainer/web-ui';

export const Filter = () => (
  <Popover
    open
    onOpenAutoFocus={(event) => event.preventDefault()}
    label="Filter"
    trigger={<Button>Filter</Button>}
  >
    <PanelHeader title="Stage" />
    <PanelBody>
      <Checkbox label="Lead" defaultChecked />
      <Checkbox label="Proposal" defaultChecked />
      <Checkbox label="Won" />
    </PanelBody>
    <PanelFooter>
      <Button variant="ghost" size="small">
        Clear
      </Button>
      <Button variant="primary" size="small">
        Apply
      </Button>
    </PanelFooter>
  </Popover>
);
