import type { Register } from 'claude-code';

// Shows "● retainer" in the mode labels at the right of the prompt footer
// (where "accept edits on" and other plugins' dots appear), so it is clear
// at a glance that the Retainer plugin is loaded. Written without JSX so
// scripts/register.test.mjs can import it under plain Node.
export const register: Register = (on) => {
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const { Box, Text } = $.ui.resolve(e);
    const dot = Text({ color: 'green', children: '● retainer' });
    if (e.props.modes.length === 0) return dot;
    return Box({ flexDirection: 'row', gap: 2, children: [await next(e), dot] });
  }).catch((_$, e, next) => next(e));
};
