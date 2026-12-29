// Runs the tests. Integration test files share one Redis, one Postgres and one
// port, so they can't run at the same time against the same containers. This
// starts several sets of containers with ports of their own, spreads the files
// over them, and runs the sets side by side.
//
//   npm test                          unit and integration tests
//   npm run test:integration          integration tests only
//   npm test -- refunds               one or more files, against set 0, which
//                                     you start by hand (docs/testing.md)
//
// CONTICX_TEST_SETS sets the number of sets (default 4). At the end it checks
// that every test file on disk really ran. Needs Docker.

import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { testPorts } from "../tests/setup/constants";

const ROOT = join(__dirname, "..");
const DIR = "tests/integration";
const COMPOSE = ["compose", "-f", "docker-compose.test.yml"];

// Seconds, roughly, of the slow files. Only used to spread the work.
const SLOW: Record<string, number> = {
  "expiry-reconciliation": 21,
  "random-crashes": 21,
  "break-it": 13,
  "daily-check": 11,
  "daily-check-command": 9,
  refunds: 9,
  "order-statement": 4,
  "ledger-database": 4,
};
const seconds = (file: string) => SLOW[file.split(".")[0]] ?? 0.7;

interface Result {
  code: number;
  output: string;
}

// Test runs on this machine share ports, whichever folder they start from. A
// run holds this port as long as it lives, so nothing is left behind if it dies.
function onlyRun(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const lock = createServer();
    lock.once("error", () => resolve(false));
    lock.listen(port, "127.0.0.1", () => {
      lock.unref();
      resolve(true);
    });
  });
}

const LOCK_ALL_SETS = 38070;
const LOCK_SET_0 = 38069;

const children = new Set<ReturnType<typeof spawn>>();

function run(command: string, args: string[], env: Record<string, string> = {}): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT, env: { ...process.env, ...env } });
    children.add(child);
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", (err) => (output += `${err.message}\n`));
    child.on("close", (code) => {
      children.delete(child);
      resolve({ code: code ?? 1, output });
    });
  });
}

function spread(files: string[], sets: number): string[][] {
  const groups = Array.from({ length: Math.min(sets, files.length) }, () => ({ files: [] as string[], load: 0 }));
  for (const file of [...files].sort((a, b) => seconds(b) - seconds(a))) {
    const lightest = groups.reduce((a, b) => (b.load < a.load ? b : a));
    lightest.files.push(file);
    lightest.load += seconds(file);
  }
  return groups.map((g) => g.files);
}

// Sets 1 and up belong to this script. Set 0 is left alone.
function containers(set: number) {
  const ports = testPorts(set);
  const env = {
    CONTICX_TEST_POSTGRES_PORT: String(ports.postgres),
    CONTICX_TEST_REDIS_PORT: String(ports.redis),
    CONTICX_TEST_REDIS_REST_PORT: String(ports.redisRest),
    CONTICX_TEST_SUBNET: `10.213.77.${set * 16}/28`,
  };
  const compose = (...args: string[]) => run("docker", [...COMPOSE, "-p", `conticx-test-${set}`, ...args], env);
  return { start: () => compose("up", "-d", "--wait"), stop: () => compose("down", "--volumes") };
}

interface Report {
  numTotalTests: number;
  numPassedTests: number;
  numPendingTests: number;
  testResults: { name: string }[];
}

async function vitest(name: string, project: string, files: string[], out: string, env: Record<string, string>) {
  const json = join(out, `${name.replace(/\W/g, "-")}.json`);
  const started = Date.now();
  const result = await run(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs", "run", "--project", project,
      "--reporter=default", "--reporter=json", `--outputFile.json=${json}`,
      ...files.map((f) => `${DIR}/${f}`),
    ],
    env
  );
  const report = await readFile(json, "utf8").then((t) => JSON.parse(t) as Report, () => null);
  const took = ((Date.now() - started) / 1000).toFixed(1);
  const ok = result.code === 0 && report !== null;
  console.log(
    `${ok ? "passed" : "FAILED"}  ${name}: ${report?.numPassedTests ?? 0} of ${report?.numTotalTests ?? "?"} tests, ` +
      `${report?.testResults.length ?? 0} files, ${took} s`
  );
  // The random tests print their seeds, so any run can be repeated.
  for (const [seed] of result.output.matchAll(/^.*\bseed \d+.*$/gm)) if (ok) console.log(`        ${seed.trim()}`);
  if (!ok) console.log(result.output);
  return { ok, report };
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const integrationOnly = args[0] === "--integration";
  const filters = integrationOnly ? args.slice(1) : args;
  if (!(await onlyRun(filters.length > 0 ? LOCK_SET_0 : LOCK_ALL_SETS))) {
    console.error("Another test run is already going on this machine; start again when it has finished.");
    return 3;
  }
  if (filters.length > 0) {
    const scope = integrationOnly ? ["--project", "integration"] : [];
    const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", ...scope, ...filters], {
      cwd: ROOT,
      stdio: "inherit",
    });
    return new Promise((resolve) => child.on("close", (code) => resolve(code ?? 1)));
  }

  const wanted = Number(process.env.CONTICX_TEST_SETS ?? 4);
  if (!Number.isInteger(wanted) || wanted < 1 || wanted > 8) {
    console.error("CONTICX_TEST_SETS must be 1 to 8.");
    return 2;
  }
  const files = (await readdir(join(ROOT, DIR))).filter((f) => /\.test\.tsx?$/.test(f));
  const groups = spread(files, wanted);
  const sets = groups.map((_, i) => containers(i + 1));
  const out = await mkdtemp(join(tmpdir(), "conticx-tests-"));
  // Once, whoever asks first: the normal end or Ctrl+C. Both wait for it.
  let stopped: Promise<unknown> | null = null;
  const stopAll = () => (stopped ??= Promise.all(sets.map((s) => s.stop())));
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      children.forEach((c) => c.kill());
      void stopAll().then(() => process.exit(130));
    });
  }

  try {
    const unit = integrationOnly ? null : vitest("unit", "unit", [], out, {});
    const parts = await Promise.all(
      groups.map(async (group, i) => {
        const started = await sets[i].start();
        if (started.code !== 0) {
          console.log(`FAILED  set ${i + 1}: its containers did not start\n${started.output}`);
          return { ok: false, report: null };
        }
        return vitest(`integration set ${i + 1}`, "integration", group, out, { CONTICX_TEST_SET: String(i + 1) });
      })
    );
    const all = unit ? [await unit, ...parts] : parts;

    const ran = new Set(parts.flatMap((p) => p.report?.testResults.map((r) => basename(r.name)) ?? []));
    const missing = files.filter((f) => !ran.has(f));
    if (missing.length > 0) console.log(`FAILED  these files did not run: ${missing.join(", ")}`);
    const sum = (key: "numTotalTests" | "numPassedTests" | "numPendingTests") =>
      all.reduce((n, p) => n + (p.report?.[key] ?? 0), 0);
    const ok = all.every((p) => p.ok) && missing.length === 0;
    console.log(
      `${ok ? "All" : "NOT ALL"} passed: ${sum("numPassedTests")} of ${sum("numTotalTests")} tests` +
        `${sum("numPendingTests") > 0 ? `, ${sum("numPendingTests")} skipped` : ""}, ` +
        `${all.reduce((n, p) => n + (p.report?.testResults.length ?? 0), 0)} files, ${groups.length} sets.`
    );
    return ok ? 0 : 1;
  } finally {
    await stopAll();
    await rm(out, { recursive: true, force: true });
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : "test run failed");
    process.exit(1);
  }
);
