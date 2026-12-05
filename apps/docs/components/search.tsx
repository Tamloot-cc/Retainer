'use client';

import { experimental_useSearch as useSearch } from 'fumadocs-core/search/client';
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogFooter,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SharedProps,
  TagsList,
  TagsListItem,
} from 'fumadocs-ui/components/dialog/search';
import { useMemo, useState } from 'react';
import { docsSearchClient } from '../lib/search-client';

export default function DocsSearch(props: SharedProps) {
  const [tag, setTag] = useState<string | undefined>('all');
  const client = useMemo(
    () => docsSearchClient({ from: '/search-index.json', tag: tag === 'all' ? undefined : tag }),
    [tag],
  );
  const search = useSearch(client.search);

  return (
    <SearchDialog {...search} {...props}>
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList />
        <SearchDialogFooter>
          <TagsList tag={tag} onTagChange={setTag} allowClear={false}>
            <TagsListItem value="all">All</TagsListItem>
            <TagsListItem value="guides">Guides</TagsListItem>
            <TagsListItem value="mcp">MCP</TagsListItem>
            <TagsListItem value="cli">CLI</TagsListItem>
            <TagsListItem value="api">API Reference</TagsListItem>
          </TagsList>
        </SearchDialogFooter>
      </SearchDialogContent>
    </SearchDialog>
  );
}
