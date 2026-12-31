import { useEffect, useMemo, useState } from 'react';
import { supabase } from '@/services/supabase';
import { ticketAPI } from '@/services/tickets';
import {
  AgentWorkload,
  Assignment,
  pickAssignee,
  Triage,
  TicketCategory,
  TicketPriority,
  triageTicket,
} from '@/services/ticketTriage';

/** Select value for "leave this ticket unassigned"; '' means "use the suggestion". */
export const UNASSIGNED = 'unassigned';

const UNFINISHED = ['open', 'in-progress', 'escalated'];

const LOOKUP_TIMEOUT_MS = 8000;

type Agent = Omit<AgentWorkload, 'unfinished'>;

// shortcut: one count query per agent, move to one grouped database query past about 50 agents
const addWorkload = (agents: Agent[]): Promise<AgentWorkload[]> =>
  Promise.all(
    agents.map(async (agent) => {
      const { count, error } = await supabase
        .from('tickets')
        .select('id', { count: 'exact', head: true })
        .eq('assigned_to', agent.id)
        .in('status', UNFINISHED);
      if (error || count === null) {
        throw new Error(error?.message || 'the ticket count came back empty');
      }
      return { ...agent, unfinished: count };
    })
  );

interface Choices {
  priority: TicketPriority | '';
  assignee: string;
}

/**
 * Suggests category, priority and assignee for a ticket being typed.
 * A choice that is not '' always wins. A failure never blocks the ticket: it leaves it unassigned
 * and is returned in `problems` for the form to show.
 */
export function useTicketTriage(open: boolean, text: string, choices: Choices) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [workload, setWorkload] = useState<AgentWorkload[] | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let current = true;
    // A request that hangs must end in a visible message, not in "still loading" forever
    const timer = setTimeout(() => setLookupError('no answer after 8 seconds'), LOOKUP_TIMEOUT_MS);
    setWorkload(null);
    setLookupError(null);
    (async () => {
      try {
        const found: Agent[] = await ticketAPI.getAvailableAgents();
        if (current) setAgents(found);
        const counted = await addWorkload(found);
        if (current) {
          setWorkload(counted);
          setLookupError(null); // it was slow, not broken
        }
      } catch (error) {
        console.error('Agent workload lookup failed:', error);
        if (current) setLookupError(error instanceof Error ? error.message : 'unknown error');
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [open]);

  const { triage, triageError } = useMemo((): { triage: Triage | null; triageError?: string } => {
    if (!text.trim()) return { triage: null };
    try {
      return { triage: triageTicket(text) };
    } catch (error) {
      console.error('Ticket triage failed:', error);
      return {
        triage: null,
        triageError: error instanceof Error ? error.message : 'unknown error',
      };
    }
  }, [text]);

  const priority: TicketPriority = choices.priority || triage?.priority || 'medium';

  let assignment: Assignment;
  if (triageError) {
    assignment = { agentId: null, reason: 'Unassigned: triage failed' };
  } else if (lookupError) {
    assignment = { agentId: null, reason: 'Unassigned: agent workload is not available' };
  } else if (!workload) {
    assignment = { agentId: null, reason: 'Unassigned for now: still loading agent workload' };
  } else {
    assignment = pickAssignee(priority, workload);
  }

  const chosenAssignee = choices.assignee === UNASSIGNED ? null : choices.assignee;
  return {
    agents,
    triage,
    assignment,
    suggestedCategory: triage?.category ?? ('General' as TicketCategory),
    priority,
    assignedTo: choices.assignee ? chosenAssignee : assignment.agentId,
    problems: [
      ...(triageError ? [`Triage failed, using General / medium: ${triageError}`] : []),
      ...(lookupError
        ? [`Could not look up agent workload, so nobody is suggested: ${lookupError}`]
        : []),
    ],
  };
}
