import { Button, Icons } from '@retainer/web-ui';

export const Variants = () => (
  <div className="flex flex-wrap items-center gap-2">
    <Button variant="primary">Approve change</Button>
    <Button>Edit fields</Button>
    <Button variant="ghost">Cancel</Button>
    <Button variant="destructive">Delete record</Button>
  </div>
);

export const Sizes = () => (
  <div className="flex flex-wrap items-center gap-2">
    <Button>Default</Button>
    <Button size="small">Small</Button>
    <Button size="icon" aria-label="Search">
      <Icons.Search size={16} />
    </Button>
    <Button size="iconSmall" variant="ghost" aria-label="More actions">
      <Icons.Ellipsis size={14} />
    </Button>
  </div>
);

export const WithIconAndDisabled = () => (
  <div className="flex flex-wrap items-center gap-2">
    <Button variant="primary">
      <Icons.Plus size={14} className="mr-1.5" />
      New person
    </Button>
    <Button disabled>Saving…</Button>
  </div>
);
