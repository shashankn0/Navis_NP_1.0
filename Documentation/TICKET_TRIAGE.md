# Automatic ticket triage

When someone types a new ticket, the app suggests a category, a priority and an assignee, and says
why. It uses fixed word rules: no AI, no network call for the text, no cost, and the same text always
gives the same answer.

**It is not reliable for urgency.** In the test below it missed 21 of 22 urgent tickets. Treat it as
a helper that fills in the category, and let a person set the priority.

## How it works

- `app/src/services/ticketTriage.ts` holds the rules.
  - **Category:** words carry 1 to 3 points. The highest total wins. Fewer than 2 points, or a tie,
    stays General.
  - **Priority:** facts such as a security breach, or many people blocked, mean urgent. One blocked
    person, a wrong charge, a deadline or the word "urgent" mean high. "No rush", a typo or a feature
    request mean low. Anything else stays medium.
  - **Ignored:** negated words ("not urgent"), text in double quotes (for priority), and earlier
    emails below the message.
  - **Assignee:** urgent goes to the manager with the fewest unfinished tickets, or to an agent when
    there is no manager. Everything else goes to the agent with the fewest. Ties go by name, then id.
    Unfinished means open, in-progress or escalated.
- `app/src/hooks/useTicketTriage.ts` looks up agents and their workload when a form opens.
- `app/src/components/tickets/TriageNote.tsx` shows the suggestion, the reasons and any failure.

A person's choice always wins. The Tickets page fills all three fields in unless changed. The call
form fills in category and assignee, but a person must still pick the priority, as before. For a call,
only the typed title and description are scored, never the transcript.

If triage or the workload lookup fails, or the lookup takes over 8 seconds, the form says so and the
ticket can still be created, unassigned.

## Test result

All tickets are **made up**. They are not customer data, and these are not customer results.

- 40 practice tickets (`app/scripts/triage-data/dev.json`) were used while writing the rules.
- 100 held-out tickets (`heldout.json`) were written and labelled by a separate AI agent that did not
  see the rules. They were scored once, on 2026-12-31, after the rules were final, and the rules were
  not changed afterwards. No person has checked the labels.

| Held-out set, 100 tickets     | Always General / medium | Triage rules |
| ----------------------------- | ----------------------- | ------------ |
| Category correct              | 13                      | 68           |
| Priority correct              | 35                      | 50           |
| Urgent tickets missed (of 22) | 22                      | 21           |
| False urgent alarms           | 0                       | 0            |

Of the 22 urgent tickets, the rules called 1 urgent, 4 high and 17 medium. On the practice set they
scored 40/40 for category and 39/40 for priority and missed no urgent ticket. That gap shows the rules
learned the practice wording and do not carry over to new wording.

Run it from `app/` with Node 22.18 or newer:

```bash
node scripts/evaluate-triage.mjs heldout
```

Rules as scored, SHA-256 of `ticketTriage.ts` with LF line endings:
`8df59ed0e548d6e88acdf8fe1c1406b311aa3e8ad976beeb8ff455e488b4ecf8`.

Before improving the rules, write a **new** held-out set. Once anyone reads the errors in this one, it
is practice data.

### How tickets were labelled

- **Billing:** charges, invoices, refunds, payment methods, prices.
- **Technical Support:** something is broken, slow or showing errors.
- **Account Management:** sign-in, passwords, users, permissions, closing an account.
- **Feature Request:** something the product does not do yet.
- **General:** anything else, or too vague to tell.
- **urgent:** happening now and blocking many people, or a breach, data loss or safety risk.
- **high:** one customer fully blocked, money wrong, or a deadline within about a day.
- **medium:** an ordinary problem. **low:** a question, idea, thanks or cosmetic issue.

## Known limits

- **Database access rules are not verified.** If they hide other people's tickets, workload counts are
  too low and the wrong person is picked, with no error. The SQL in this folder lets users read only
  their own profile. If that is live, the only person suggested is the one creating the ticket.
- **The `manager` role is not verified.** If no profile has it, urgent tickets go to an agent.
- If the database refuses a ticket assigned to someone else, creation fails with its message. Choose
  "Leave unassigned" and try again.
- Workload is counted when the form opens, so two tickets created together can go to the same person.
- The two forms save different category names, as before: "Billing" on the Tickets page, "billing" on
  the call form. The call form has no feature request option, so it saves that as "other".
- English only.
