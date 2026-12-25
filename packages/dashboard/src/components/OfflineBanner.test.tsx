// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { OfflineBanner } from './OfflineBanner';

vi.mock('../lib/offline-db', () => ({
  drainMutations: vi.fn().mockResolvedValue([]),
  removeMutation: vi.fn(),
}));

describe('OfflineBanner', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('says that changes are not saved while offline, and nothing when online', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { container } = render(<OfflineBanner />);
    expect(await screen.findByText('You are offline.')).toBeInTheDocument();
    expect(
      screen.getByText('Changes cannot be saved until the connection is back.')
    ).toBeInTheDocument();
    expect(screen.queryByText(/sync/i)).not.toBeInTheDocument();

    online.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(container).toBeEmptyDOMElement();
  });
});
