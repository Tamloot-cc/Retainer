import { BottomSheet, Button } from '@retainer/web-ui';

export const Meeting = () => (
  <BottomSheet
    onClose={() => {}}
    onOpenAutoFocus={(event) => event.preventDefault()}
    title="Pilot kickoff with Halcyon Health"
    description="Meeting details"
    footer={<Button variant="primary">Join</Button>}
  >
    <div className="text-sm text-muted-foreground">Thursday, 10:00 · 45 minutes</div>
  </BottomSheet>
);
