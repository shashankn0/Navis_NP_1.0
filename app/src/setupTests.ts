// jest-dom adds custom jest matchers for asserting on DOM nodes.
// allows you to do things like:
// expect(element).toHaveTextContent(/react/i)
// learn more: https://github.com/testing-library/jest-dom
import '@testing-library/jest-dom';
import { TextDecoder, TextEncoder } from 'util';

// React Router v7 needs text codecs at import time and jsdom lacks them
Object.assign(global, { TextEncoder, TextDecoder });

// Only set up browser-specific mocks if we're in a browser-like environment
if (typeof window !== 'undefined') {
  // Use plain implementations: CRA resets Jest mocks before each test
  const noop = () => {};

  // Mock window.matchMedia for theme testing
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: noop, // deprecated
      removeListener: noop, // deprecated
      addEventListener: noop,
      removeEventListener: noop,
      dispatchEvent: () => false,
    }),
  });

  // Mock ResizeObserver
  global.ResizeObserver = class {
    observe = noop;
    unobserve = noop;
    disconnect = noop;
  };

  // Mock IntersectionObserver
  global.IntersectionObserver = class {
    root = null;
    rootMargin = '';
    thresholds = [];
    observe = noop;
    unobserve = noop;
    disconnect = noop;
    takeRecords = () => [];
  };
}

// Suppress console warnings during tests
const originalError = console.error;
beforeAll(() => {
  console.error = (...args: any[]) => {
    if (
      typeof args[0] === 'string' &&
      args[0].includes('Warning: ReactDOM.render is no longer supported')
    ) {
      return;
    }
    originalError.call(console, ...args);
  };
});

afterAll(() => {
  console.error = originalError;
});
