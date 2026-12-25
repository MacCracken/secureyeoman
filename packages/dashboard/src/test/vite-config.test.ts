// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { build, type Plugin, type Rolldown } from 'vite';
import config from '../../vite.config';

const options = config({ command: 'build', mode: 'test' });

describe('vite.config', () => {
  it('ships every font that Excalidraw asks for', () => {
    const plugins = (options.plugins ?? []).flat() as Plugin[];
    const shipped = new Set<string | undefined>();
    for (const plugin of plugins.filter((p) => p.name === 'excalidraw-fonts')) {
      (plugin.generateBundle as (this: unknown) => void).call({
        emitFile: (file: { fileName?: string }) => shipped.add(file.fileName),
      });
    }

    const dist = dirname(createRequire(import.meta.url).resolve('@excalidraw/excalidraw'));
    const asked = readdirSync(dist)
      .filter((file) => file.endsWith('.js'))
      .flatMap(
        (file) => readFileSync(resolve(dist, file), 'utf8').match(/\.\/fonts\/[\w/.-]+/g) ?? []
      )
      .map((uri) => uri.replace('./', 'excalidraw/'));
    expect(asked.length).toBeGreaterThan(200);
    expect(asked.filter((file) => !shipped.has(file))).toEqual([]);
  });

  it(
    'does not make a page load Mermaid before it draws a diagram',
    { timeout: 60_000 },
    async () => {
      const page = 'virtual:page';
      const { output } = (await build({
        configFile: false,
        logLevel: 'silent',
        plugins: [
          {
            name: page,
            resolveId: (id) => (id === page ? id : undefined),
            load: (id) =>
              id === page ? "onclick = () => import('mermaid').then(console.log);" : undefined,
          },
        ],
        build: {
          write: false,
          rolldownOptions: { input: page, output: options.build?.rolldownOptions?.output },
        },
      })) as Rolldown.RolldownOutput;
      const chunks = output.filter((file) => file.type === 'chunk');
      const entry = chunks.find((chunk) => chunk.isEntry)!;
      const hasMermaid = (file: string) =>
        chunks.some(
          (chunk) =>
            chunk.fileName === file && chunk.moduleIds.some((id) => id.includes('/mermaid/'))
        );
      expect(entry.dynamicImports.filter(hasMermaid)).toHaveLength(1);
      expect(entry.imports.filter(hasMermaid)).toEqual([]);
    }
  );
});
