import type { JobPlanVersion } from '@retainer/shared';

type Template = Extract<JobPlanVersion['access'][number], { kind: 'whatsapp_template' }>;

/** A WhatsApp template as its recipient sees it, in WhatsApp's own colors rather than the theme's. */
export function TemplatePreview({ template }: { template: Template }) {
  return (
    <div className="w-fit max-w-full rounded-2xl rounded-bl-sm border border-black/10 bg-white text-black shadow-sm wrap-anywhere dark:border-white/10 dark:bg-[#242626] dark:text-[#fafafa]">
      <div className="space-y-1 whitespace-pre-wrap px-3 py-2">
        {template.header && (
          <p dir="auto" className="font-semibold">
            {template.header}
          </p>
        )}
        <p dir="auto">{template.body}</p>
        {template.footer && (
          <p dir="auto" className="text-xs opacity-75">
            {template.footer}
          </p>
        )}
      </div>
      {template.buttons.map((button, index) => (
        <div
          dir="auto"
          // biome-ignore lint/suspicious/noArrayIndexKey: static template slots can repeat labels.
          key={index}
          className="border-t border-current/10 px-3 py-2 text-center font-medium text-[#107b49] dark:text-[#19c665]"
        >
          {button.text}
        </div>
      ))}
    </div>
  );
}
