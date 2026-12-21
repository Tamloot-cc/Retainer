import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import { loadUiLocale } from './locales/i18n.js';

await loadUiLocale('he');

afterEach(cleanup);
