import type { Metadata } from "next";
import { Suspense } from "react";
import { BreakIt, Intro, Section } from "@/components/break-it/BreakIt";
import { ScenarioList } from "@/components/break-it/ScenarioList";
import { SCENARIOS } from "@/lib/break-it-scenarios";

export const metadata: Metadata = {
  title: "Break a payment | ConTicx",
  description: "Five ways a payment can go wrong, run with test payments, with every dollar accounted for.",
};

export default function BreakItPage() {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-12 sm:px-10 sm:py-16">
      <h1 className="font-display text-5xl leading-[0.95] font-black tracking-tight sm:text-6xl">
        Break a payment, and every dollar still adds up
      </h1>
      {/* The scenarios are readable before any script has loaded. */}
      <Suspense
        fallback={
          <>
            <Intro />
            <Section title="Pick a problem">
              <ScenarioList scenarios={SCENARIOS} />
            </Section>
          </>
        }
      >
        <BreakIt />
      </Suspense>
    </main>
  );
}
