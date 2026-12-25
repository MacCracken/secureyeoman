// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const conf = readFileSync(resolve(import.meta.dirname, '../../nginx.conf'), 'utf8');

/** The directives of the location with this selector. */
function location(selector: string): string | undefined {
  const start = conf.indexOf(`location ${selector} {`);
  return start === -1 ? undefined : conf.slice(start, conf.indexOf('}', start));
}

describe('nginx.conf', () => {
  it('leaves the pages of the dashboard to index.html', () => {
    const proxied = [...conf.matchAll(/location (?:\S+ )?(\S+) \{/g)].map((m) => m[1]);
    expect(proxied).not.toContain('/metrics');
    expect(proxied.filter((path) => '/mission-control'.startsWith(path))).toEqual(['/']);
    expect(location('/')).toContain('try_files $uri $uri/ /index.html;');
  });

  it('allows voice input', () => {
    expect(conf).toMatch(/Permissions-Policy "[^"]*microphone=\(self\)/);
  });

  it('streams answers and takes uploads as large as the core does', () => {
    const api = location('^~ /api/');
    expect(api).toContain('proxy_buffering off;');
    expect(api).toContain('proxy_read_timeout 600s;');
    expect(api).toContain('client_max_body_size 10m;');
  });
});
