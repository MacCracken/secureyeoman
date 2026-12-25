import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GatewayConfigSchema } from '@secureyeoman/shared';
import {
  apiCall,
  apiErrorMessage,
  extractFlag,
  extractBoolFlag,
  extractCommonFlags,
  findPersonality,
  formatCount,
  formatTime,
  formatUptime,
  formatTable,
  colorContext,
  readSecret,
  Spinner,
  unwrap,
} from './utils.js';
import { fakeTerminal, restoreTerminal } from './__tests__/terminal.js';

describe('extractFlag', () => {
  it('should extract flag with value', () => {
    const { value, rest } = extractFlag(['--port', '3001', '--json'], 'port');
    expect(value).toBe('3001');
    expect(rest).toEqual(['--json']);
  });

  it('should extract flag by alias', () => {
    const { value, rest } = extractFlag(['-p', '3001'], 'port', 'p');
    expect(value).toBe('3001');
    expect(rest).toEqual([]);
  });

  it('should extract --flag=value', () => {
    const { value, rest } = extractFlag(['--url=http://x?a=b', '--json'], 'url');
    expect(value).toBe('http://x?a=b');
    expect(rest).toEqual(['--json']);
  });

  it('should return undefined when flag not present', () => {
    const { value, rest } = extractFlag(['--json'], 'port');
    expect(value).toBeUndefined();
    expect(rest).toEqual(['--json']);
  });
});

describe('extractBoolFlag', () => {
  it('should detect boolean flag', () => {
    const { value, rest } = extractBoolFlag(['--json', '--url', 'http://x'], 'json');
    expect(value).toBe(true);
    expect(rest).toEqual(['--url', 'http://x']);
  });

  it('should detect alias', () => {
    const { value } = extractBoolFlag(['-h'], 'help', 'h');
    expect(value).toBe(true);
  });

  it('should return false when not present', () => {
    const { value } = extractBoolFlag(['--url', 'x'], 'json');
    expect(value).toBe(false);
  });
});

describe('extractCommonFlags', () => {
  beforeEach(() => {
    vi.stubEnv('SECUREYEOMAN_URL', undefined);
    vi.stubEnv('SECUREYEOMAN_TOKEN', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should take the token from SECUREYEOMAN_TOKEN when --token is not given', () => {
    vi.stubEnv('SECUREYEOMAN_TOKEN', 'from-env');
    expect(extractCommonFlags(['list']).token).toBe('from-env');
    expect(extractCommonFlags(['list', '--token', 'from-flag']).token).toBe('from-flag');
  });

  it('should have no token when neither is given', () => {
    expect(extractCommonFlags(['list']).token).toBeUndefined();
  });

  it('should drop the slash at the end of the server URL', () => {
    expect(extractCommonFlags(['--url', 'http://sy.test:3000/']).baseUrl).toBe(
      'http://sy.test:3000'
    );
    vi.stubEnv('SECUREYEOMAN_URL', 'http://env.test/');
    expect(extractCommonFlags([]).baseUrl).toBe('http://env.test');
  });

  it('should ask the port on which the gateway listens by default', () => {
    const { port } = GatewayConfigSchema.parse({});
    expect(extractCommonFlags([]).baseUrl).toBe(`http://127.0.0.1:${port}`);
    vi.stubEnv('SECUREYEOMAN_URL', '');
    expect(extractCommonFlags([]).baseUrl).toBe(`http://127.0.0.1:${port}`);
  });
});

describe('apiCall', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockImplementation(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should send a JWT as bearer token', async () => {
    await apiCall('http://sy.test', '/api/v1/tasks', { token: 'eyJ.a.b' });
    const { headers } = fetchMock.mock.calls[0]![1];
    expect(headers).toMatchObject({ Authorization: 'Bearer eyJ.a.b' });
    expect(headers).not.toHaveProperty('X-API-Key');
  });

  it('should send an API key as X-API-Key', async () => {
    await apiCall('http://sy.test', '/api/v1/tasks', { token: 'sck_abc' });
    const { headers } = fetchMock.mock.calls[0]![1];
    expect(headers).toMatchObject({ 'X-API-Key': 'sck_abc' });
    expect(headers).not.toHaveProperty('Authorization');
  });

  it('should leave the content type of a form to fetch', async () => {
    const form = new FormData();
    form.set('title', 'Report');
    await apiCall('http://sy.test', '/api/v1/brain/documents/upload', {
      method: 'POST',
      body: form,
    });
    const { headers, body } = fetchMock.mock.calls[0]![1];
    expect(body).toBe(form);
    expect(headers).not.toHaveProperty('Content-Type');
  });

  it('should name the cause when the server cannot be reached', async () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND sy.test'), { code: 'ENOTFOUND' });
    fetchMock.mockRejectedValue(new TypeError('fetch failed', { cause }));
    await expect(apiCall('http://sy.test', '/health')).rejects.toThrow(
      'Cannot reach http://sy.test: getaddrinfo ENOTFOUND sy.test'
    );
  });

  it('should ask whether the server is running when it refuses the connection', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    fetchMock.mockRejectedValue(new TypeError('fetch failed', { cause }));
    await expect(apiCall('http://sy.test', '/health')).rejects.toThrow('is the server running?');
  });
});

describe('apiErrorMessage', () => {
  it('should prefer the message of the gateway to the name of the status', () => {
    const data = { error: 'Not Found', message: 'Strategy not found', statusCode: 404 };
    expect(apiErrorMessage({ status: 404, data })).toBe('Strategy not found (HTTP 404)');
  });

  it('should show the error of sy-core', () => {
    const data = { error: 'strategy not found', statusCode: 404 };
    expect(apiErrorMessage({ status: 404, data })).toBe('strategy not found (HTTP 404)');
  });

  it('should show a plain text answer, but no page', () => {
    expect(apiErrorMessage({ status: 422, data: 'missing field `name`' })).toBe(
      'missing field `name` (HTTP 422)'
    );
    expect(apiErrorMessage({ status: 502, data: '<html>' })).toBe('HTTP 502');
    expect(apiErrorMessage({ status: 500, data: '' })).toBe('HTTP 500');
  });

  it('should say how to pass a token', () => {
    const data = { error: 'Unauthorized', message: 'Missing authentication credentials' };
    expect(apiErrorMessage({ status: 401, data })).toBe(
      'Missing authentication credentials (HTTP 401). Pass --token or set SECUREYEOMAN_TOKEN.'
    );
  });
});

describe('unwrap', () => {
  it('should find the object in the answer of either server', () => {
    const team = { id: 't-1' };
    expect(unwrap({ team }, 'team')).toBe(team);
    expect(unwrap(team, 'team')).toBe(team);
    expect(unwrap(null, 'team')).toBeNull();
  });
});

describe('findPersonality', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A server with 150 personalities that sends 100 at most. */
  const personalities = Array.from({ length: 150 }, (_, i) => ({ id: `p-${i}`, name: `Bot ${i}` }));
  const serve = (withTotal: boolean) => {
    const fetchMock = vi.fn(async (input: string) => {
      const query = new URL(input).searchParams;
      const offset = Number(query.get('offset'));
      const page = personalities.slice(offset, offset + Number(query.get('limit')));
      return Response.json({ personalities: page, ...(withTotal && { total: 150 }) });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('should find it by name in any case or by ID, on every page', async () => {
    serve(true);
    expect((await findPersonality('http://sy.test', 'jwt', 'bot 3')).id).toBe('p-3');
    expect((await findPersonality('http://sy.test', 'jwt', 'p-149')).name).toBe('Bot 149');
  });

  it('should end when there is none, also when the server sends no total', async () => {
    for (const withTotal of [true, false]) {
      const fetchMock = serve(withTotal);
      await expect(findPersonality('http://sy.test', 'jwt', 'nobody')).rejects.toThrow(
        'Personality not found: nobody'
      );
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
    }
  });

  it('should say why the server refuses', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: 'Forbidden', message: 'No access' }, { status: 403 })
    );
    await expect(findPersonality('http://sy.test', 'jwt', 'x')).rejects.toThrow(
      'Failed to fetch personalities: No access (HTTP 403)'
    );
  });
});

describe('readSecret', () => {
  afterEach(restoreTerminal);

  it('should ask on a terminal, without showing what is typed', async () => {
    const { keys, screen } = fakeTerminal();
    const err = { text: '' };
    const stderr = {
      write: (chunk: string) => ((err.text += chunk), true),
    } as unknown as NodeJS.WritableStream;
    const secret = readSecret('API key', stderr);
    keys.write('sk-1 \n');
    expect(await secret).toBe('sk-1');
    expect(err.text).toBe('API key: \n');
    expect(screen.text).not.toContain('sk-1');
  });

  it('should read a pipe silently, and end with it', async () => {
    const stderr = { write: vi.fn() } as unknown as NodeJS.WritableStream;
    const piped = fakeTerminal({ stdin: false, stdout: false });
    const secret = readSecret('API key', stderr);
    piped.keys.end('sk-1\n');
    expect(await secret).toBe('sk-1');
    const empty = fakeTerminal({ stdin: false, stdout: false });
    const nothing = readSecret('API key', stderr);
    empty.keys.end();
    expect(await nothing).toBe('');
    expect(stderr.write).not.toHaveBeenCalled();
  });
});

describe('formatTime', () => {
  it('should format timestamps and dates in UTC', () => {
    expect(formatTime(0)).toBe('1970-01-01 00:00:00');
    expect(formatTime('2026-01-31T23:59:59.123Z')).toBe('2026-01-31 23:59:59');
  });

  it('should not invent a time', () => {
    for (const time of [undefined, null, 'soon', Number.NaN]) {
      expect(formatTime(time)).toBe('n/a');
    }
  });
});

describe('formatCount', () => {
  it('should tell when the server has more than is shown', () => {
    expect(formatCount(50, 320)).toBe('50 of 320');
    expect(formatCount(3, 3)).toBe('3');
    expect(formatCount(3, undefined)).toBe('3');
  });
});

describe('formatUptime', () => {
  it('should format seconds only', () => {
    expect(formatUptime(45_000)).toBe('45s');
  });

  it('should format minutes and seconds', () => {
    expect(formatUptime(135_000)).toBe('2m 15s');
  });

  it('should format hours, minutes, seconds', () => {
    expect(formatUptime(8_103_000)).toBe('2h 15m 3s');
  });

  it('should handle zero', () => {
    expect(formatUptime(0)).toBe('0s');
  });
});

describe('formatTable', () => {
  it('should format rows with aligned columns', () => {
    const result = formatTable([
      { id: '1', name: 'foo' },
      { id: '22', name: 'bar' },
    ]);
    expect(result).toContain('ID');
    expect(result).toContain('NAME');
    expect(result).toContain('foo');
    expect(result).toContain('bar');
  });

  it('should return message for empty rows', () => {
    expect(formatTable([])).toBe('(no results)');
  });

  it('should respect column order', () => {
    const result = formatTable([{ a: '1', b: '2' }], ['b', 'a']);
    const headerLine = result.split('\n')[0];
    expect(headerLine.indexOf('B')).toBeLessThan(headerLine.indexOf('A'));
  });
});

describe('colorContext', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env['NO_COLOR'];
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  function makeTTYStream(): NodeJS.WritableStream {
    return { write: () => true, isTTY: true } as unknown as NodeJS.WritableStream;
  }

  function makePlainStream(): NodeJS.WritableStream {
    return { write: () => true } as NodeJS.WritableStream;
  }

  it('should return plain text on non-TTY streams', () => {
    const c = colorContext(makePlainStream());
    expect(c.green('hello')).toBe('hello');
    expect(c.red('error')).toBe('error');
    expect(c.yellow('warn')).toBe('warn');
    expect(c.dim('dim')).toBe('dim');
    expect(c.bold('bold')).toBe('bold');
  });

  it('should wrap text with ANSI codes on TTY streams', () => {
    const c = colorContext(makeTTYStream());
    const green = c.green('hello');
    expect(green).toContain('hello');
    expect(green).toContain('\x1b['); // has ANSI escape
    expect(green).toContain('\x1b[0m'); // reset code
  });

  it('should return plain text when NO_COLOR is set even on TTY', () => {
    process.env['NO_COLOR'] = '1';
    const c = colorContext(makeTTYStream());
    expect(c.green('hello')).toBe('hello');
  });

  it('should support all color variants', () => {
    const c = colorContext(makeTTYStream());
    expect(c.red('x')).toContain('\x1b[31m');
    expect(c.green('x')).toContain('\x1b[32m');
    expect(c.yellow('x')).toContain('\x1b[33m');
    expect(c.cyan('x')).toContain('\x1b[36m');
    expect(c.bold('x')).toContain('\x1b[1m');
    expect(c.dim('x')).toContain('\x1b[2m');
  });
});

describe('Spinner', () => {
  function makeStream() {
    let buf = '';
    const stream = {
      write: (s: string) => {
        buf += s;
        return true;
      },
    } as NodeJS.WritableStream;
    return { stream, getOutput: () => buf };
  }

  it('should be silent on start for non-TTY stream', () => {
    const { stream, getOutput } = makeStream();
    const spinner = new Spinner(stream);
    spinner.start('Loading');
    expect(getOutput()).toBe('');
  });

  it('should write success mark on stop for non-TTY', () => {
    const { stream, getOutput } = makeStream();
    const spinner = new Spinner(stream);
    spinner.start('Loading');
    spinner.stop('Done', true);
    expect(getOutput()).toContain('✓');
    expect(getOutput()).toContain('Done');
  });

  it('should write failure mark on stop with success=false', () => {
    const { stream, getOutput } = makeStream();
    const spinner = new Spinner(stream);
    spinner.start('Loading');
    spinner.stop('Failed', false);
    expect(getOutput()).toContain('✗');
    expect(getOutput()).toContain('Failed');
  });

  it('should not keep a command alive that fails before it stops', () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    const stream = Object.assign(makeStream().stream, { isTTY: true });
    vi.stubEnv('NO_COLOR', undefined);
    const spinner = new Spinner(stream);
    spinner.start('Loading');
    expect(interval.mock.results[0]!.value.hasRef()).toBe(false);
    spinner.stop('Done');
    interval.mockRestore();
    vi.unstubAllEnvs();
  });

  it('should handle stop called without start', () => {
    const { stream, getOutput } = makeStream();
    const spinner = new Spinner(stream);
    spinner.stop('Never started', true);
    expect(getOutput()).toContain('Never started');
  });
});
