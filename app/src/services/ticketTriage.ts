// Rule-based ticket triage: no network, no AI, same answer every time.
// How the rules were tested: Documentation/TICKET_TRIAGE.md. Re-score after any rule change.
import type { Ticket } from './tickets';

export type TicketPriority = Ticket['priority'];
export type TicketCategory =
  | 'General'
  | 'Technical Support'
  | 'Billing'
  | 'Account Management'
  | 'Feature Request';

export interface Triage {
  category: TicketCategory;
  priority: TicketPriority;
  reasons: string[];
}

export interface AgentWorkload {
  id: string;
  name: string;
  role: string;
  unfinished: number;
}

export interface Assignment {
  agentId: string | null;
  reason: string;
}

// A category needs at least this many points, and more than any other category
const MIN_CATEGORY_POINTS = 2;

// Built from strings so that a group of words such as PEOPLE can be reused
const words = (...alternatives: string[]) => new RegExp(`\\b(${alternatives.join('|')})\\b`, 'g');

const PEOPLE =
  '(users|customers|clients|staff|agents|employees|people|colleagues|members|teams?|stores|shops|locations|offices|branches|phones|lines)';
const NEW_SEATS =
  '(a |an |another |my |our |the |new |some |more ){0,3}(users?|team ?mates?|members?|colleagues?|seats?)';
const CANNOT =
  "(can't|cant|cannot|can not|can no longer|unable to|couldn't|could not|not able to|no longer able to)";
const DO_THE_JOB =
  '(log ?in|sign in|get in|access|work|open|use|send|receive|process|take|make|submit|check ?out|pay|ship|call|connect|print|place)';

// 3 = names the topic almost by itself, 2 = strong hint, 1 = only counts together with another hint
const CATEGORY_RULES: Array<[TicketCategory, number, RegExp]> = [
  [
    'Billing',
    3,
    words(
      'refund(s|ed|ing)?',
      'invoic(e|es|ed|ing)',
      'billing',
      'billed',
      'overcharged?',
      'double[- ]charged?',
      'charged (me |us )?(twice|again)'
    ),
  ],
  [
    'Billing',
    2,
    words(
      'charged?',
      'charges',
      'bills?',
      'receipts?',
      'payments?',
      '(credit|debit|company|bank|payment|our|my|new) card',
      'card (details|expires|expired|on file)',
      'bank statement',
      'subscription',
      'pricing',
      'discounts?',
      'coupon',
      'sales tax',
      'vat',
      'renewal'
    ),
  ],
  [
    'Billing',
    1,
    words(
      'paid',
      'pay',
      'prices?',
      'costs?',
      'money',
      'card',
      'plan',
      'bank',
      'yearly',
      'annual',
      'monthly',
      'quote'
    ),
  ],
  [
    'Technical Support',
    3,
    words(
      'crash(es|ed|ing)?',
      'bugs?',
      'error (message|code|page)',
      'outage',
      '(is|are|was|were|went|been) (completely |totally )?(down|offline)',
      'not (working|loading|syncing|responding|opening|sending|saving)',
      "(doesn't|does not|don't|won't|will not|stopped|isn't|aren't) (work|load|sync|open|save|send|respond|connect|play)(ing)?",
      'times? out',
      'timing out',
      'broken?'
    ),
  ],
  [
    'Technical Support',
    2,
    words(
      'errors?',
      'fail(s|ed|ing|ure)?',
      'frozen',
      'freez(es|ing)',
      'froze',
      'stuck',
      'slow',
      'laggy',
      'glitch(es|y)?',
      'blank',
      'disappeared',
      'vanished',
      'gone',
      'missing',
      'corrupt(ed)?',
      'duplicates?',
      'typo',
      'blurry',
      'misaligned',
      `${CANNOT} (open|upload|download|print|save|see|hear|connect|export|import)`
    ),
  ],
  [
    'Technical Support',
    1,
    words(
      'wrong',
      'page',
      'screen',
      'app',
      'browser',
      'button',
      'dashboard',
      'records',
      'audio',
      'upload(s|ing)?',
      'exports?',
      'import',
      'sync',
      'api',
      'integration',
      'update',
      'server',
      'website'
    ),
  ],
  [
    'Account Management',
    3,
    words(
      'passwords?',
      'log ?in(?! (page|screen))',
      'logging in',
      'sign in',
      'signing in',
      'logged out',
      'locked out',
      'two[- ]factor',
      '2fa',
      '(close|delete|deactivate|transfer) (my|our|the|this) account',
      '(into|accessed) (my|our) (\\w+ )?accounts?',
      `(add|remove|invite) ${NEW_SEATS}`
    ),
  ],
  [
    'Account Management',
    2,
    words(
      'permissions?',
      'admin (access|rights|account)',
      'access to',
      'username',
      '(change|update) (my|our|the) (email|name|phone|address|details|profile)',
      'ownership',
      'verification (code|email)',
      'hacked'
    ),
  ],
  [
    'Account Management',
    1,
    words(
      'accounts?',
      'profile',
      'users?',
      'roles?',
      'email address',
      'access',
      'new (starter|hire|employee|colleague)'
    ),
  ],
  [
    'Feature Request',
    3,
    words(
      'feature request',
      "(would|i'd|we'd) (really )?(love|like) (to see|it if|to have)",
      '(would|could) be (really |so )?(great|nice|helpful|useful|handy|cool) (if|to)',
      `(please|could you|can you) (add|build|support)(?! ${NEW_SEATS})`,
      'any plans? (to|for)',
      'on (the|your) roadmap',
      'wish (there was|you had|it (had|could)|i could|we could)'
    ),
  ],
  [
    'Feature Request',
    2,
    words(
      'suggestion',
      'suggest',
      "(there's|there is) no way to",
      'is there (any |a )?way to',
      'is it possible to',
      'do you support',
      'dark mode',
      'nice to have'
    ),
  ],
  ['Feature Request', 1, words('feature', 'idea', 'option', 'ability', 'add')],
];

const LOSABLE = '(data|records?|files?|documents?|tickets?|customers?|contacts?|orders?|history)';
// Facts that make a ticket urgent by themselves
const CRITICAL = words(
  '(security|data) (breach|incident|leak|loss)',
  'breach(ed)?',
  'hacked',
  'ransomware',
  '(someone|somebody|stranger) (else )?(has |is |have )?(got|logged|signed|accessed|changed|using|broke)( \\w+){0,3} (into|in|access|our|my)',
  '(lost|wiped|erased) (all|every|everything)',
  `deleted (all|every) (\\w+ ){0,3}${LOSABLE}`,
  `(all|every)( \\w+){0,3} ${LOSABLE}( \\w+){0,3} (gone|wiped|erased|vanished|disappeared|deleted)`,
  'everything (is |was |has |has been )?(gone(?! (well|smoothly|fine))|wiped|erased|vanished|disappeared)',
  "(another|other) (customers?|people|compan(y|ies)|clients?)('s?)? (data|records|details|information|tickets|accounts?)",
  'gas leak',
  'on fire',
  'injur(y|ed)',
  'unsafe',
  'electric shock'
);
const OUTAGE = words(
  'outage',
  '(is|are|went|been|gone) (completely |totally |all )?(down(?! to)|offline)',
  'down (since|for (maintenance|(\\w+ )?(minutes|hours|days)))'
);
const BLOCKED = words(
  `${CANNOT} (\\w+ ){0,2}${DO_THE_JOB}`,
  `(nobody|no one|none of (us|our|the))( \\w+){0,5} (can|is able to|are able to) (even )?${DO_THE_JOB}`,
  'locked out',
  'blocked',
  'stopped working',
  'at a standstill',
  'nothing works'
);
const MANY = words(
  'everyone',
  'everybody',
  'nobody',
  'no one',
  'all of us',
  'none of us',
  `(all|none|most|many|dozens|hundreds|thousands|multiple|[1-9]\\d+) (of )?(our |the |my )?(\\w+ )?${PEOPLE}`,
  '(whole|entire) (\\w+ )?(team|company|business|office|store|department|staff|site|floor)',
  'every (single )?(user|customer|client|store|shop|location|office|agent)'
);
const MONEY_WRONG = words(
  'overcharged?',
  'double[- ]charged?',
  'charged (me |us )?(twice|again|two times|three times|the wrong)',
  '(wrong|incorrect) (amount|charge|invoice)',
  'charged( \\w+){0,4} (after|but|instead)',
  "(never|didn't|did not|haven't|have not|still waiting)( \\w+){0,4} refund",
  'unauthori[sz]ed charge'
);
const DEADLINE = words(
  '(by|before|due|for) (the )?(end of (the )?day|eod|today|tonight|tomorrow|this (morning|afternoon|evening)|noon|midnight)',
  'in (an|one|two|three|a few|\\d+) hours?',
  '(need|needs|must|have to|has to)( \\w+){0,8} (today|tonight|tomorrow|this (morning|afternoon))',
  '(tomorrow|tonight|today) at',
  'deadline'
);
const CLAIM = words(
  'urgent(ly)?',
  'asap',
  'as soon as possible',
  'emergency',
  'critical',
  'immediately',
  'right away',
  'top priority'
);
const CALM = words(
  '(no|not in (a|any)) (big |real |particular |great )?(rush|hurry|urgency)',
  'not (at all |that |super |very |really |an? ){0,2}(urgent|emergency|critical)',
  'when(ever)? (you|someone|somebody|anyone) (can|gets?|has|have) (a |the |some )?(chance|time|moment|minute)',
  "whenever (is |it's |it is )?(convenient|possible|suits)",
  'low priority',
  'no big deal',
  'take your time'
);
// The problem is over, so even an outage can wait
const RESOLVED = words(
  '(already|now|since) (been )?(fixed|resolved|sorted)',
  "(it|it's|is|are|all|everything) (now )?(works?|working) (fine )?again",
  "(it|it's|is|are|all|everything) (now )?(works?|working) (fine )?now(?! (it|but|the|we|i))",
  'back up now'
);
const MINOR = words(
  'typo',
  'misspell(ed|ing)',
  'cosmetic',
  'just (wondering|curious|a question|wanted to (say|ask))',
  'quick question',
  'curious',
  'thank you for',
  'thanks for',
  'great (job|work)',
  'kudos',
  'out of interest',
  'slightly (off|misaligned)',
  '(what|how much) (would|does|do|is|are)( \\w+){0,4} (price|cost|hours)',
  'are you open',
  'opening hours',
  'do you (offer|have|support|accept)'
);

// "not urgent", "don't think this is an emergency": only filler words may sit in between
const NEGATED_BEFORE =
  /\b(not|no|nothing|never|without|\w+n't)( (a|an|the|any|be|been|being|is|it|it's|this|that|very|really|super|so|particularly|at|all|by|think|consider|need|exactly)){0,4} $/;
const NOT_ABOUT_BEFORE = /\b(not|isn't) (a |an |about |related to )(my |our |the |a )?$/;

// Where an earlier email starts: "On <date> <name> wrote:", or an Outlook header
const EARLIER_EMAIL =
  /^(?:on [^\n]{5,200}(?:\n[^\n]{0,100})?wrote:|-+ ?original message ?-+|from: [^\n]*\n(?:sent|date): [^\n]*)[ \t]*$/m;

/** Words from an earlier email are not today's problem. */
const dropQuotedEmail = (text: string) => text.split(EARLIER_EMAIL)[0].replace(/^[ \t]*>.*$/gm, '');

const findMatches = (text: string, pattern: RegExp, negatedBefore?: RegExp): string[] => {
  const matches = Array.from(text.matchAll(pattern))
    .filter(
      (match) => !negatedBefore?.test(text.slice(Math.max(0, match.index! - 100), match.index))
    )
    .map((match) => match[0].trim());
  return Array.from(new Set(matches));
};

const quote = (matches: string[]) => matches.map((word) => `"${word}"`).join(', ');

function pickCategory(text: string): { category: TicketCategory; reason: string } {
  const found = new Map<TicketCategory, { points: number; matches: string[] }>();
  CATEGORY_RULES.forEach(([category, points, pattern]) => {
    const matches = findMatches(text, pattern, NOT_ABOUT_BEFORE);
    const entry = found.get(category) ?? { points: 0, matches: [] };
    entry.points += points * matches.length;
    entry.matches.push(...matches);
    found.set(category, entry);
  });

  const [first, second] = Array.from(found).sort((a, b) => b[1].points - a[1].points);
  if (first[1].points < MIN_CATEGORY_POINTS) {
    return { category: 'General', reason: 'General: no clear category words' };
  }
  if (first[1].points === second[1].points) {
    return {
      category: 'General',
      reason: `General: ${first[0]} and ${second[0]} fit equally well`,
    };
  }
  return { category: first[0], reason: `${first[0]}: ${quote(first[1].matches)}` };
}

function pickPriority(text: string): { priority: TicketPriority; reason: string } {
  // Someone else's quoted words ("URGENT") say nothing about this ticket's urgency
  const ownWords = text.replace(/(?<!\d)"[^"\n]*"/g, ' ');
  const find = (pattern: RegExp) => findMatches(ownWords, pattern, NEGATED_BEFORE);

  const critical = find(CRITICAL);
  const outage = find(OUTAGE);
  const blocked = find(BLOCKED);
  const many = findMatches(ownWords, MANY);
  const calm = findMatches(ownWords, CALM);
  const resolved = find(RESOLVED);
  const minor = find(MINOR);
  const high = [...outage, ...blocked, ...find(MONEY_WRONG), ...find(DEADLINE), ...find(CLAIM)];

  if (critical.length > 0) return { priority: 'urgent', reason: `Urgent: ${quote(critical)}` };
  if (resolved.length > 0) return { priority: 'low', reason: `Low: ${quote(resolved)}` };
  // Checked before the calm words: many blocked people outweigh a polite "no rush"
  if (many.length > 0 && outage.length + blocked.length > 0) {
    return {
      priority: 'urgent',
      reason: `Urgent: many people affected, ${quote([...many, ...outage, ...blocked])}`,
    };
  }
  if (calm.length > 0) return { priority: 'low', reason: `Low: ${quote(calm)}` };
  if (high.length > 0) return { priority: 'high', reason: `High: ${quote(high)}` };
  if (minor.length > 0) return { priority: 'low', reason: `Low: ${quote(minor)}` };
  return { priority: 'medium', reason: 'Medium: no sign of high or low urgency' };
}

export function triageTicket(rawText: string): Triage {
  const plain = rawText.replace(/\r\n/g, '\n').replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  const text = dropQuotedEmail(plain.toLowerCase()).replace(/[ \t]+/g, ' ');
  const { category, reason: categoryReason } = pickCategory(text);
  const { priority, reason: priorityReason } = pickPriority(text);
  // A plain feature request can wait, even without words such as "no rush"
  if (category === 'Feature Request' && priority === 'medium') {
    return { category, priority: 'low', reasons: [categoryReason, 'Low: a feature request'] };
  }
  return { category, priority, reasons: [categoryReason, priorityReason] };
}

/** Urgent goes to the least busy manager, everything else to the least busy agent. */
export function pickAssignee(priority: TicketPriority, people: AgentWorkload[]): Assignment {
  const agents = people.filter((person) => person.role === 'agent');
  const managers = people.filter((person) => person.role === 'manager');
  const useManagers = priority === 'urgent' && managers.length > 0;

  // Name, then id, so equal workloads always give the same person
  const [pick] = [...(useManagers ? managers : agents)].sort(
    (a, b) =>
      a.unfinished - b.unfinished || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  );
  if (!pick) return { agentId: null, reason: 'Unassigned: no agent is available' };

  const why = `fewest unfinished tickets (${pick.unfinished})`;
  if (useManagers) return { agentId: pick.id, reason: `${pick.name}: urgent, manager with ${why}` };
  const noManager = priority === 'urgent' ? 'urgent but no manager is available, ' : '';
  return { agentId: pick.id, reason: `${pick.name}: ${noManager}agent with ${why}` };
}
