import { expect, it } from 'vitest';
import { pageAddress, withoutPageAddresses } from './page-address.js';
import { newToken } from './pages/tokens.js';

it('takes the key out of every page address, and leaves other links alone', () => {
  const url = pageAddress('https://pages.example.com', newToken());
  expect(withoutPageAddresses(`See ${url}, or ${url}?a=1.`)).toBe(
    'See https://pages.example.com/p/…, or https://pages.example.com/p/…?a=1.',
  );
  const other = 'https://shop.example.com/p/blue-shoes and https://example.com/pages/1';
  expect(withoutPageAddresses(other)).toBe(other);
});
