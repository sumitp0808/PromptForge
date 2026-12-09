import { LlmError } from './errors.js';

export class AttemptBudget {
  private remaining: number;

  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new RangeError('Target attempt limit must be a positive safe integer');
    }
    this.remaining = limit;
  }

  reserve(): () => void {
    if (this.remaining === 0) {
      throw new LlmError('run_budget_exhausted', 'The run target attempt budget is exhausted');
    }

    this.remaining--;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.remaining++;
    };
  }
}
