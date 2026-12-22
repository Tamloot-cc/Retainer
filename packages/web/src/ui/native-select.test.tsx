import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { renderLocalized as render } from '../test-render.js';
import { NativeSelect } from './native-select.js';

it('is a labelled native select that passes its props through', async () => {
  const onChange = vi.fn();
  render(
    // biome-ignore lint/a11y/noLabelWithoutControl: NativeSelect is the control.
    <label>
      Unit
      <NativeSelect
        name="unit"
        required
        defaultValue="minutes"
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="minutes">Minutes</option>
        <option value="hours">Hours</option>
      </NativeSelect>
    </label>,
  );
  const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Unit' });
  expect(select.name).toBe('unit');
  expect(select.required).toBe(true);
  await userEvent.selectOptions(select, 'hours');
  expect(onChange).toHaveBeenCalledWith('hours');
});
