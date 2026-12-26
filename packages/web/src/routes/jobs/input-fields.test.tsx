import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { renderLocalized as render } from '../../test-render.js';
import { JobInputForm } from './input-fields.js';

it('preserves omitted and explicit null values for optional inputs', async () => {
  const submit = vi.fn();
  const user = userEvent.setup();
  render(
    <JobInputForm
      schema={{
        type: 'object',
        required: ['required-empty'],
        properties: {
          comment: { type: 'string', nullable: true },
          empty: { type: 'null' },
          'required-empty': { type: 'null' },
        },
      }}
      onSubmit={submit}
    >
      <button type="submit">Review</button>
    </JobInputForm>,
  );

  expect(screen.getByRole('checkbox', { name: 'Required empty, No value' })).toHaveProperty(
    'disabled',
    true,
  );
  await user.click(screen.getByRole('button', { name: 'Review' }));
  expect(submit).toHaveBeenLastCalledWith({ 'required-empty': null });

  await user.click(screen.getByRole('checkbox', { name: 'Comment (optional)' }));
  await user.click(screen.getByRole('checkbox', { name: 'No value' }));
  await user.click(screen.getByRole('checkbox', { name: 'Empty (optional)' }));
  await user.click(screen.getByRole('button', { name: 'Review' }));
  expect(submit).toHaveBeenLastCalledWith({ comment: null, empty: null, 'required-empty': null });
});

it('answers an optional yes or no question with the checkbox alone', async () => {
  const submit = vi.fn();
  const user = userEvent.setup();
  render(
    <JobInputForm
      schema={{
        type: 'object',
        properties: { sendNow: { type: 'boolean', description: 'Skips the wait' } },
      }}
      onSubmit={submit}
    >
      <button type="submit">Start</button>
    </JobInputForm>,
  );

  await user.click(screen.getByRole('button', { name: 'Start' }));
  expect(submit).toHaveBeenLastCalledWith({});
  await user.click(screen.getByRole('checkbox', { name: 'Send Now' }));
  expect(screen.queryByRole('combobox')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Start' }));
  expect(submit).toHaveBeenLastCalledWith({ sendNow: true });
});
