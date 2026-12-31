import { AgentWorkload, pickAssignee, triageTicket } from '../../services/ticketTriage';

const triage = (text: string) => {
  const { category, priority } = triageTicket(text);
  return `${category} / ${priority}`;
};

describe('triageTicket', () => {
  it.each([
    ['I was charged twice, please refund me', 'Billing / high'],
    ['The app crashes when I open a report', 'Technical Support / medium'],
    ['Please add a new user to our workspace', 'Account Management / medium'],
    ['It would be great if we could sort by colour', 'Feature Request / low'],
    ['Nobody can log in, the whole office is blocked', 'Account Management / urgent'],
    ['Someone hacked our admin account', 'Account Management / urgent'],
  ])('%s -> %s', (text, expected) => {
    expect(triage(text)).toBe(expected);
  });

  it.each(['', 'Hello, please get in touch', 'asdf 123 ???'])(
    'leaves an unclear ticket General / medium: "%s"',
    (text) => {
      expect(triage(text)).toBe('General / medium');
    }
  );

  it('says so when two categories fit equally well, instead of guessing', () => {
    const result = triageTicket('invoice password');
    expect(result.category).toBe('General');
    expect(result.reasons[0]).toMatch(/fit equally well/);
  });

  it('understands negation', () => {
    expect(triage('This is not urgent')).toBe('General / low');
    expect(triage("I don't think this is an emergency")).toBe('General / medium');
    expect(triage('We have not been hacked')).toMatch(/medium$/);
    expect(triage('This is not a billing question')).toBe('General / medium');
    // Here the "not" is the complaint itself
    expect(triage('I did not get my refund')).toBe('Billing / high');
  });

  it('does not let a missing word cancel the next sentence', () => {
    expect(triage('It is not working. Urgent')).toBe('Technical Support / high');
  });

  it('reads curly apostrophes and quotes like plain ones', () => {
    expect(triage('I can’t log in')).toBe(triage("I can't log in"));
    expect(triage('The mail said “urgent”')).toBe('General / medium');
  });

  it('ignores quoted text', () => {
    expect(triage('Any news?\n> URGENT: everything is down')).toBe('General / medium');
    expect(triage('Any news?\nOn Monday Support wrote:\nURGENT: we are down')).toBe(
      'General / medium'
    );
    expect(triage('The newsletter said "urgent"')).toBe('General / medium');
  });

  it.each([
    ['This is not urgent, but all our stores are down', 'urgent'],
    ['The whole office is blocked. It was working fine now it is not', 'urgent'],
    ['Nobody could log in yesterday, everything is working again now', 'low'],
    ['It stopped working again', 'high'],
    ['I deleted all the spam, thanks', 'medium'],
    ['Everything was deleted successfully', 'medium'],
    ['All our customer records are gone', 'urgent'],
    ['We can no longer process payments', 'high'],
    ['cant log in', 'high'],
    ['Nothing urgent, just a typo', 'low'],
    ['I have a 5" screen, all our stores are down and a 7" tablet', 'urgent'],
    ['The report is down to 3 pages', 'medium'],
    ['Any news?\nOn Mon, 3 March 2025 at 10:00, Support Team\n<a@b.c> wrote:\nURGENT', 'medium'],
    ['Any news?\nFrom: Support\nSent: Monday\nURGENT', 'medium'],
  ])('priority of "%s" is %s', (text, expected) => {
    expect(triageTicket(text).priority).toBe(expected);
  });

  it('stays fast on a very long text', () => {
    const start = Date.now();
    triageTicket('\n'.repeat(50000));
    triageTicket('urgent '.repeat(7000));
    triageTicket('all a '.repeat(8000));
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('matches whole words only', () => {
    expect(triage('The nurgently billingsworth debugsy passwordless')).toBe('General / medium');
  });

  it('gives a reason for the category and for the priority', () => {
    expect(triageTicket('Refund needed asap').reasons).toEqual([
      'Billing: "refund"',
      'High: "asap"',
    ]);
  });
});

describe('pickAssignee', () => {
  const person = (id: string, role: string, unfinished: number): AgentWorkload => ({
    id,
    name: `Person ${id}`,
    role,
    unfinished,
  });

  it('sends urgent tickets to the least busy manager', () => {
    const people = [person('a', 'agent', 0), person('m', 'manager', 9), person('n', 'manager', 4)];
    expect(pickAssignee('urgent', people).agentId).toBe('n');
  });

  it('sends urgent tickets to an agent when there is no manager, and says so', () => {
    const result = pickAssignee('urgent', [person('a', 'agent', 2)]);
    expect(result.agentId).toBe('a');
    expect(result.reason).toMatch(/no manager is available/);
  });

  it('sends other tickets to the agent with the fewest unfinished tickets', () => {
    const people = [person('m', 'manager', 0), person('a', 'agent', 3), person('b', 'agent', 1)];
    expect(pickAssignee('high', people).agentId).toBe('b');
  });

  it('breaks ties the same way whatever the order', () => {
    const people = [person('b', 'agent', 1), person('a', 'agent', 1)];
    expect(pickAssignee('low', people).agentId).toBe('a');
    expect(pickAssignee('low', [...people].reverse()).agentId).toBe('a');
  });

  it('leaves the ticket unassigned and says so when there are no agents', () => {
    const nobody = { agentId: null, reason: 'Unassigned: no agent is available' };
    expect(pickAssignee('medium', [])).toEqual(nobody);
    expect(pickAssignee('medium', [person('x', 'admin', 0)])).toEqual(nobody);
  });
});
