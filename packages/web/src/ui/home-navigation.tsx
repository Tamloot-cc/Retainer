import { msg } from '@lingui/core/macro';
import { Link, useLocation } from '@tanstack/react-router';
import {
  createContext,
  type ReactNode,
  type Ref,
  useContext,
  useLayoutEffect,
  useRef,
} from 'react';
import { useLocalizedI18n } from '../locales/context.js';
import { cn } from './core.js';

declare module '@tanstack/react-router' {
  interface HistoryState {
    focusNavigation?: string;
  }
}

export const HomeReviewContext = createContext({ count: 0, loading: false, visit: 0 });

export function HomeNavigation({ current }: { current: 'activity' | 'review' }) {
  const i18n = useLocalizedI18n(true);
  const label = i18n?._(msg`Home views`) ?? 'Home views';
  const review = i18n?._(msg`Needs review`) ?? 'Needs review';
  const activity = i18n?._(msg`Activity`) ?? 'Activity';
  const { count } = useContext(HomeReviewContext);
  const focus = useLocation({ select: (location) => location.state.focusNavigation });
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (focus === current)
      nav.current
        ?.querySelector<HTMLElement>('[aria-current="page"]')
        ?.focus({ preventScroll: true });
  }, [current, focus]);
  const item = (selected: boolean) =>
    cn(
      'inline-flex min-h-11 items-center gap-2 border-b-2 px-3 text-sm font-medium hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
      selected ? 'border-accent text-foreground' : 'border-transparent text-muted-foreground',
    );
  return (
    <nav
      ref={nav}
      aria-label={label}
      className="flex shrink-0 gap-2 border-b border-border px-3 md:px-5"
    >
      <Link
        to="/review"
        state={{ focusNavigation: 'review' }}
        aria-current={current === 'review' ? 'page' : false}
        activeOptions={{ exact: true }}
        className={item(current === 'review')}
      >
        {review}
        {count > 0 ? (
          <span className="rounded-full bg-muted px-1.5 text-xs tabular-nums">
            {/* i18n-lint-ignore: visual numeric badge capped at 99 */}
            {count > 99 ? '99+' : count}
          </span>
        ) : null}
      </Link>
      <Link
        to="/"
        state={{ focusNavigation: 'activity' }}
        search={{ home: 'activity' }}
        aria-current={current === 'activity' ? 'page' : false}
        activeOptions={{ exact: true }}
        className={item(current === 'activity')}
      >
        {activity}
      </Link>
    </nav>
  );
}

export function HomeScroll({
  children,
  scrollRef,
}: {
  children: ReactNode;
  scrollRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={scrollRef}
      data-home-scroll
      className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges]"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 pb-10 pt-5 md:px-8">
        {children}
      </div>
    </div>
  );
}
