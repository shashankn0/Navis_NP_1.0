// Sign out on profile failure: only a missing row may get a new agent profile

export {}; // makes this file a module (isolatedModules)

const mockCreateClient = jest.fn();
jest.mock('@supabase/supabase-js', () => ({ createClient: (...args: unknown[]) => (mockCreateClient as any)(...args) }));

const ORIGINAL_ENV = process.env;
type Result = { data: any; error: any };

// Build a client per test because CRA resets mocks
function loadAuthAPI(profileResults: Result[]) {
  const signOut = jest.fn().mockResolvedValue({ error: null });
  const signInWithPassword = jest.fn().mockResolvedValue({
    data: {
      user: { id: 'u1', email: 'a@example.com', user_metadata: {} },
      session: { access_token: 't', refresh_token: 'r', expires_at: 1, expires_in: 3600 },
    },
    error: null,
  });
  const inserted: any[] = [];
  const from = jest.fn(() => {
    const q: any = {};
    q.select = jest.fn(() => q);
    q.eq = jest.fn(() => q);
    q.insert = jest.fn((row: any) => {
      inserted.push(row);
      return q;
    });
    q.single = jest.fn(async () => profileResults.shift());
    return q;
  });
  mockCreateClient.mockReturnValue({ auth: { signInWithPassword, signOut }, from });

  let mod: typeof import('../../services/supabase');
  jest.isolateModules(() => {
    mod = require('../../services/supabase');
  });
  return { authAPI: mod!.authAPI, signOut, inserted };
}

const credentials = { email: 'a@example.com', password: 'not-a-real-password' };

describe('authAPI.login profile handling', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, REACT_APP_SUPABASE_URL: 'https://example.supabase.co', REACT_APP_SUPABASE_ANON_KEY: 'anon' };
  });
  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('signs out and throws when the profile cannot be loaded', async () => {
    const { authAPI, signOut } = loadAuthAPI([
      { data: null, error: { code: '42P17', message: 'infinite recursion detected in policy' } },
    ]);
    await expect(authAPI.login(credentials)).rejects.toThrow(/Could not load your profile: infinite recursion/);
    expect(signOut).toHaveBeenCalled();
  });

  it('signs out and throws when a missing profile cannot be created', async () => {
    const { authAPI, signOut } = loadAuthAPI([
      { data: null, error: { code: 'PGRST116', message: 'no rows' } },
      { data: null, error: { message: 'permission denied' } },
    ]);
    await expect(authAPI.login(credentials)).rejects.toThrow(/Could not create your profile: permission denied/);
    expect(signOut).toHaveBeenCalled();
  });

  it('creates a plain agent profile when none exists', async () => {
    const { authAPI, signOut, inserted } = loadAuthAPI([
      { data: null, error: { code: 'PGRST116', message: 'no rows' } },
      { data: { id: 'u1', role: 'agent', full_name: 'a@example.com', phone_number: null, email: 'a@example.com' }, error: null },
    ]);
    const result = await authAPI.login(credentials);
    expect(inserted[0]).toMatchObject({ id: 'u1', role: 'agent' });
    expect(result.user.role).toBe('agent');
    expect(result.user.name).not.toBe('Test User');
    expect(signOut).not.toHaveBeenCalled();
  });
});
