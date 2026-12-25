import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { connect, fakeCore, passThrough } from '../test-support/fake-core.js';
import { registerPdfTools } from './pdf-tools.js';
import type { McpServiceConfig } from '@secureyeoman/shared';

// ─── Mocks ──────────────────────────────────────────────────────────────────

interface RegisteredTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  handler: (
    args: Record<string, unknown>
  ) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
}

function createMockServer() {
  const tools: RegisteredTool[] = [];
  return {
    tool: vi.fn(
      (
        name: string,
        description: string,
        schema: Record<string, unknown>,
        handler: (
          args: Record<string, unknown>
        ) => Promise<{ content: Array<{ type: string; text: string }> }>
      ) => {
        tools.push({ name, description, schema, handler });
      }
    ),
    _tools: tools,
  };
}

function createMockClient() {
  return {
    get: vi.fn().mockResolvedValue({ documents: [] }),
    post: vi.fn().mockResolvedValue({
      text: 'Hello World from PDF',
      pages: 2,
      info: { title: 'Test', author: 'Author' },
      wordCount: 4,
    }),
    put: vi.fn(),
    delete: vi.fn(),
  };
}

function createMockMiddleware() {
  return {
    rateLimiter: { check: vi.fn(() => ({ allowed: true })) },
    inputValidator: {
      validate: vi.fn(() => ({ valid: true, sanitized: {} })),
    },
    auditLogger: {
      log: vi.fn(),
      wrap: vi.fn((_name: string, _args: unknown, fn: () => Promise<unknown>) => fn()),
    },
    secretRedactor: { redact: vi.fn((result: unknown) => result) },
  };
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('registerPdfTools', () => {
  let mockServer: ReturnType<typeof createMockServer>;
  let mockClient: ReturnType<typeof createMockClient>;
  let mockMiddleware: ReturnType<typeof createMockMiddleware>;

  beforeEach(() => {
    mockServer = createMockServer();
    mockClient = createMockClient();
    mockMiddleware = createMockMiddleware();
  });

  function register(configOverrides?: Partial<McpServiceConfig>) {
    const config = {
      exposePdf: true,
      exposePdfAdvanced: true,
      ...configOverrides,
    } as McpServiceConfig;
    registerPdfTools(mockServer as never, mockClient as never, config, mockMiddleware as never);
  }

  it('registers exactly 11 tools', () => {
    register();
    expect(mockServer.tool).toHaveBeenCalledTimes(11);
  });

  it('registers pdf_extract_text', () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_extract_text');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('Extract text');
  });

  it('registers pdf_upload', () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_upload');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('Upload');
  });

  it('registers pdf_analyze', () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_analyze');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('Analyze');
  });

  it('registers pdf_search', () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_search');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('Search');
  });

  it('registers pdf_compare', () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_compare');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('Compare');
  });

  it('registers pdf_list', () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_list');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('List');
  });

  // ── Feature gate tests ──────────────────────────────────────────────────

  it('returns disabled error when exposePdf is false', async () => {
    register({ exposePdf: false });
    const tool = mockServer._tools.find((t) => t.name === 'pdf_extract_text')!;
    const result = await tool.handler({ pdfBase64: 'dGVzdA==' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('disabled');
  });

  // ── Handler tests ───────────────────────────────────────────────────────

  it('pdf_extract_text calls core extract endpoint', async () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_extract_text')!;
    const result = await tool.handler({ pdfBase64: 'dGVzdA==' });
    expect(mockClient.post).toHaveBeenCalledWith('/api/v1/brain/documents/extract', {
      pdfBase64: 'dGVzdA==',
      filename: undefined,
    });
    const data = JSON.parse(result.content[0]!.text);
    expect(data.text).toBe('Hello World from PDF');
    expect(data.pages).toBe(2);
  });

  it('pdf_analyze calls core analyze endpoint', async () => {
    mockClient.post.mockResolvedValueOnce({
      analysis: 'Summary of the document...',
      metadata: { pages: 2, wordCount: 100, processingTimeMs: 50, analysisType: 'summary' },
    });
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_analyze')!;
    const result = await tool.handler({ pdfBase64: 'dGVzdA==', analysisType: 'summary' });
    expect(mockClient.post).toHaveBeenCalledWith('/api/v1/brain/documents/analyze', {
      pdfBase64: 'dGVzdA==',
      analysisType: 'summary',
      customPrompt: undefined,
      maxLength: undefined,
    });
    expect(result.content).toHaveLength(1);
  });

  it('pdf_search finds matches in extracted text', async () => {
    mockClient.post.mockResolvedValueOnce({
      text: 'Hello World from PDF\fSecond page content',
      pages: 2,
    });
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_search')!;
    const result = await tool.handler({ pdfBase64: 'dGVzdA==', query: 'World' });
    const data = JSON.parse(result.content[0]!.text);
    expect(data.totalMatches).toBeGreaterThan(0);
    expect(data.matches[0].page).toBe(1);
    expect(data.matches[0].context).toContain('World');
  });

  it('pdf_search case-insensitive by default', async () => {
    mockClient.post.mockResolvedValueOnce({
      text: 'Hello WORLD test',
      pages: 1,
    });
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_search')!;
    const result = await tool.handler({ pdfBase64: 'dGVzdA==', query: 'world' });
    const data = JSON.parse(result.content[0]!.text);
    expect(data.totalMatches).toBe(1);
  });

  it('pdf_compare detects differences', async () => {
    mockClient.post
      .mockResolvedValueOnce({ text: 'line one\nline two\nline three', pages: 1 })
      .mockResolvedValueOnce({ text: 'line one\nline modified\nline three\nline four', pages: 1 });
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_compare')!;
    const result = await tool.handler({ pdfA_base64: 'YQ==', pdfB_base64: 'Yg==' });
    const data = JSON.parse(result.content[0]!.text);
    expect(data.additions).toBeGreaterThan(0);
    expect(data.deletions).toBeGreaterThan(0);
    expect(data.summary).toContain('additions');
  });

  describe('against core', () => {
    afterEach(() => void vi.unstubAllGlobals());

    const run = async (tool: string, args: Record<string, unknown>, routes = {}) => {
      const { client, requests } = fakeCore(routes);
      const config = { exposePdf: true, exposePdfAdvanced: true } as McpServiceConfig;
      const { call } = await connect((server) =>
        registerPdfTools(server, client, config, passThrough())
      );
      return { result: await call(tool, args), requests };
    };
    const UPLOAD = 'POST /api/v1/brain/documents/upload';
    const contract = {
      pdfBase64: Buffer.from('%PDF-1.7 terms').toString('base64'),
      filename: 'contract',
      visibility: 'shared',
    };

    it('pdf_upload sends the file itself', async () => {
      const answer = { document: { id: 'd1', status: 'ready', format: 'pdf' } };
      const { result, requests } = await run('pdf_upload', contract, { [UPLOAD]: answer });
      expect(result.json()).toEqual(answer);
      const form = requests[0]?.body as FormData;
      const file = form.get('file') as File;
      expect(file.name).toBe('contract.pdf');
      expect(await file.text()).toBe('%PDF-1.7 terms');
      expect(form.get('visibility')).toBe('shared');
      expect(form.get('title')).toBe('contract');
    });

    it('pdf_upload stores nothing in a core that cannot read PDFs', async () => {
      const { result, requests } = await run('pdf_upload', contract);
      expect(result.isError).toBe(true);
      expect(result.text).toContain('This core does not offer this function');
      expect(requests).toHaveLength(1);
    });

    it('pdf_upload reports a document that core could not index', async () => {
      const { result } = await run('pdf_upload', contract, {
        [UPLOAD]: { document: { status: 'error', errorMessage: 'bad XRef' } },
      });
      expect(result).toMatchObject({
        isError: true,
        text: 'The document was not indexed: bad XRef',
      });
    });

    it('pdf_list lists only PDFs, and only those in the state asked for', async () => {
      const documents = [
        { id: 'a', format: 'pdf', status: 'ready' },
        { id: 'b', format: 'txt', status: 'ready' },
        { id: 'c', format: 'pdf', status: 'error' },
      ];
      const routes = { 'GET /api/v1/brain/documents': { documents, total: 3 } };
      const ids = async (args: Record<string, unknown>) =>
        (await run('pdf_list', args, routes)).result.json().documents.map((d: any) => d.id);
      expect(await ids({})).toEqual(['a', 'c']);
      expect(await ids({ status: 'ready' })).toEqual(['a']);
    });
  });

  // ── Phase 122-B: Advanced PDF tools ─────────────────────────────────

  it('registers pdf_extract_pages', () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_extract_pages');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('page');
  });

  it('registers pdf_extract_tables', () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_extract_tables');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('table');
  });

  it('registers pdf_visual_analyze', () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_visual_analyze');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('structure');
  });

  it('registers pdf_summarize', () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_summarize');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('summary');
  });

  it('registers pdf_form_fields', () => {
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_form_fields');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('AcroForm');
  });

  it('returns disabled error when exposePdfAdvanced is false', async () => {
    register({ exposePdfAdvanced: false });
    const tool = mockServer._tools.find((t) => t.name === 'pdf_extract_pages')!;
    const result = await tool.handler({ pdfBase64: 'dGVzdA==' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('Advanced PDF tools are disabled');
  });

  it('pdf_extract_pages calls core extract-pages endpoint', async () => {
    mockClient.post.mockResolvedValueOnce({
      pages: [{ pageNumber: 1, text: 'Page 1 text', wordCount: 3 }],
      totalPages: 1,
      returnedPages: 1,
    });
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_extract_pages')!;
    const result = await tool.handler({ pdfBase64: 'dGVzdA==' });
    expect(mockClient.post).toHaveBeenCalledWith('/api/v1/brain/documents/extract-pages', {
      pdfBase64: 'dGVzdA==',
      pageRange: undefined,
    });
    const data = JSON.parse(result.content[0]!.text);
    expect(data.totalPages).toBe(1);
  });

  it('pdf_form_fields calls core form-fields endpoint', async () => {
    mockClient.post.mockResolvedValueOnce({
      fields: [{ name: 'name', type: 'text', isReadOnly: false }],
      totalFields: 1,
      hasForm: true,
    });
    register();
    const tool = mockServer._tools.find((t) => t.name === 'pdf_form_fields')!;
    const result = await tool.handler({ pdfBase64: 'dGVzdA==' });
    expect(mockClient.post).toHaveBeenCalledWith('/api/v1/brain/documents/form-fields', {
      pdfBase64: 'dGVzdA==',
    });
    const data = JSON.parse(result.content[0]!.text);
    expect(data.hasForm).toBe(true);
  });
});
