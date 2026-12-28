import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { ActionGroup, Button, copyText, Dialog } from '../../ui/index.js';

/** Words to paste into the person's own agent. Pages are made there, never in a form. */
export function NewPageDialog({ onClose }: { onClose: () => void }) {
  const { t } = useLingui();
  const [copied, setCopied] = useState<boolean>();
  const prompt = t`Make me a page in Retainer. Read get_guide("pages") first, then ask me what the page is for and who will see it.`;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t`Your agent makes the page`}
      description={t`Paste this into Claude, ChatGPT or any agent connected to Retainer. The page appears here as it works.`}
    >
      <p
        className="rounded-lg border border-border bg-muted px-3 py-2 text-sm wrap-anywhere"
        dir="auto"
      >
        {prompt}
      </p>
      <ActionGroup className="items-center justify-end">
        <span role="status" className="text-sm text-muted-foreground">
          {copied === undefined ? null : copied ? t`Copied` : t`Copy failed`}
        </span>
        <Button variant="primary" touch onClick={() => void copyText(prompt).then(setCopied)}>
          <Trans>Copy</Trans>
        </Button>
      </ActionGroup>
    </Dialog>
  );
}
