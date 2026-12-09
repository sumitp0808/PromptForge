import { expect, it } from 'vitest';
import { pacificDay } from '../src/llm/pacificDay.js';

it.each([
  ['just before PST midnight', '2026-01-16T07:59:59.999Z', '2026-01-15'],
  ['at PST midnight', '2026-01-16T08:00:00.000Z', '2026-01-16'],
  ['just before PDT midnight', '2026-07-16T06:59:59.999Z', '2026-07-15'],
  ['at PDT midnight', '2026-07-16T07:00:00.000Z', '2026-07-16'],
  ['at Pacific midday', '2026-07-16T19:00:00.000Z', '2026-07-16'],
])('formats the Pacific day %s', (_description, instant, day) => {
  expect(pacificDay(Date.parse(instant))).toBe(day);
});
