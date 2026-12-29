import { createEvent, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderLocalized as render } from '../test-render.js';
import { Tooltip, WithHint } from './tooltip.js';

const tap = (target: Element) => userEvent.pointer({ keys: '[TouchA]', target });

describe('Tooltip', () => {
  it('opens on a tap and closes on the next, with no hover to open it', async () => {
    render(<Tooltip content="Plain words">About</Tooltip>);
    const trigger = screen.getByRole('button', { name: 'About' });
    await tap(trigger);
    expect((await screen.findByRole('tooltip')).textContent).toContain('Plain words');
    await tap(trigger);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('leaves a link inside the trigger to navigate', () => {
    render(
      <Tooltip content="Plain words">
        <a href="#record">Acme</a>
      </Tooltip>,
    );
    const link = screen.getByRole('link', { name: 'Acme' });
    const click = createEvent.click(link);
    fireEvent(link, click);
    expect(click.defaultPrevented).toBe(false);
  });
});

describe('WithHint', () => {
  it('keeps the guidance out of the heading and behind the button', async () => {
    render(
      <WithHint label="Memory" hint="Only you see this.">
        <h2>Memory</h2>
      </WithHint>,
    );
    expect(screen.getByRole('heading', { name: 'Memory' })).toBeTruthy();
    expect(screen.queryByText('Only you see this.')).toBeNull();
    await tap(screen.getByRole('button', { name: /^About / }));
    expect((await screen.findByRole('tooltip')).textContent).toContain('Only you see this.');
  });

  // The browser test for recording settings covers the keyboard. user-event
  // sends no click to anything inside a disabled fieldset, though browsers do
  // for a span, so this sends the press and click itself.
  it('still opens inside a disabled form section', async () => {
    render(
      <fieldset disabled>
        <WithHint label="Memory" hint="Only you see this.">
          <h2>Memory</h2>
        </WithHint>
      </fieldset>,
    );
    const trigger = screen.getByRole('button', { name: /^About / });
    fireEvent.pointerDown(trigger, { pointerType: 'touch' });
    fireEvent.click(trigger);
    expect((await screen.findByRole('tooltip')).textContent).toContain('Only you see this.');
  });

  it('adds no button without guidance', () => {
    render(
      <WithHint label="Memory">
        <h2>Memory</h2>
      </WithHint>,
    );
    expect(screen.queryByRole('button')).toBeNull();
  });
});
