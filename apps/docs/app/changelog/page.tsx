import { HomeLayout } from 'fumadocs-ui/layouts/home';
import type { Metadata } from 'next';
import { changelog } from '@/.source/server';
import { ChangelogTimeline, changelogDayFormat } from '@/components/changelog';
import { ChangelogContents } from '@/components/changelog-contents';
import { layoutOptions } from '@/lib/layout-options';
import { getMDXComponents } from '@/mdx-components';

export const metadata: Metadata = {
  title: 'Changelog',
  description: 'New features and improvements in Retainer.',
};

export default function ChangelogPage() {
  const components = getMDXComponents();
  const entries = changelog
    .map(({ info, title, date, _exports, body: MDX }) => ({
      id: info.path.replace(/\.mdx?$/, ''),
      title,
      date: new Date(date),
      quiet: _exports.quiet === true,
      body: <MDX components={components} />,
    }))
    .sort((a, b) => b.date.getTime() - a.date.getTime());
  const toc = entries.map(({ id, date, title }) => ({
    title: `${changelogDayFormat.format(date)} · ${title}`,
    url: `#${id}`,
    depth: 2,
  }));

  return (
    <HomeLayout
      {...layoutOptions}
      links={[{ text: 'Documentation', url: '/docs/' }, ...layoutOptions.links]}
    >
      <ChangelogContents toc={toc}>
        <ChangelogTimeline entries={entries} />
      </ChangelogContents>
    </HomeLayout>
  );
}
