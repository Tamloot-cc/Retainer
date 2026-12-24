import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';

type Target =
  | { to: '/automations/$id'; id: string }
  | { to: '/voice-agents/$id'; id: string }
  | { to: '/jobs/plans/$planId'; id: string };

/**
 * Moves on to where an automation is shown, keeping the way back to the list
 * and any open chat. It moves once: the location changes while the next page
 * loads, and must not start the move again.
 */
export function Redirect({ to, id }: Target) {
  const navigate = useNavigate();
  const moved = useRef('');
  useEffect(() => {
    if (moved.current === `${to} ${id}`) return;
    moved.current = `${to} ${id}`;
    const state = (previous: object) => previous;
    if (to === '/jobs/plans/$planId')
      void navigate({ to, params: { planId: id }, search: {}, state, replace: true });
    else void navigate({ to, params: { id }, search: {}, state, replace: true });
  }, [navigate, to, id]);
  return null;
}
