'use client';

import {
  TOCProvider,
  type TOCProviderProps,
  TOCScrollArea,
  useItems,
} from 'fumadocs-ui/components/toc';
import { TOCItem, TOCItems } from 'fumadocs-ui/components/toc/default';
import { type ReactNode, useRef } from 'react';

function ChangelogContentsLinks({ onSelect }: { onSelect?: () => void }) {
  const items = useItems();
  return (
    <TOCItems>
      {items.map(({ original, active }) => (
        <TOCItem
          key={original.url}
          item={original}
          aria-current={active ? 'location' : undefined}
          onClick={onSelect}
        />
      ))}
    </TOCItems>
  );
}

export function ChangelogContents({
  toc,
  children,
}: {
  toc: TOCProviderProps['toc'];
  children: ReactNode;
}) {
  const mobile = useRef<HTMLDetailsElement>(null);

  return (
    <TOCProvider toc={toc} single>
      <div className="mx-auto w-full max-w-[900px] px-4 py-12 sm:px-6 xl:grid xl:max-w-[1180px] xl:grid-cols-[minmax(0,1fr)_15rem] xl:gap-12">
        <div className="min-w-0">
          <h1 className="mb-2 text-3xl font-semibold tracking-tight">Changelog</h1>
          <p className="mb-6 max-w-[60ch] text-fd-muted-foreground">
            What’s new in Retainer. Each day leads with the changes worth knowing about; smaller
            fixes and polish are folded underneath.
          </p>
          <details
            ref={mobile}
            className="sticky top-14 z-10 mb-6 rounded-lg border bg-fd-card xl:hidden"
          >
            <summary className="cursor-pointer px-4 py-2.5 text-sm font-medium">
              On this page
            </summary>
            <nav aria-label="On this page" className="px-4">
              <TOCScrollArea className="max-h-[50dvh]">
                <ChangelogContentsLinks
                  onSelect={() => {
                    if (mobile.current) mobile.current.open = false;
                  }}
                />
              </TOCScrollArea>
            </nav>
          </details>
          {children}
        </div>
        <nav
          aria-label="On this page"
          className="sticky top-24 hidden max-h-[calc(100dvh-7rem)] flex-col self-start xl:flex"
        >
          <p className="text-sm text-fd-muted-foreground">On this page</p>
          <TOCScrollArea>
            <ChangelogContentsLinks />
          </TOCScrollArea>
        </nav>
      </div>
    </TOCProvider>
  );
}
