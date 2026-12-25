// @vitest-environment jsdom
/**
 * Mermaid diagrams in chat, with the real mermaid and DOMPurify packages.
 *
 * The diagram source is model output, so nothing in the rendered SVG may load a URL.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import mermaid from 'mermaid';
import { ChatMarkdown } from './ChatMarkdown';

vi.mock('../hooks/useTheme', () => ({
  useTheme: () => ({ isDark: false }),
}));

async function renderDiagram(code: string): Promise<SVGSVGElement> {
  const { container } = render(<ChatMarkdown content={`\`\`\`mermaid\n${code}\n\`\`\``} />);
  return waitFor(
    () => {
      const svg = container.querySelector<SVGSVGElement>('svg[aria-roledescription], svg.fake');
      if (!svg) throw new Error(`no diagram yet: ${container.textContent}`);
      return svg;
    },
    { timeout: 10_000 }
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ChatMarkdown with real Mermaid output', () => {
  it.each([
    [
      'flowchart',
      'flowchart TD\n  A[Start here] -->|yes| B{Choice}',
      ['Start here', 'yes', 'Choice'],
    ],
    ['sequence', 'sequenceDiagram\n  Alice->>Bob: Hello Bob', ['Alice', 'Bob', 'Hello Bob']],
    [
      'class',
      'classDiagram\n  Animal <|-- Duck\n  Animal : +int age',
      ['Animal', 'Duck', '+int age'],
    ],
    ['state', 'stateDiagram-v2\n  [*] --> Idle\n  Idle --> Busy: work', ['Idle', 'Busy', 'work']],
    ['pie', 'pie title Pets\n  "Dogs" : 386\n  "Cats" : 85', ['Pets', 'Dogs', 'Cats']],
  ])('keeps the labels of a %s diagram', async (_name, code, labels) => {
    const svg = await renderDiagram(code);
    for (const label of labels) expect(svg).toHaveTextContent(label);
  });

  it('drops the image of an image node and keeps its label', async () => {
    const code =
      'flowchart TD\n  A@{ img: "https://evil.example/x.png?q=1", label: "Pic label", w: 60, h: 60 }\n  A --> B[Plain]';
    // Guard: the unsanitized output does carry the image, so the check below means something
    expect((await mermaid.render('raw', code)).svg).toContain('<image href="https://evil.example');

    const svg = await renderDiagram(code);
    expect(svg.querySelector('image')).toBeNull();
    expect(svg.outerHTML).not.toContain('evil.example');
    expect(svg).toHaveTextContent('Pic label');
    expect(svg).toHaveTextContent('Plain');
  });

  it('does not let a diagram set remote styles through its own config', async () => {
    const remote = 'url(https://evil.example/a.svg#b)';
    const config = {
      theme: 'base',
      themeCSS: `.node { fill: ${remote}; } @import ${remote};`,
      fontFamily: `x; } @import ${remote}; b {`,
      themeVariables: { primaryColor: remote, lineColor: remote, fontFamily: remote },
    };
    const svg = await renderDiagram(
      `%%{init: ${JSON.stringify(config)}}%%\nflowchart TD\n  A[Hi] --> B[Plain]`
    );
    expect(svg.outerHTML).not.toContain('evil.example');
    expect(svg).toHaveTextContent('Plain');
  });

  it('strips feImage, scripts and event handlers from the SVG', async () => {
    vi.spyOn(mermaid, 'render').mockResolvedValue({
      svg:
        '<svg class="fake" xmlns="http://www.w3.org/2000/svg" onload="alert(1)">' +
        '<filter id="f"><feImage href="https://evil.example/f.png"/><feGaussianBlur stdDeviation="2"/></filter>' +
        '<image href="https://evil.example/i.png"/><script>alert(1)</script>' +
        '<foreignObject><img src="https://evil.example/h.png"/></foreignObject>' +
        '<text>kept</text></svg>',
    } as Awaited<ReturnType<typeof mermaid.render>>);
    const svg = await renderDiagram('flowchart TD\n  A --> B');
    expect(svg.outerHTML).not.toContain('evil.example');
    expect(svg.outerHTML).not.toContain('alert(1)');
    expect(svg.querySelector('feGaussianBlur')).not.toBeNull();
    expect(svg).toHaveTextContent('kept');
  });
});
