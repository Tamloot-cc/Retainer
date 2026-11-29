import { HomeLayout } from 'fumadocs-ui/layouts/home';
import type { Metadata } from 'next';
import { changelog } from '@/.source/server';
import { ChangelogTimeline } from '@/components/changelog';
import { layoutOptions } from '@/lib/layout-options';
import { getMDXComponents } from '@/mdx-components';

export const metadata: Metadata = {
  title: 'Changelog',
  description: 'New features and improvements in Retainer.',
};

export default function ChangelogPage() {
  const components = getMDXComponents();
  const entries = changelog.map(({ info, title, date, body: MDX }) => ({
    id: info.path.replace(/\.mdx?$/, ''),
    title,
    date: new Date(date),
    body: <MDX components={components} />,
  }));

  return (
    <HomeLayout
      {...layoutOptions}
      links={[{ text: 'Documentation', url: '/docs/' }, ...layoutOptions.links]}
    >
      <div className="mx-auto w-full max-w-[900px] px-4 py-12 sm:px-6">
        <h1 className="mb-6 text-3xl font-semibold tracking-tight">Changelog</h1>
        <ChangelogTimeline entries={entries} />
      </div>
    </HomeLayout>
  );
}
