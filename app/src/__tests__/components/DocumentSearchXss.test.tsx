// Render uploaded text as text, with markup only for matched words

import React from 'react';
import { render, screen } from '@testing-library/react';
import { DocumentSearch } from '../../components/search/DocumentSearch';
import { highlightSearchTerms } from '../../hooks/useDocumentSearch';

jest.mock('@/services/supabase', () => ({ supabase: {} }));

const mockUseDocumentSearch = jest.fn();
jest.mock('../../hooks/useDocumentSearch', () => ({
  ...jest.requireActual('../../hooks/useDocumentSearch'),
  useDocumentSearch: () => mockUseDocumentSearch(),
}));

const PAYLOAD = '<img src=x onerror="window.__xss = 1"> refund <script>window.__xss = 2</script> policy';

const hookState = (content: string, lastQuery: string) => ({
  search: jest.fn(),
  results: [
    { id: 'c1', content, similarity: 0.9, document_id: 'd1', document_name: 'Policy.pdf' },
  ],
  loading: false,
  error: null,
  lastQuery,
  searchStats: null,
  clearResults: jest.fn(),
  clearError: jest.fn(),
});

describe('highlightSearchTerms', () => {
  it('returns the content untouched when there is no usable query', () => {
    expect(highlightSearchTerms('hello world', '')).toEqual([{ text: 'hello world', highlight: false }]);
    expect(highlightSearchTerms('hello world', 'a b')).toEqual([{ text: 'hello world', highlight: false }]); // terms of 2 or fewer characters are skipped
  });

  it('flags matches case-insensitively and keeps the original casing', () => {
    expect(highlightSearchTerms('Refund policy and REFUND dates', 'refund')).toEqual([
      { text: 'Refund', highlight: true },
      { text: ' policy and ', highlight: false },
      { text: 'REFUND', highlight: true },
      { text: ' dates', highlight: false },
    ]);
  });

  it('highlights several terms without nesting', () => {
    const parts = highlightSearchTerms('refund policy', 'refund policy');
    expect(parts.filter(p => p.highlight).map(p => p.text)).toEqual(['refund', 'policy']);
  });

  it('treats regex characters in the query as plain text instead of throwing', () => {
    expect(() => highlightSearchTerms('price (USD) a.b', '(USD')).not.toThrow();
    expect(highlightSearchTerms('price (USD) a.b', '(USD').find(p => p.highlight)?.text).toBe('(USD');
    // "a.*" must match the literal text only, not "a.b"
    expect(highlightSearchTerms('a.b and a.*', 'a.*x').some(p => p.highlight)).toBe(false);
    expect(highlightSearchTerms('a.b and a.*', 'a.*').filter(p => p.highlight).map(p => p.text)).toEqual(['a.*']);
  });

  it('never returns HTML: markup in the content comes back as plain text pieces', () => {
    const joined = highlightSearchTerms(PAYLOAD, 'refund').map(p => p.text).join('');
    expect(joined).toBe(PAYLOAD);
  });
});

describe('DocumentSearch result card', () => {
  beforeEach(() => {
    delete (window as any).__xss;
  });

  it('shows markup in document text as text, not as elements', () => {
    mockUseDocumentSearch.mockReturnValue(hookState(PAYLOAD, 'refund'));

    render(<DocumentSearch />);

    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.getByText(/<img src=x onerror="window.__xss = 1">/)).toBeInTheDocument();
    expect((window as any).__xss).toBeUndefined();
  });

  it('still highlights the searched word', () => {
    mockUseDocumentSearch.mockReturnValue(hookState(PAYLOAD, 'refund'));

    render(<DocumentSearch />);

    const marks = screen.getAllByText('refund', { selector: 'mark' });
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveClass('search-highlight');
    expect(screen.getByText('Policy.pdf')).toBeInTheDocument();
  });
});
