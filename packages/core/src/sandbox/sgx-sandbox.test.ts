import { describe, expect, it, vi } from 'vitest';
import { SgxSandbox } from './sgx-sandbox.js';

describe('SgxSandbox', () => {
  it('is not available, so that the automatic choice passes it over', () => {
    const sandbox = new SgxSandbox();
    expect(sandbox.isAvailable()).toBe(false);
    expect(sandbox.getCapabilities().sgx).toBe(false);
  });

  it('refuses the task and says what is missing instead of running it unprotected', async () => {
    const task = vi.fn(async () => 'ran on the host');
    const sandbox: { run: (fn: typeof task) => Promise<{ success: boolean; error?: Error }> } =
      new SgxSandbox();
    const result = await sandbox.run(task);
    expect(task).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/was not run: SGX.*missing/);
  });
});
