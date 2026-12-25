/** The local provider with real processes in the place of Python. */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalEmbeddingProvider } from './local.js';

describe('LocalEmbeddingProvider', () => {
  let dir: string;
  let provider: LocalEmbeddingProvider | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sy-embed-'));
  });
  afterEach(async () => {
    await provider?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const withPython = (script: string) => {
    const pythonPath = join(dir, 'python3');
    writeFileSync(pythonPath, `#!/bin/sh\n${script}\n`);
    chmodSync(pythonPath, 0o755);
    provider = new LocalEmbeddingProvider({ pythonPath });
    return provider;
  };

  it('embeds, and takes another process when one has ended', async () => {
    const local = withPython(
      `echo Loaded >&2; while read -r line; do echo '{"embeddings":[[1,2]]}'; done`
    );
    expect(await local.embed(['a'])).toEqual([[1, 2]]);
    await local.close();
    expect(await local.embed(['a'])).toEqual([[1, 2]]);
  });

  it('says that there is no Python instead of ending the gateway', async () => {
    provider = new LocalEmbeddingProvider({ pythonPath: join(dir, 'missing') });
    await expect(provider.embed(['a'])).rejects.toThrow(/cannot run .*missing: .*ENOENT/);
  });

  it('says at once why Python ended', async () => {
    const local = withPython(
      `echo 'Traceback:' >&2; echo "No module named 'sentence_transformers'" >&2; exit 1`
    );
    await expect(local.embed(['a'])).rejects.toThrow(
      "exited with code 1: No module named 'sentence_transformers'"
    );
  });
});
