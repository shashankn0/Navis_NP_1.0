// Score the triage rules on made-up tickets. Run from app/ (Node 22.18+):
//   node scripts/evaluate-triage.mjs dev --errors     while changing rules
//   node scripts/evaluate-triage.mjs heldout          after the rules are final
import { readFileSync } from 'node:fs';
import { triageTicket } from '../src/services/ticketTriage.ts';

const [set, flag] = process.argv.slice(2);
if (!['dev', 'heldout'].includes(set))
  throw new Error('Usage: evaluate-triage.mjs <dev|heldout> [--errors]');

const tickets = JSON.parse(
  readFileSync(new URL(`./triage-data/${set}.json`, import.meta.url), 'utf8')
);
const percent = (n, total) => `${n}/${total} (${((100 * n) / total).toFixed(0)}%)`;
const urgent = tickets.filter((t) => t.priority === 'urgent');

function report(name, predict) {
  const guesses = new Map(tickets.map((t) => [t, predict(t)]));
  const right = (field) => tickets.filter((t) => guesses.get(t)[field] === t[field]).length;
  const calledUrgent = tickets.filter((t) => guesses.get(t).priority === 'urgent');
  console.log(`\n${name}`);
  console.log(`  category correct:      ${percent(right('category'), tickets.length)}`);
  console.log(`  priority correct:      ${percent(right('priority'), tickets.length)}`);
  console.log(
    `  urgent tickets missed: ${percent(urgent.filter((t) => guesses.get(t).priority !== 'urgent').length, urgent.length)}`
  );
  console.log(
    `  false urgent alarms:   ${calledUrgent.filter((t) => t.priority !== 'urgent').length} of ${calledUrgent.length} called urgent`
  );
  const landed = urgent.map((t) => guesses.get(t).priority);
  const count = (p) => landed.filter((guess) => guess === p).length;
  console.log(
    `  urgent tickets were called: urgent ${count('urgent')}, high ${count('high')}, medium ${count('medium')}, low ${count('low')}`
  );
  return guesses;
}

console.log(`${tickets.length} made-up tickets (${set} set), ${urgent.length} urgent`);
report('Baseline: always General / medium', () => ({ category: 'General', priority: 'medium' }));
const guesses = report('Triage rules', (t) => triageTicket(`${t.title}\n${t.description}`));

if (flag === '--errors') {
  for (const [t, g] of guesses) {
    if (g.category !== t.category || g.priority !== t.priority) {
      console.log(
        `\n${t.id} wanted ${t.category}/${t.priority}: ${t.title}\n   ${g.reasons.join(' | ')}`
      );
    }
  }
}
