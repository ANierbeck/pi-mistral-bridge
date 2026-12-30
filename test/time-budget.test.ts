import { describe, expect, it } from 'vitest';
import { timeBudgetMs } from './helpers/time-budget.ts';

describe('timeBudgetMs', () => {
  it('returns the budget unchanged without Stryker instrumentation', () => {
    expect(timeBudgetMs(2000, {})).toBe(2000);
  });

  it.skipIf('__stryker__' in globalThis)(
    'keeps budgets unchanged outside Stryker with the default scope',
    () => {
      expect(timeBudgetMs(2000)).toBe(2000);
    }
  );

  it('returns four times the budget under Stryker instrumentation', () => {
    expect(timeBudgetMs(2000, { __stryker__: {} })).toBe(8000);
  });
});
