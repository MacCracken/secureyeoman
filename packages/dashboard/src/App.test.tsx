// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, useLocation } from 'react-router-dom';
import App from './App';
import { AuthProvider } from './hooks/useAuth';
import { useLicense } from './hooks/useLicense';
import { clearAuthTokens, fetchPersonalities } from './api/client';
import { mockServer, reply } from './test/mock-server';

function Page() {
  const { pathname, search } = useLocation();
  const { hasFeature } = useLicense();
  return (
    <>
      <p>Page {pathname + search}</p>
      <p>{hasFeature('sso_saml') ? 'Single sign-on' : 'No single sign-on'}</p>
    </>
  );
}
vi.mock('./components/DashboardLayout', () => ({ DashboardLayout: () => <Page /> }));
vi.mock('./components/OfflineBanner', () => ({ OfflineBanner: () => null })); // needs IndexedDB

const signedIn = { accessToken: 'a.b.c', refreshToken: 'r', expiresIn: 900, tokenType: 'Bearer' };

function openAt(path: string) {
  window.history.replaceState(null, '', path);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <BrowserRouter>
        <AuthProvider>
          <App />
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

const signIn = async () => {
  await userEvent.type(await screen.findByLabelText('Password'), 'secret');
  await userEvent.click(screen.getByRole('button', { name: /sign in/i }));
};

describe('signing in', () => {
  beforeEach(() => {
    clearAuthTokens();
  });

  afterEach(() => {
    clearAuthTokens();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('leads to the page that was asked for', async () => {
    mockServer({ 'POST /auth/login': signedIn });
    openAt('/settings?tab=security');
    await signIn();
    expect(await screen.findByText('Page /settings?tab=security')).toBeInTheDocument();
  });

  it('asks for the licence once somebody has signed in, not before', async () => {
    const server = mockServer({
      'POST /auth/login': signedIn,
      'GET /license/status': {
        tier: 'community',
        valid: true,
        features: [],
        enforcementEnabled: true,
      },
    });
    openAt('/');
    await screen.findByLabelText('Password');
    expect(server.to('GET /license/status')).toHaveLength(0);
    await signIn();
    expect(await screen.findByText('No single sign-on')).toBeInTheDocument();
  });

  it('leads back to the page where the session ended', async () => {
    const server = mockServer({
      'POST /auth/login': signedIn,
      'GET /auth/verify': { valid: true },
      'GET /soul/personalities': { personalities: [] },
    });
    openAt('/skills?tab=community');
    await signIn();
    await screen.findByText('Page /skills?tab=community');

    server.routes['GET /soul/personalities'] = reply(401, { error: 'Invalid token' });
    server.routes['POST /auth/refresh'] = reply(401, { error: 'Invalid refresh token' });
    await act(async () => {
      await fetchPersonalities().catch(() => undefined);
    });
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
    server.routes['GET /soul/personalities'] = { personalities: [] };
    await signIn();
    expect(await screen.findByText('Page /skills?tab=community')).toBeInTheDocument();
  });
});
