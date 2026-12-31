import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { renderLocalized as render } from '../test-render.js';
import { ChangeLine, ReviewComparison, ReviewIntroduction, ReviewQueueFilter } from './review.js';

describe('Review inbox explanations', () => {
  it('starts on All and offers only categories with items', async () => {
    const onChange = vi.fn();
    render(
      <ReviewQueueFilter
        agentsAvailable
        value="all"
        counts={{ pendingAssertions: 2, schema: 0, mergeSuggestions: 1, agentQuestions: 1 }}
        onChange={onChange}
      />,
    );
    const filter = screen.getByRole('combobox', { name: 'Review queue' });
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'All (4)',
      'Proposed updates (2)',
      'Possible duplicates (1)',
      'Questions (1)',
    ]);
    await userEvent.selectOptions(filter, 'agentQuestions');
    expect(onChange).toHaveBeenCalledWith('agentQuestions');
  });

  it('keeps a selected category after its last item is handled and hides the filter for an empty All view', () => {
    const { rerender } = render(
      <ReviewQueueFilter value="schema" counts={{ schema: 0 }} onChange={vi.fn()} />,
    );
    const filter = screen.getByRole<HTMLSelectElement>('combobox');
    expect(filter.value).toBe('schema');
    expect(screen.getByRole('option', { name: 'Structure changes (0)' })).toBeTruthy();
    rerender(<ReviewQueueFilter value="all" counts={{ schema: 0 }} onChange={vi.fn()} />);
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('distinguishes a proposed value from the value the record currently holds', () => {
    render(<ReviewComparison current="CTO" proposed="CEO" />);
    expect(screen.getByText('Current value').parentElement?.textContent).toContain('CTO');
    expect(screen.getByText('Proposed value').parentElement?.textContent).toContain('CEO');
  });
  it('says who can act, and explains the queue from its info button', async () => {
    const { rerender } = render(<ReviewIntroduction category="schema" readOnly />);
    expect(screen.getByText(/Only a workspace admin can act/)).toBeTruthy();
    rerender(<ReviewIntroduction category="unresolvedParticipants" readOnly={false} />);
    expect(screen.queryByText(/can act on these/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^About / }));
    expect((await screen.findByRole('tooltip')).textContent).toContain(
      'Open the activity to fix its participants.',
    );
  });
  it('reads a structure change as was and now, inline when short and stacked when long', () => {
    const { container, rerender } = render(
      <ChangeLine label="Name" before="Engagement" after="Project" />,
    );
    expect(container.textContent).toBe('Namewas Engagementnow Project');
    expect(container.querySelector('svg')).toBeTruthy();
    rerender(<ChangeLine label="Description" before={'x'.repeat(60)} after="Short" />);
    expect(container.querySelector('svg')).toBeNull();
    rerender(<ChangeLine label="New option" after="Done" />);
    expect(container.textContent).toBe('New optionDone');
  });
});
