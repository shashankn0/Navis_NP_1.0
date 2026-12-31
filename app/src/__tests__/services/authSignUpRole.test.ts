// Sign-up must never let the caller choose a role

export {}; // makes this file a module (isolatedModules)

const mockCreateClient = jest.fn();
jest.mock('@supabase/supabase-js', () => ({ createClient: (...args: unknown[]) => (mockCreateClient as any)(...args) }));

const ORIGINAL_ENV = process.env;

// Build a client per test because CRA resets mocks
function loadAuthAPI() {
  const signUp = jest.fn().mockResolvedValue({
    data: {
      user: { id: 'u1', email: 'a@example.com', user_metadata: {} },
      session: { access_token: 't', refresh_token: 'r', expires_in: 3600 },
    },
    error: null,
  });
  const inserted: any[] = [];
  const from = jest.fn(() => ({
    insert: jest.fn(async (rows: any[]) => {
      inserted.push(...rows);
      return { error: null };
    }),
  }));
  mockCreateClient.mockReturnValue({ auth: { signUp }, from });

  let mod: typeof import('../../services/supabase');
  jest.isolateModules(() => {
    mod = require('../../services/supabase');
  });
  return { authAPI: mod!.authAPI, signUp, inserted };
}

describe('authAPI.signUp role handling', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, REACT_APP_SUPABASE_URL: 'https://example.supabase.co', REACT_APP_SUPABASE_ANON_KEY: 'anon' };
  });
  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('sends no role to Supabase and creates a plain agent, even if the caller passes one', async () => {
    const { authAPI, signUp, inserted } = loadAuthAPI();

    // A caller that bypasses the TypeScript type and asks for admin anyway
    const result = await authAPI.signUp({
      email: 'a@example.com',
      password: 'not-a-real-password',
      fullName: 'A Person',
      role: 'admin',
    } as any);

    expect(signUp.mock.calls[0][0].options.data).not.toHaveProperty('role');
    expect(inserted[0].role).toBe('agent');
    expect(result.user.role).toBe('agent');
  });
});
