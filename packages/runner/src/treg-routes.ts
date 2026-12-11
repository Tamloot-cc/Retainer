export const TREG_ORIGIN = 'https://treg.to';

export const TREG_ROUTES = [
  'treg.people.search',
  'treg.people.enrich',
  'treg.people.identity.resolve',
  'treg.people.email.find',
  'treg.people.email.find.personal',
  'treg.people.email.verify',
  'treg.people.phone.find',
  'treg.companies.search',
  'treg.companies.similar',
  'treg.companies.enrich',
  'treg.companies.news',
  'treg.companies.jobs',
  'treg.companies.jobs.search',
  'treg.linkedin.user.profile',
  'treg.linkedin.user.posts',
  'treg.linkedin.company.profile',
  'treg.linkedin.company.posts',
  'treg.linkedin.post.detail',
  'treg.linkedin.post.comments',
  'treg.linkedin.post.reactions',
  'treg.web.search',
  'treg.web.search.news',
  'treg.web.search.publications',
  'treg.web.extract',
  'treg.web.extract.structured',
  'treg.web.crawl',
  'treg.web.map',
  'treg.web.url.metrics',
  'treg.web.backlinks.list',
  'treg.web.backlinks.summary',
  'treg.web.anchors.list',
  'treg.google.serp.organic',
  'treg.google.serp.news',
  'treg.google.serp.scholar',
  'treg.google.keywords.ideas',
  'treg.google.keywords.volume',
  'treg.google.keywords.trends',
  'treg.bing.serp.organic',
  'treg.jobs.salary.benchmark',
  'treg.x.user.profile',
  'treg.x.user.posts',
  'treg.x.post.comments',
  'treg.x.search.posts',
  'treg.instagram.user.profile',
  'treg.instagram.user.posts',
  'treg.instagram.user.reels',
  'treg.instagram.post.detail',
  'treg.instagram.post.comments',
  'treg.instagram.hashtag.posts',
  'treg.instagram.search.users',
  'treg.instagram.search.reels',
  'treg.tiktok.user.profile',
  'treg.tiktok.user.videos',
  'treg.tiktok.video.detail',
  'treg.tiktok.video.comments',
  'treg.tiktok.comment.replies',
  'treg.tiktok.search.users',
  'treg.tiktok.search.videos',
  'treg.facebook.user.profile',
  'treg.facebook.user.posts',
  'treg.facebook.post.comments',
  'treg.youtube.channel.profile',
  'treg.youtube.channel.videos',
  'treg.youtube.video.detail',
  'treg.youtube.video.comments',
  'treg.youtube.search.videos',
  'treg.reddit.subreddit.posts',
  'treg.reddit.post.detail',
  'treg.threads.search.posts',
] as const;

export type TregRoute = (typeof TREG_ROUTES)[number];

const routeIds: ReadonlySet<string> = new Set(TREG_ROUTES);
export const isTregRoute = (id: string): id is TregRoute => routeIds.has(id);
export const tregPlatform = (route: TregRoute) => route.split('.')[1];
export const tregPlatforms = new Set(TREG_ROUTES.map(tregPlatform));

type RouteSettings = {
  maxCost: number;
  exclude?: readonly string[];
  strictFilters?: true;
  verify?: 'true' | 'strict';
  domainMatch?: 'strict';
  decisive?: true;
};

const overrides: Partial<Record<TregRoute, Partial<RouteSettings>>> = {
  'treg.people.email.find': { maxCost: 0.05, verify: 'strict', domainMatch: 'strict' },
  'treg.people.email.find.personal': { verify: 'strict' },
  'treg.people.email.verify': { maxCost: 0.05, decisive: true },
  'treg.people.phone.find': { verify: 'true' },
  'treg.people.identity.resolve': { maxCost: 0.05 },
  'treg.people.search': { strictFilters: true },
  'treg.companies.search': { strictFilters: true },
  'treg.web.search': { maxCost: 0.02 },
  'treg.web.extract': { maxCost: 0.02, exclude: ['tavily', 'olostep'] },
};

export function tregRouteSettings(route: TregRoute): RouteSettings {
  return { maxCost: 0.25, ...overrides[route] };
}

/**
 * Fixed guidance for routes whose inputs combine badly (spec §5), added to the
 * route's summary in treg_find_tool. Measured on treg's live routes 2026-12-11.
 */
const advice: Partial<Record<TregRoute, string>> = {
  'treg.companies.search':
    'Describe the companies in q and write the place into it ("fintech startups in Berlin, Germany"). Leave country empty: no provider takes country with q, and with industry it misses. industry alone gives a broad list.',
};

export function tregRouteAdvice(route: TregRoute): string | undefined {
  return advice[route];
}
