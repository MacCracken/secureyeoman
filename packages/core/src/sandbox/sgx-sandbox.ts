/**
 * SgxSandbox — reserved for Intel SGX enclaves. It refuses every task.
 *
 * An enclave needs a Gramine manifest that lists the hash of every file and is signed with a
 * key that the host trusts. SecureYeoman has neither, so there is nothing to start: the class
 * is here to say so instead of running the task somewhere else under the name of SGX.
 */

import { refused } from './task-process.js';
import type { Sandbox, SandboxCapabilities, SandboxResult } from './types.js';

export const SGX_MISSING =
  'a signed enclave for the task runner, which SecureYeoman does not include';

export class SgxSandbox implements Sandbox {
  isAvailable(): boolean {
    return false;
  }

  getCapabilities(): SandboxCapabilities {
    return {
      landlock: false,
      seccomp: false,
      namespaces: false,
      rlimits: false,
      platform: process.platform === 'linux' ? 'linux' : 'other',
      sgx: false,
    };
  }

  run<T>(): Promise<SandboxResult<T>> {
    return Promise.resolve(refused('SGX', `missing: ${SGX_MISSING}`));
  }
}
