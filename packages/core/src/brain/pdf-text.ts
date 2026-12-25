/**
 * PDF text extraction — the one place that talks to pdf-parse.
 */

export interface PdfText {
  /** Text of all pages, each page preceded by a blank line. */
  text: string;
  /** Text of each page, in order. */
  pages: string[];
  /** Number of pages in the document. */
  numpages: number;
  /** The document's Info dictionary, or null when it has none that can be read. */
  info: Record<string, unknown> | null;
}

/**
 * Load pdf-parse so that it also works in the single-file binary, where nothing of
 * node_modules is at hand: pdf.js would look there for its worker script and for the
 * canvas package that brings DOMMatrix.
 */
async function loadPdfParse() {
  // pdf.js only calculates with it when it draws, which is not done here, but it
  // makes one on loading.
  (globalThis as { DOMMatrix?: unknown }).DOMMatrix ??= Object;
  // Registers the worker on globalThis, where pdf.js looks before it opens the file.
  // @ts-expect-error -- the worker script comes without type declarations
  await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  return import('pdf-parse');
}

/**
 * Extract the text and basic metadata of a PDF.
 *
 * A page that cannot be read contributes no text; a document that cannot be
 * opened (not a PDF, encrypted) rejects.
 */
export async function extractPdfText(buf: Buffer): Promise<PdfText> {
  // Loaded on demand: pdf.js is large and most requests never need it.
  const { PDFParse } = await loadPdfParse();
  // pdf.js takes ownership of the array it is given, so hand it a copy.
  const parser = new PDFParse({ data: new Uint8Array(buf) });
  try {
    // Page 0 does not exist: this opens the document and reads its page count.
    const { total } = await parser.getText({ partial: [0] });
    const info = await parser.getInfo().then(
      (result) => (result.info as Record<string, unknown> | undefined) ?? null,
      () => null
    );

    const pages: string[] = [];
    for (let page = 1; page <= total; page++) {
      const pageText = await parser
        .getText({
          partial: [page],
          // Plain text only: no "-- 1 of 9 --" page markers, and a space rather
          // than a tab between words that are set apart on the same line.
          pageJoiner: '',
          cellSeparator: ' ',
        })
        .then(
          (result) => result.getPageText(page),
          () => ''
        );
      pages.push(pageText);
    }
    return { text: pages.map((page) => `\n\n${page}`).join(''), pages, numpages: total, info };
  } finally {
    await parser.destroy();
  }
}
