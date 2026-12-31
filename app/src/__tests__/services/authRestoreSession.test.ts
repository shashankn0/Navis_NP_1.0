// Restore the Supabase session and read the role from the database

export {}; // makes this file a module (isolatedModules)

const mockCreateClient = jest.fn();
jest.mock('@supabase/supabase-js', () => ({ createClient: (...args: unknown[]) => (mockCreateClient as any)(...args) }));

const ORIGINAL_ENV = process.env;
type Result = { data: any; error: any };

// Build a client per test because CRA resets mocks
function loadAuthAPI(session: any, sessionError: any, profile: Result) {
  const signOut = jest.fn().mockResolvedValue({ error: null });
  const getSession = jest.fn().mockResolvedValue({ data: { session }, error: sessionError });
  const from = jest.fn(() => {
    const q: any = {};
    q.select = jest.fn(() => q);
    q.eq = jest.fn(() => q);
    q.single = jest.fn(async () => profile);
    return q;
  });
  mockCreateClient.mockReturnValue({ auth: { getSession, signOut }, from });

  let mod: typeof import('../../services/supabase');
  jest.isolateModules(() => {
    mod = require('../../services/supabase');
  });
  return { authAPI: mod!.authAPI, signOut, from };
}

const session = {
  access_token: 'tok-1',
  user: { id: 'u1', email: 'a@example.com', user_metadata: { full_name: 'Meta Name' } },
};

describe('authAPI.restoreSession', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, REACT_APP_SUPABASE_URL: 'https://example.supabase.co', REACT_APP_SUPABASE_ANON_KEY: 'anon' };
  });
  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('returns null, and asks the database nothing, when nobody is signed in', async () => {
    const { authAPI, from } = loadAuthAPI(null, null, { data: null, error: null });
    await expect(authAPI.restoreSession()).resolves.toBeNull();
    expect(from).not.toHaveBeenCalled();
  });

  it('takes the role and name from the profile row', async () => {
    const { authAPI } = loadAuthAPI(session, null, {
      data: { id: 'u1', role: 'supervisor', full_name: 'Ann Lee', phone_number: '+1555' },
      error: null,
    });
    const restored = await authAPI.restoreSession();
    expect(restored?.accessToken).toBe('tok-1');
    expect(restored?.user).toMatchObject({ id: 'u1', role: 'supervisor', name: 'Ann Lee', phone: '+1555' });
  });

  it('signs out and throws when the profile cannot be loaded', async () => {
    const { authAPI, signOut } = loadAuthAPI(session, null, {
      data: null,
      error: { code: '42P17', message: 'infinite recursion detected in policy' },
    });
    await expect(authAPI.restoreSession()).rejects.toThrow(/Could not load your profile: infinite recursion/);
    expect(signOut).toHaveBeenCalled();
  });

  it('throws a clear error when supabase-js cannot read the session', async () => {
    const { authAPI } = loadAuthAPI(null, { message: 'storage unavailable' }, { data: null, error: null });
    await expect(authAPI.restoreSession()).rejects.toThrow(/Could not restore your session: storage unavailable/);
  });
});
