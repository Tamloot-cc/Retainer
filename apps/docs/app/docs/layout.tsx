import { DocsLayout } from 'fumadocs-ui/layouts/notebook';
import type { ReactNode } from 'react';
import { layoutOptions } from '@/lib/layout-options';
import { source } from '@/lib/source';

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <DocsLayout
      {...layoutOptions}
      tree={source.getPageTree()}
      tabMode="navbar"
      nav={{ ...layoutOptions.nav, mode: 'top' }}
    >
      {children}
    </DocsLayout>
  );
}
