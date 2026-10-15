// services/supabase.ts must never fall back to a hardcoded project: without configuration it has
// to fail loudly instead of silently talking to someone's production database.

export {}; // makes this file a module (isolatedModules)

const mockCreateClient = jest.fn();
jest.mock('@supabase/supabase-js', () => ({ createClient: (...args: unknown[]) => (mockCreateClient as any)(...args) }));

const ORIGINAL_ENV = process.env;

function loadModule() {
  let mod: typeof import('../../services/supabase');
  jest.isolateModules(() => {
    mod = require('../../services/supabase');
  });
  return mod!;
}

describe('services/supabase configuration', () => {
  beforeEach(() => {
    mockCreateClient.mockClear();
    process.env = { ...ORIGINAL_ENV };
    delete process.env.REACT_APP_SUPABASE_URL;
    delete process.env.REACT_APP_SUPABASE_ANON_KEY;
  });
  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('throws a helpful error when nothing is configured', () => {
    expect(() => loadModule()).toThrow(/REACT_APP_SUPABASE_URL and REACT_APP_SUPABASE_ANON_KEY/);
    expect(() => loadModule()).toThrow(/\.env\.example/);
    expect(mockCreateClient).not.toHaveBeenCalled();
  });

  it('throws when only one of the two values is set', () => {
    process.env.REACT_APP_SUPABASE_URL = 'https://example.supabase.co';
    expect(() => loadModule()).toThrow(/Missing Supabase configuration/);

    delete process.env.REACT_APP_SUPABASE_URL;
    process.env.REACT_APP_SUPABASE_ANON_KEY = 'anon';
    expect(() => loadModule()).toThrow(/Missing Supabase configuration/);
    expect(mockCreateClient).not.toHaveBeenCalled();
  });

  it('creates the client from the environment, exactly as given', () => {
    process.env.REACT_APP_SUPABASE_URL = 'https://example.supabase.co';
    process.env.REACT_APP_SUPABASE_ANON_KEY = 'anon-key-123';
    mockCreateClient.mockReturnValue({ fake: 'client' }); // CRA resets mocks between tests
    const mod = loadModule();
    expect(mockCreateClient).toHaveBeenCalledWith('https://example.supabase.co', 'anon-key-123');
    expect(mod.supabase).toEqual({ fake: 'client' });
  });
});
