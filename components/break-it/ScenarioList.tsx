import type { Scenario, ScenarioId } from "@/lib/break-it-scenarios";

// What each scenario tries, what is real in it and what we act out. Start
// buttons only when a run can really be started.
export function ScenarioList({
  scenarios,
  onStart,
  busy = false,
  standIn = false,
}: {
  scenarios: Scenario[];
  onStart?: (id: ScenarioId) => void;
  busy?: boolean;
  standIn?: boolean;
}) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2">
      {scenarios.map((s) => (
        <li key={s.id} className="flex flex-col border border-ink-line bg-ink-raised p-5">
          <h3 className="font-display text-2xl font-extrabold tracking-tight">{s.title}</h3>
          <p className="mt-2 font-body text-base text-text">{s.question}</p>
          <dl className="mt-3 space-y-2 font-body text-sm text-text-muted">
            <div>
              <dt className="font-semibold text-text">
                {standIn ? "Real only when it runs against Stripe" : "Real"}
              </dt>
              <dd>{s.real}</dd>
            </div>
            <div>
              <dt className="font-semibold text-text">Simulated</dt>
              <dd>{s.simulated ?? "Nothing is simulated."}</dd>
            </div>
          </dl>
          {onStart && (
            <div className="mt-auto pt-4">
              <button
                type="button"
                disabled={busy}
                onClick={() => onStart(s.id)}
                className="inline-flex min-h-11 items-center bg-flame px-4 font-display text-sm font-bold tracking-wide text-ink transition-[filter] hover:brightness-110 disabled:opacity-60"
              >
                RUN IT<span className="sr-only">: {s.title}</span>
              </button>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
