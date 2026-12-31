import { useTicketTriage } from '@/hooks/useTicketTriage';

type TriageNoteProps = Pick<
  ReturnType<typeof useTicketTriage>,
  'triage' | 'assignment' | 'problems'
>;

/**
 * Shows what automatic triage suggests, and why, next to the fields it fills.
 * The warning is there because of the held-out score in Documentation/TICKET_TRIAGE.md.
 */
export function TriageNote({ triage, assignment, problems }: TriageNoteProps) {
  if (!triage && problems.length === 0) return null;
  return (
    <div className="rounded-md border border-border bg-muted p-3 text-sm">
      {problems.map((problem) => (
        <p key={problem} role="alert" className="text-red-700 dark:text-red-400">
          {problem}
        </p>
      ))}
      {triage && (
        <div role="status">
          <p className="font-medium">Suggested by rules. Pick another option to change it.</p>
          <ul className="list-disc pl-5 text-muted-foreground">
            {[...triage.reasons, `Assignee: ${assignment.reason}`].map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
          <p className="mt-1 font-medium">
            These rules often miss urgent tickets. Check the priority yourself.
          </p>
        </div>
      )}
    </div>
  );
}
