import { ticketAPI } from '../../services/tickets';
import { supabase } from '../../services/supabase';

// Fake `supabase.from('tickets').select('id', { count: 'exact', head: true }).eq(...)` over an
// in-memory table. Records the select options so the test can assert no rows are downloaded.
jest.mock('../../services/supabase', () => ({
  supabase: { from: jest.fn() },
}));

type Row = { status: string; priority: string };

function fakeTicketsTable(rows: Row[], opts: { failWith?: string } = {}) {
  const selectOptions: any[] = [];
  const from = jest.fn(() => {
    const filters: Array<[string, string]> = [];
    const builder: any = {
      select: (_columns: string, options: any) => {
        selectOptions.push(options);
        return builder;
      },
      eq: (column: string, value: string) => {
        filters.push([column, value]);
        return builder;
      },
      then: (resolve: (v: any) => void) => {
        if (opts.failWith) {
          resolve({ count: null, error: { message: opts.failWith } });
        } else {
          const count = rows.filter((r) => filters.every(([c, v]) => (r as any)[c] === v)).length;
          resolve({ count, error: null });
        }
      },
    };
    return builder;
  });
  (supabase.from as jest.Mock).mockImplementation(from);
  return { from, selectOptions };
}

describe('ticketAPI.getTicketStats', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('counts by status and priority', async () => {
    fakeTicketsTable([
      { status: 'open', priority: 'high' },
      { status: 'open', priority: 'low' },
      { status: 'in-progress', priority: 'high' },
      { status: 'resolved', priority: 'urgent' },
      { status: 'closed', priority: 'medium' },
    ]);

    const stats = await ticketAPI.getTicketStats();

    expect(stats).toEqual({
      total: 5,
      open: 2,
      inProgress: 1,
      resolved: 1,
      byPriority: { low: 1, medium: 1, high: 2, urgent: 1 },
    });
  });

  it('lists every priority, with zeros, even for an empty table', async () => {
    fakeTicketsTable([]);
    const stats = await ticketAPI.getTicketStats();
    expect(stats.total).toBe(0);
    expect(stats.byPriority).toEqual({ low: 0, medium: 0, high: 0, urgent: 0 });
  });

  it('only asks the database for counts (head: true), never for ticket rows', async () => {
    const { selectOptions } = fakeTicketsTable([{ status: 'open', priority: 'low' }]);
    await ticketAPI.getTicketStats();
    expect(selectOptions.length).toBeGreaterThan(0);
    for (const options of selectOptions) {
      expect(options).toEqual({ count: 'exact', head: true });
    }
  });

  it('surfaces database errors', async () => {
    fakeTicketsTable([], { failWith: 'permission denied for table tickets' });
    await expect(ticketAPI.getTicketStats()).rejects.toThrow('permission denied for table tickets');
  });
});
