// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { useTabParam } from './useTabParam';

function Page() {
  const [tab, setTab] = useTabParam(['one', 'two', 'three'], 'one', { zwei: 'two' });
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  return (
    <>
      <output>{tab}</output>
      <p>{pathname + search}</p>
      <button onClick={() => setTab('one')}>open one</button>
      <button onClick={() => setTab('three')}>open three</button>
      <button onClick={() => void navigate(-1)}>back</button>
      <Link to="?tab=two">link to two</Link>
    </>
  );
}

function open(address: string) {
  render(
    <MemoryRouter initialEntries={['/before', address]}>
      <Page />
    </MemoryRouter>
  );
  return userEvent.setup();
}

describe('useTabParam', () => {
  it.each([
    ['/page', 'one'],
    ['/page?tab=two', 'two'],
    ['/page?tab=zwei', 'two'],
    ['/page?tab=unknown', 'one'],
  ])('%s opens %s', (address, tab) => {
    open(address);
    expect(screen.getByRole('status')).toHaveTextContent(tab);
  });

  it('keeps the chosen tab in the address, and follows links', async () => {
    const user = open('/page');
    await user.click(screen.getByText('open three'));
    expect(screen.getByText('/page?tab=three')).toBeInTheDocument();
    await user.click(screen.getByText('link to two'));
    expect(screen.getByRole('status')).toHaveTextContent('two');
    await user.click(screen.getByText('open one'));
    expect(screen.getByText('/page')).toBeInTheDocument();
  });

  it('leaves the page with "back", whatever tabs were open', async () => {
    const user = open('/page?tab=two');
    await user.click(screen.getByText('open three'));
    await user.click(screen.getByText('open one'));
    await user.click(screen.getByText('back'));
    expect(screen.getByText('/before')).toBeInTheDocument();
  });
});
