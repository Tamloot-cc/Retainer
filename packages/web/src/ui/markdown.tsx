import { useLingui } from '@lingui/react/macro';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from './core.js';
import { markdownDirection, rehypeDirection } from './markdown-direction.js';

/**
 * Markdown text, laid out for reading inside the app. Each block follows its
 * own direction (`rehypeDirection`); code stays left to right. Links open in a new
 * tab, since what they point to is outside the app.
 */
export function Markdown({
  children,
  className,
  allowImages = true,
}: {
  children: string;
  className?: string;
  allowImages?: boolean;
}) {
  const { t } = useLingui();
  const base = markdownDirection(children);
  return (
    <div
      dir={base}
      className={cn(
        'whitespace-normal [&_p]:my-2 [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:ps-6 [&_ol]:ps-6 [&_a]:underline [&_pre]:overflow-auto [&_pre]:text-left',
        className,
      )}
      style={{ textAlign: 'start' }}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeDirection, { base }]]}
        components={{
          table: ({ node: _, ...props }) => (
            <section
              dir={props.dir}
              aria-label={t`Markdown table`}
              // biome-ignore lint/a11y/noNoninteractiveTabindex: lets keyboard users scroll a wide table.
              tabIndex={0}
              className="my-3 max-w-full overflow-x-auto rounded-lg border border-border focus-visible:outline-2 focus-visible:outline-ring"
            >
              <table
                {...props}
                className="w-full border-separate border-spacing-0 [&>tbody>tr:last-child>td]:border-b-0"
              />
            </section>
          ),
          th: ({ node: _, ...props }) => (
            <th
              {...props}
              scope="col"
              className="whitespace-nowrap border-b border-border bg-muted/50 px-3 py-2 text-start align-top text-xs font-medium text-muted-foreground"
            />
          ),
          td: ({ node: _, ...props }) => (
            <td {...props} className="border-b border-border px-3 py-2 align-top" />
          ),
          code: ({ node: _, ...props }) => <code {...props} dir="ltr" />,
          pre: ({ node: _, ...props }) => <pre {...props} dir="ltr" />,
          // Record values can come from agents and integrations. Rendering them
          // should not load remote images on behalf of the person viewing them.
          ...(!allowImages && { img: ({ alt }) => <>{alt}</> }),
          a: ({ node: _, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
