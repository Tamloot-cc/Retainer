import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import Image from 'next/image';
import { siteName } from './doc-page';
import { repository } from './guide-links';

export const layoutOptions = {
  nav: {
    url: '/docs/',
    title: (
      <span className="flex items-center gap-2">
        <Image src="/icon.svg" alt="" width={24} height={24} unoptimized />
        {siteName}
      </span>
    ),
  },
  githubUrl: repository,
  links: [
    { text: 'Changelog', url: '/changelog/' },
    { text: 'Open Retainer', url: 'https://retainer.tamloot.cc/app/', external: true },
    {
      type: 'menu',
      text: 'Resources',
      items: [
        { text: 'Releases', url: `${repository}/releases`, external: true },
        { text: 'OpenAPI specification', url: '/openapi.json', external: true },
        { text: 'Markdown index', url: '/llms.txt', external: true },
        { text: 'Docs MCP', url: '/docs/mcp/docs-server/' },
      ],
    },
  ],
} satisfies BaseLayoutProps;
