import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import Documents from '../../pages/Documents';

let mockToken = 'old-token';

jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' }, accessToken: mockToken }),
}));
jest.mock('@/services/supabase', () => ({ supabase: {} }));
jest.mock('../../components/search/DocumentSearch', () => ({ DocumentSearch: () => null }));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }));

const reply = (body: unknown) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
const list = {
  success: true,
  documents: [],
  pagination: { page: 1, limit: 20, total: 0, totalPages: 0, hasNextPage: false, hasPrevPage: false },
};

describe('Documents page', () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    mockToken = 'old-token';
    fetchMock.mockImplementation(() => reply(list));
    global.fetch = fetchMock as unknown as typeof fetch;
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('sends the refreshed token, not the one it first rendered with', async () => {
    const { rerender } = render(<Documents />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    mockToken = 'new-token';
    fetchMock.mockClear();
    rerender(<Documents />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer new-token');
  });

  it('warns instead of announcing success when indexing failed', async () => {
    fetchMock.mockImplementation((url: string) =>
      url.endsWith('/upload-document')
        ? reply({ success: true, warning: 'Indexing failed (HTTP 500)', document: { id: 'd1' } })
        : reply(list),
    );
    const { container } = render(<Documents />);

    // Query the hidden input directly because it has no role or label
    // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['x'], 'a.txt')] } });

    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
  });
});
