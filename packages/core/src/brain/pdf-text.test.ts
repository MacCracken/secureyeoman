import { describe, it, expect } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { extractPdfText } from './pdf-text.js';

async function makePdf(
  pages: string[],
  meta: { title?: string; author?: string } = {}
): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  if (meta.title) pdf.setTitle(meta.title);
  if (meta.author) pdf.setAuthor(meta.author);
  for (const text of pages) {
    const page = pdf.addPage([600, 800]);
    if (text) page.drawText(text, { x: 50, y: 700, size: 12, lineHeight: 16 });
  }
  return Buffer.from(await pdf.save());
}

describe('extractPdfText', () => {
  it('returns the text of every page without page markers', async () => {
    const result = await extractPdfText(await makePdf(['First page\nsecond line', 'Next page']));
    expect(result.text).toBe('\n\nFirst page\nsecond line\n\nNext page');
    expect(result.pages).toEqual(['First page\nsecond line', 'Next page']);
    expect(result.numpages).toBe(2);
  });

  it('returns title and author', async () => {
    const buf = await makePdf(['x'], { title: 'Report Title', author: 'Ann Author' });
    const { info } = await extractPdfText(buf);
    expect(info).toMatchObject({ Title: 'Report Title', Author: 'Ann Author' });
  });

  it('separates words set apart on one line with a space', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([600, 800]);
    page.drawText('left', { x: 40, y: 700, size: 10 });
    page.drawText('right', { x: 320, y: 700, size: 10 });
    const { text } = await extractPdfText(Buffer.from(await pdf.save()));
    expect(text).toBe('\n\nleft right');
  });

  it('counts a page without text', async () => {
    expect(await extractPdfText(await makePdf(['']))).toMatchObject({ text: '\n\n', numpages: 1 });
  });

  it('leaves the caller its buffer', async () => {
    const buf = await makePdf(['x']);
    const before = Buffer.from(buf);
    await extractPdfText(buf);
    expect(buf.equals(before)).toBe(true);
  });

  it('rejects data that is not a pdf', async () => {
    await expect(extractPdfText(Buffer.from('not a pdf'))).rejects.toThrow('Invalid PDF');
  });
});
