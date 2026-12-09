import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { JobInputForm } from './input-fields.js';

it('preserves omitted and explicit null values for optional inputs', async () => {
  const submit = vi.fn();
  const user = userEvent.setup();
  render(
    <JobInputForm
      schema={{
        type: 'object',
        properties: {
          comment: { type: 'string', nullable: true },
          empty: { type: 'null' },
        },
      }}
      onSubmit={submit}
    >
      <button type="submit">Review</button>
    </JobInputForm>,
  );

  await user.click(screen.getByRole('button', { name: 'Review' }));
  expect(submit).toHaveBeenLastCalledWith({});

  await user.click(screen.getByRole('checkbox', { name: 'Comment (optional)' }));
  await user.click(screen.getByRole('checkbox', { name: 'No value' }));
  await user.click(screen.getByRole('checkbox', { name: 'Empty (optional)' }));
  await user.click(screen.getByRole('button', { name: 'Review' }));
  expect(submit).toHaveBeenLastCalledWith({ comment: null, empty: null });
});
