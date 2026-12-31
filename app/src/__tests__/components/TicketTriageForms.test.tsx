import React from 'react';
import { configureStore } from '@reduxjs/toolkit';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import Tickets from '../../pages/Tickets';
import { CreateTicketModal } from '../../pages/modals/CreateTicketModal';
import { ticketAPI } from '../../services/tickets';
import * as rules from '../../services/ticketTriage';
import ticketsReducer from '../../store/ticketsSlice';

let mockCount: (agentId: string) => { count: number | null; error: { message: string } | null };

jest.mock('@/services/supabase', () => ({
  supabase: {
    from: () => ({
      select: () => ({
        eq: (_column: string, agentId: string) => ({ in: async () => mockCount(agentId) }),
      }),
    }),
  },
}));

const people = [
  { id: 'busy', name: 'Busy Agent', role: 'agent' },
  { id: 'free', name: 'Free Agent', role: 'agent' },
  { id: 'boss', name: 'The Manager', role: 'manager' },
];

const type = (element: HTMLElement, value: string) =>
  fireEvent.change(element, { target: { value } });

// Each form: how to open it, and the category value it saves for Billing
const forms = {
  'Tickets page': {
    billing: 'Billing',
    personPicksPriority: false,
    open: async () => {
      const store = configureStore({ reducer: { tickets: ticketsReducer } });
      render(
        <Provider store={store}>
          <Tickets />
        </Provider>
      );
      const button = await screen.findByRole('button', { name: /new ticket/i });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      return {
        title: screen.getByPlaceholderText('Brief description of the issue'),
        description: screen.getByPlaceholderText('Detailed description of the issue...'),
      };
    },
  },
  'call modal': {
    billing: 'billing',
    personPicksPriority: true,
    open: async () => {
      render(
        <CreateTicketModal
          show
          onClose={jest.fn()}
          transcript={[
            {
              id: 't1',
              speaker: 'customer',
              text: 'Someone hacked us, nobody can log in, the password is stolen',
              timestamp: new Date(),
            } as never,
          ]}
        />
      );
      return {
        title: screen.getByLabelText(/issue title/i),
        description: screen.getByLabelText(/issue description/i),
      };
    },
  },
};

describe.each(Object.entries(forms))('automatic triage: %s', (_name, form) => {
  let create: jest.SpyInstance;

  beforeEach(() => {
    mockCount = (agentId) => ({ count: agentId === 'busy' ? 5 : 1, error: null });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(ticketAPI, 'getAvailableAgents').mockResolvedValue(people as never);
    jest
      .spyOn(ticketAPI, 'getTickets')
      .mockResolvedValue({ tickets: [], total: 0, page: 1, limit: 20, totalPages: 0 } as never);
    create = jest
      .spyOn(ticketAPI, 'createTicket')
      .mockResolvedValue({ id: 'new', status: 'open', priority: 'low' } as never);
  });

  afterEach(() => jest.restoreAllMocks());

  const fill = async () => {
    const fields = await form.open();
    type(fields.title, 'Charged twice');
    type(fields.description, 'Please refund one of the two payments');
  };
  const submit = async () => {
    // The call form makes a person choose; take the suggestion unless the test chose already
    const priority = screen.getByLabelText(/^Priority/) as HTMLSelectElement;
    if (form.personPicksPriority && !priority.value) {
      type(priority, /suggested: (\w+)/.exec(priority.options[0].text)?.[1] ?? 'medium');
    }
    fireEvent.click(screen.getByRole('button', { name: /^create ticket$/i }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    return create.mock.calls[0][0];
  };

  it('fills in the suggestion, shows why, and scores only the typed text', async () => {
    await fill();
    expect(await screen.findByText(/Free Agent: agent with fewest unfinished/)).toBeInTheDocument();
    expect(screen.getByText(/^High: "charged twice"/)).toBeInTheDocument();
    expect(await submit()).toMatchObject({
      issue_category: form.billing,
      priority: 'high',
      assigned_to: 'free',
    });
  });

  it("lets a person's choice win", async () => {
    await fill();
    await screen.findByText(/Free Agent: agent with fewest unfinished/);
    type(screen.getByLabelText(/^Priority/), 'low');
    type(screen.getByLabelText('Assign To'), 'busy');
    const category = screen.getByLabelText('Category') as HTMLSelectElement;
    type(category, category.options[1].value);
    expect(await submit()).toMatchObject({
      issue_category: category.options[1].value,
      priority: 'low',
      assigned_to: 'busy',
    });
  });

  it('uses the priority a person picked when suggesting who gets it', async () => {
    await fill();
    await screen.findByText(/Free Agent: agent with fewest unfinished/);
    type(screen.getByLabelText(/^Priority/), 'urgent');
    expect(await submit()).toMatchObject({ priority: 'urgent', assigned_to: 'boss' });
  });

  it('can be left unassigned on purpose', async () => {
    await fill();
    await screen.findByText(/Free Agent: agent with fewest unfinished/);
    type(screen.getByLabelText('Assign To'), 'unassigned');
    expect((await submit()).assigned_to).toBeUndefined();
  });

  it('still creates the ticket, unassigned, when the workload lookup fails', async () => {
    mockCount = () => ({ count: null, error: { message: 'permission denied' } });
    await fill();
    expect(await screen.findByRole('alert')).toHaveTextContent(/workload.*permission denied/);
    const saved = await submit();
    expect(saved.assigned_to).toBeUndefined();
    expect(saved.priority).toBe('high');
  });

  it('says so when the workload lookup never answers', async () => {
    jest.useFakeTimers();
    try {
      jest.spyOn(ticketAPI, 'getAvailableAgents').mockReturnValue(new Promise(() => {}));
      await fill();
      expect(screen.getByText(/still loading agent workload/)).toBeInTheDocument();
      act(() => {
        jest.advanceTimersByTime(8000);
      });
      expect(screen.getByRole('alert')).toHaveTextContent(/no answer after 8 seconds/);
    } finally {
      jest.useRealTimers();
    }
  });

  it('still creates the ticket, unassigned, when triage itself fails', async () => {
    jest.spyOn(rules, 'triageTicket').mockImplementation(() => {
      throw new Error('bad rule');
    });
    await fill();
    expect(await screen.findByRole('alert')).toHaveTextContent(/Triage failed.*bad rule/);
    await waitFor(() => expect(screen.getByLabelText('Assign To')).toHaveValue(''));
    const saved = await submit();
    expect(saved.assigned_to).toBeUndefined();
    expect(saved.priority).toBe('medium');
  });
});

it('call modal: a person must choose the priority, with the suggestion in view', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(ticketAPI, 'getAvailableAgents').mockResolvedValue([] as never);
  const create = jest.spyOn(ticketAPI, 'createTicket');
  const fields = await forms['call modal'].open();
  type(fields.title, 'Charged twice');
  type(fields.description, 'Please refund one of the two payments');
  expect(await screen.findByText(/no agent is available/)).toBeInTheDocument();
  expect(screen.getByText(/suggested: high/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /^create ticket$/i }));
  expect(await screen.findByText('Priority is required')).toBeInTheDocument();
  expect(create).not.toHaveBeenCalled();
  jest.restoreAllMocks();
});
