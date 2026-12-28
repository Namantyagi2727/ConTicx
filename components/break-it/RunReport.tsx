import type { AccountCode, EntryView, RunView, StepView } from "@/lib/break-it-scenarios";
import {
  ACCOUNTS,
  ENTRY_KIND,
  ORDER_STATUS,
  OUTCOME,
  plural,
  problemText,
  runHolds,
  signed,
  utcTime,
} from "./labels";

const accountLabel = (code: AccountCode) => ACCOUNTS.find((a) => a.code === code)?.label ?? code;

const lineList = (lines: { account: AccountCode; cents: number }[]) =>
  lines.map((l) => `${accountLabel(l.account)} ${signed(l.cents)}`).join(", ");

function Step({ step, entries, seats }: { step: StepView; entries: EntryView[]; seats?: number }) {
  const { after } = step;
  return (
    <li className="border border-ink-line bg-ink-raised p-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h4 className="font-display text-xl font-bold">{step.title}</h4>
        {step.simulated && (
          <span className="border border-acid px-2 py-0.5 font-mono text-xs font-bold text-acid">
            SIMULATED
          </span>
        )}
      </div>
      <p className="mt-1 font-body text-sm text-text-muted">{step.detail}</p>
      <dl className="mt-3 space-y-1 font-body text-sm text-text-muted [&_dt]:inline [&_dt]:font-semibold [&_dt]:text-text [&_dd]:inline">
        <div>
          <dt>Outcome: </dt>
          <dd>{OUTCOME[step.outcome]}</dd>
        </div>
        <div>
          <dt>New entries: </dt>
          <dd>
            {step.newEntryIds.length === 0
              ? "none"
              : step.newEntryIds
                  .map((id) => {
                    const entry = entries.find((e) => e.id === id);
                    return entry ? `${ENTRY_KIND[entry.kind]} #${entry.number} (${lineList(entry.lines)})` : "an entry";
                  })
                  .join("; ")}
          </dd>
        </div>
        <div>
          <dt>Money after it: </dt>
          <dd>{lineList(after.accounts)}</dd>
        </div>
        <div>
          <dt>Order: </dt>
          <dd>{ORDER_STATUS[after.orderStatus]}</dd>
        </div>
        <div>
          <dt>Valid tickets: </dt>
          <dd>{after.validTickets}</dd>
        </div>
        <div>
          <dt>Seats left: </dt>
          <dd>
            {after.seatsLeft}
            {seats !== undefined && ` of ${seats}`}
          </dd>
        </div>
      </dl>
    </li>
  );
}

const CELL = "border-t border-ink-line px-3 py-2 text-right whitespace-nowrap";

function EntryTable({ run }: { run: RunView }) {
  return (
    // Focusable, so the keyboard can scroll it on a narrow screen.
    <div
      role="region"
      aria-label="All entries of this run"
      tabIndex={0}
      className="mt-3 relative overflow-x-auto border border-ink-line"
    >
      <table className="w-full border-collapse font-mono text-sm">
        <caption className="sr-only">
          All entries of this run, one column for each account. The last rows are the totals.
        </caption>
        <thead>
          <tr className="text-xs text-text-muted">
            <th scope="col" className="px-3 py-2 text-left">
              Entry
            </th>
            {ACCOUNTS.map((a) => (
              <th key={a.code} scope="col" className="px-3 py-2 text-right">
                {a.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {run.entries.map((entry) => (
            <tr key={entry.id}>
              <th scope="row" className="border-t border-ink-line px-3 py-2 text-left font-normal">
                <span className="font-bold">
                  {ENTRY_KIND[entry.kind]} #{entry.number}
                </span>
                <span className="block text-xs text-text-muted">{entry.stripeId}</span>
                <time dateTime={entry.stripeTime} className="block text-xs text-text-muted">
                  {utcTime(entry.stripeTime)}
                </time>
              </th>
              {ACCOUNTS.map((a) => (
                <td key={a.code} className={CELL}>
                  {entry.lines
                    .filter((l) => l.account === a.code)
                    .map((l) => signed(l.cents))
                    .join(", ") || <span className="sr-only">nothing</span>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" className="border-t border-ink-line px-3 py-2 text-left">
              Each account
            </th>
            {ACCOUNTS.map((a) => {
              const cents = run.accounts.find((b) => b.account === a.code)?.cents;
              return (
                <td key={a.code} className={CELL}>
                  {cents === undefined ? <span className="sr-only">unknown</span> : signed(cents)}
                </td>
              );
            })}
          </tr>
          <tr className="font-bold">
            <th scope="row" className="border-t border-ink-line px-3 py-2 text-left">
              Total of all lines
            </th>
            <td colSpan={ACCOUNTS.length} className={CELL}>
              {signed(run.totalCents)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function Verdict({ run, other }: { run: RunView; other: string }) {
  if (run.status === "failed") {
    return (
      <p className="mt-2 text-flame">
        This run stopped before the end. It wasn&apos;t compared with {other}, so there is no result.
      </p>
    );
  }
  const { verdict } = run;
  if (!verdict) return <p className="mt-2 text-flame">There is no result for this run.</p>;
  const balanced = verdict.balanced && run.totalCents === 0;
  const movements = plural(verdict.stripeMovements, "movement");
  return (
    <ul className={`mt-2 list-disc space-y-1 pl-5 ${runHolds(run) ? "text-text" : "text-flame"}`}>
      <li>
        {balanced
          ? "The books balance: all lines together are zero."
          : `The books don't balance. All lines together: ${signed(run.totalCents)}.`}
      </li>
      <li>
        {verdict.matchesStripe
          ? `The books match ${other} (${movements} there).`
          : `The books don't match ${other} (${movements} there).`}
      </li>
      {verdict.problems.length === 0 ? (
        <li>No problems found with the order.</li>
      ) : (
        verdict.problems.map((name) => <li key={name}>Problem: {problemText(name)}</li>)
      )}
    </ul>
  );
}

export function RunReport({ run, seats, other }: { run: RunView; seats?: number; other: string }) {
  return (
    <>
      <ol className="mt-4 space-y-3">
        {run.steps.map((step, i) => (
          <Step key={i} step={step} entries={run.entries} seats={seats} />
        ))}
      </ol>

      <h3 className="mt-8 font-display text-2xl font-bold">All entries</h3>
      {run.entries.length > 0 ? (
        <EntryTable run={run} />
      ) : (
        <p className="mt-2 font-body text-sm text-text-muted">No entries were written.</p>
      )}

      {run.status !== "running" && (
        <>
          <h3 className="mt-8 font-display text-2xl font-bold">Result</h3>
          <div className="font-body text-base">
            <Verdict run={run} other={other} />
          </div>
        </>
      )}
    </>
  );
}
