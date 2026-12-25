import { act } from '@testing-library/react';
import { vi } from 'vitest';

/**
 * What React Flow measures and jsdom does not provide. Without it nodes stay hidden and edges
 * are never drawn, because both wait for the size of the nodes.
 * See https://reactflow.dev/learn/advanced-use/testing
 */
export function mockReactFlowLayout(): void {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        // Reported later, like a browser does: the flow is not complete yet when a node asks.
        queueMicrotask(() => {
          act(() => {
            this.callback([{ target } as ResizeObserverEntry], this);
          });
        });
      }
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    'DOMMatrixReadOnly',
    class {
      m22: number;
      constructor(transform?: string) {
        this.m22 = Number(/scale\(([\d.]+)\)/.exec(transform ?? '')?.[1] ?? 1);
      }
    }
  );
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return parseFloat(this.style.width) || 1;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return parseFloat(this.style.height) || 1;
  });
  // Asked for the handle under the pointer when two steps are connected; there is no layout to ask.
  document.elementFromPoint = () => null;
  (SVGElement.prototype as unknown as { getBBox: () => DOMRect }).getBBox = () =>
    ({ x: 0, y: 0, width: 0, height: 0 }) as DOMRect;
}
