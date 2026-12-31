import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeToggle } from '../../components/ThemeToggle';

// Mock the useTheme hook
jest.mock('../../hooks/useTheme', () => ({
  useTheme: jest.fn(),
}));

const mockUseTheme = require('../../hooks/useTheme').useTheme;

describe('ThemeToggle Component', () => {
  const mockToggleTheme = jest.fn();
  const mockSetTheme = jest.fn();

  const useThemeState = (theme: string, resolvedTheme: 'light' | 'dark' = 'light') =>
    mockUseTheme.mockReturnValue({
      theme,
      resolvedTheme,
      toggleTheme: mockToggleTheme,
      setTheme: mockSetTheme,
      systemTheme: 'light',
    });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    ['light', 'light'],
    ['dark', 'dark'],
    ['system', 'light'],
  ] as const)('should render the trigger with the %s theme', (theme, resolved) => {
    useThemeState(theme, resolved);

    render(<ThemeToggle />);

    expect(screen.getByRole('button')).toBeInTheDocument();
    expect(screen.getByLabelText(/toggle theme/i)).toBeInTheDocument();
    expect(screen.queryByText('Light')).not.toBeInTheDocument();
  });

  it('should open the menu with the three themes when the button is clicked', () => {
    useThemeState('light');
    render(<ThemeToggle />);

    fireEvent.click(screen.getByLabelText(/toggle theme/i));

    expect(screen.getByText('Light')).toBeInTheDocument();
    expect(screen.getByText('Dark')).toBeInTheDocument();
    expect(screen.getByText('System')).toBeInTheDocument();
    expect(screen.getByLabelText(/toggle theme/i)).toHaveAttribute('aria-expanded', 'true');
  });

  it('should call setTheme with the chosen theme and close the menu', () => {
    useThemeState('light');
    render(<ThemeToggle />);

    fireEvent.click(screen.getByLabelText(/toggle theme/i));
    fireEvent.click(screen.getByText('Dark'));

    expect(mockSetTheme).toHaveBeenCalledTimes(1);
    expect(mockSetTheme).toHaveBeenCalledWith('dark');
    expect(screen.queryByText('Dark')).not.toBeInTheDocument();
  });

  it('should mark only the current theme with a check', () => {
    useThemeState('system');
    render(<ThemeToggle />);

    fireEvent.click(screen.getByLabelText(/toggle theme/i));

    expect(screen.getAllByText('✓')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /^System/ })).toHaveTextContent('✓');
  });

  it('should have proper accessibility attributes', () => {
    useThemeState('light');
    render(<ThemeToggle />);

    const button = screen.getByRole('button');
    expect(button).toHaveAttribute('aria-label');
    expect(button).toHaveAttribute('type', 'button');
  });

  it('should open the menu from the keyboard', () => {
    useThemeState('light');
    render(<ThemeToggle />);

    // Use Enter to exercise keyboard activation through user-event v13
    screen.getByLabelText(/toggle theme/i).focus();
    userEvent.keyboard('{enter}');

    expect(screen.getByText('Dark')).toBeInTheDocument();
  });
});
