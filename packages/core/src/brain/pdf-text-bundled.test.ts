/**
 * The release binary is one file: nothing of node_modules is next to it at run time.
 * This runs the extractor bundled the same way, outside the repository.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { build } from 'vite';

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sy-pdf-'));
  await build({
    configFile: false,
    logLevel: 'silent',
    ssr: { noExternal: true },
    build: {
      ssr: join(import.meta.dirname, 'pdf-text.ts'),
      outDir: dir,
      emptyOutDir: false,
      rolldownOptions: { output: { entryFileNames: 'pdf-text.mjs' } },
    },
  });
}, 60_000);

afterAll(() => rm(dir, { recursive: true, force: true }));

it('reads a PDF without node_modules', async () => {
  const pdf = await PDFDocument.create();
  for (const text of ['alpha one', 'gamma three']) {
    pdf.addPage([600, 800]).drawText(text, { x: 50, y: 700, size: 12 });
  }
  await writeFile(join(dir, 'in.pdf'), await pdf.save());
  await writeFile(
    join(dir, 'run.mjs'),
    `import { readFileSync } from 'node:fs';
     import { extractPdfText } from './pdf-text.mjs';
     const { pages } = await extractPdfText(readFileSync('in.pdf'));
     process.stdout.write('RESULT ' + JSON.stringify(pages));`
  );

  const { stdout } = await promisify(execFile)(process.execPath, ['run.mjs'], { cwd: dir });
  expect(stdout).toContain('RESULT ["alpha one","gamma three"]');
}, 60_000);
