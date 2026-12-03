import type { Register } from 'claude-code';

// Shows Retainer in the mode labels at the right of the prompt footer
// (beside "accept edits on" and other plugins' dots), coloured by how the
// plugin's MCP server stands. Pressing it opens /mcp, where the person signs
// in or reconnects. Written without JSX so scripts/register.test.mjs can
// import it under plain Node.

const SERVERS = { plugin: 'engine', key: 'servers' } as const;
const SERVER = 'plugin:retainer:retainer';

type ServerState = 'connected' | 'pending' | 'failed' | 'needs-auth' | 'disabled' | undefined;

export function indicator(state: ServerState) {
  switch (state) {
    case 'needs-auth':
      return { text: '○ retainer · sign in', color: 'yellow' } as const;
    case 'failed':
      return { text: '✕ retainer · reconnect', color: 'red' } as const;
    case 'pending':
      return { text: '◌ retainer', color: 'gray' } as const;
    case 'disabled':
      return { text: '○ retainer · off', color: 'gray' } as const;
    default:
      return { text: '● retainer', color: 'green' } as const;
  }
}

export const register: Register = (on) => {
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const { Box, Text, Button } = $.ui.resolve(e);
    const { value: servers } = await $.state.get(SERVERS);
    const { text, color } = indicator(servers?.find((s) => s.name === SERVER)?.state);
    const openMcp = () => {
      $.command.run({ command: 'mcp' }).catch(() => {
        $.ui.toast('Run /mcp and pick plugin:retainer:retainer to sign in.');
      });
    };
    const dot = Button({
      key: 'retainer',
      plain: true,
      label: 'retainer',
      onPress: openMcp,
      children: Text({ color, children: text }),
    });
    // Always keep what the rest of the chain draws (the engine's labels and
    // other plugins' indicators), and add the dot after it.
    return Box({ flexDirection: 'row', gap: 2, children: [await next(e), dot] });
  }).catch((_$, e, next) => next(e));
};
