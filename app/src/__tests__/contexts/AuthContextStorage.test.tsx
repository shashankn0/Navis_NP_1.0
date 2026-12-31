// Keep Supabase authoritative for the current token and database role

import React from 'react';
import { Provider } from 'react-redux';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { store } from '../../store/store';
import { AuthProvider, useAuth } from '../../contexts/AuthContext';

const mockRestoreSession = jest.fn();
const mockLogin = jest.fn();
const mockLogout = jest.fn();
const mockUnsubscribe = jest.fn();
let mockAuthListener: (event: string, session: { access_token: string } | null) => void;

jest.mock('../../services/supabase', () => ({
  authAPI: {
    restoreSession: () => mockRestoreSession(),
    login: (...args: unknown[]) => mockLogin(...args),
    logout: (...args: unknown[]) => mockLogout(...args),
  },
  supabase: {
    auth: {
      onAuthStateChange: (listener: typeof mockAuthListener) => {
        mockAuthListener = listener;
        return { data: { subscription: { unsubscribe: mockUnsubscribe } } };
      },
    },
  },
}));

const ann = { id: 'u1', email: 'ann@example.com', name: 'Ann', role: 'agent' as const };

function Probe() {
  const { user, accessToken, isLoading, signIn, signOut } = useAuth();
  return (
    <div>
      <p>{isLoading ? 'state: loading' : 'state: ready'}</p>
      <p>user: {user?.name ?? 'none'}</p>
      <p>token: {accessToken ?? 'none'}</p>
      <button onClick={() => signIn({ email: 'ann@example.com', password: 'not-a-real-password' })}>sign in</button>
      <button onClick={() => signOut()}>sign out</button>
    </div>
  );
}

const renderProbe = () =>
  render(
    <Provider store={store}>
      <AuthProvider>
        <Probe />
      </AuthProvider>
    </Provider>
  );

describe('AuthProvider storage', () => {
  beforeEach(() => {
    localStorage.clear();
    mockRestoreSession.mockResolvedValue(null);
    mockLogout.mockResolvedValue({ success: true, message: 'ok' });
  });

  it('deletes the old stored copies and restores the user and token from supabase-js', async () => {
    localStorage.setItem('navis-auth-tokens', '{"access_token":"stale"}');
    localStorage.setItem('navis-user', '{"role":"admin"}');
    mockRestoreSession.mockResolvedValue({ user: ann, accessToken: 'tok-1' });

    renderProbe();

    expect(await screen.findByText('user: Ann')).toBeInTheDocument();
    expect(screen.getByText('state: ready')).toBeInTheDocument();
    expect(localStorage.getItem('navis-auth-tokens')).toBeNull();
    expect(localStorage.getItem('navis-user')).toBeNull();
  });

  it('ignores a role stored in the browser: the user comes from restoreSession', async () => {
    localStorage.setItem('navis-user', JSON.stringify({ ...ann, name: 'Mallory', role: 'admin' }));
    mockRestoreSession.mockResolvedValue({ user: ann, accessToken: 'tok-1' });

    renderProbe();

    expect(await screen.findByText('user: Ann')).toBeInTheDocument();
    expect(screen.queryByText('user: Mallory')).not.toBeInTheDocument();
  });

  it('writes nothing to localStorage when signing in', async () => {
    mockLogin.mockResolvedValue({ success: true, user: ann, session: { access_token: 'tok-1' } });
    renderProbe();
    await screen.findByText('state: ready');

    userEvent.click(screen.getByText('sign in'));

    expect(await screen.findByText('user: Ann')).toBeInTheDocument();
    expect(Object.keys(localStorage)).toEqual([]);
  });

  it('follows the access token from supabase-js events and clears the user on sign-out', async () => {
    mockRestoreSession.mockResolvedValue({ user: ann, accessToken: 'tok-1' });
    renderProbe();
    await screen.findByText('user: Ann');

    act(() => mockAuthListener('TOKEN_REFRESHED', { access_token: 'tok-2' }));
    expect(screen.getByText('token: tok-2')).toBeInTheDocument();

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    act(() => mockAuthListener('SIGNED_OUT', null));
    expect(screen.getByText('user: none')).toBeInTheDocument();
    expect(screen.getByText('token: none')).toBeInTheDocument();
    expect(warn).toHaveBeenCalled(); // the reason for the logout is not silent
    warn.mockRestore();
  });

  it('ends up logged out, loudly, when the session cannot be restored', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockRestoreSession.mockRejectedValue(new Error('Could not load your profile: boom'));

    renderProbe();

    expect(await screen.findByText('state: ready')).toBeInTheDocument();
    expect(screen.getByText('user: none')).toBeInTheDocument();
    expect(error).toHaveBeenCalledWith('Could not restore the session:', expect.any(Error));
    error.mockRestore();
  });

  it('stops listening to supabase-js when it unmounts', async () => {
    const { unmount } = renderProbe();
    await screen.findByText('state: ready');

    unmount();

    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });
});
