import type { Register } from 'claude-code';

// Pins "● retainer" under the prompt, beside other plugins' indicators,
// so it is visible at a glance that the Retainer plugin is loaded.
export const register: Register = (on) => {
  on('session.start', ($, e, next) => {
    $.ui.status('● retainer');
    return next(e);
  });
};
