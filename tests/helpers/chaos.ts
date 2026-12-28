// Tools for tests/integration/random-crashes.test.ts: a seeded random
// generator, and servers that can break at any single step.
//
// Each Server is a fresh copy of the app's own modules with its own database
// connections, like one server process. A step is one Redis request, one
// Stripe request or one Postgres statement. Two things can go wrong at a step:
//
//   error   the caller gets an error and the server carries on.
//   death   the server stops there: no line of its code runs any more, nothing
//           else leaves it, and everybody waiting for it gets no answer.
//
// and it goes wrong at one of these moments:
//
//   before  the call never reaches the far side.
//   after   the far side has done it, the answer is lost.
//   late    the caller gives up, the call arrives some steps later (fetch only).
//   again   the answer is lost and the Redis client itself sends the request a
//           second time (Redis only).
//
// Redis and Stripe calls go through fetch, which is wrapped here. The wrapper
// knows the server from the async context the request was started in.
//
// Postgres is a socket, so every server gets its own small TCP proxy in front
// of the test database (its DATABASE_URL points there). The proxy reads the
// message frames of the Postgres protocol. "before": the frame that starts a
// statement is not passed on. "after": the statement runs, the proxy waits for
// ReadyForQuery, which Postgres sends once the statement is committed, and
// throws the answer away. Then it cuts the connection (error) or goes silent
// (death).

import { AsyncLocalStorage } from "node:async_hooks";
import { connect, createServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { vi } from "vitest";
import { TEST_DATABASE_URL, TEST_REDIS_URL } from "../setup/constants";

export class Random {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  // mulberry32
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  int(from: number, to: number): number {
    return from + Math.floor(this.next() * (to - from + 1));
  }
  pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.next() * from.length)];
  }
  shuffle<T>(from: readonly T[]): T[] {
    return from
      .map((value) => ({ value, at: this.next() }))
      .sort((a, b) => a.at - b.at)
      .map((x) => x.value);
  }
}

export type Service = "redis" | "stripe" | "postgres";
export interface Crash {
  service: Service;
  step: number; // the n-th call to that service, from 1
  when: "before" | "after" | "late" | "again";
  effect: "error" | "death";
}

export const DEAD = Symbol("the server died");
const never = () => new Promise<never>(() => {});
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Runs something of the test's own from inside a server's request, without it
// counting as one of the server's calls.
export function outside<T>(act: () => Promise<T>): Promise<T> {
  return context.exit(act);
}

const [host, port] = [new URL(TEST_DATABASE_URL).hostname, Number(new URL(TEST_DATABASE_URL).port)];
const context = new AsyncLocalStorage<Server>();

async function loadApp() {
  vi.resetModules();
  const [orders, refund, status, webhook, breakIt, store, refunds, installation, db] = await Promise.all([
    import("@/app/api/orders/route"),
    import("@/app/api/orders/[id]/refund/route"),
    import("@/app/api/orders/[id]/status/route"),
    import("@/app/api/webhooks/stripe/route"),
    import("@/app/api/break-it/route"),
    import("@/lib/store"),
    import("@/lib/refunds"),
    import("@/lib/installation"),
    import("@/lib/db"),
  ]);
  return { orders, refund, status, webhook, breakIt, store, refunds, installation, db };
}

interface Connection {
  client: Socket;
  upstream: Socket;
  running: number; // statements Postgres still works on
  cut: boolean;
}

export class Server {
  app!: Awaited<ReturnType<typeof loadApp>>;
  dead = false;
  private crash: Crash | null = null;
  private seen: Record<Service, number> = { redis: 0, stripe: 0, postgres: 0 };
  private readonly connections = new Set<Connection>();
  private proxy!: NetServer;
  private died!: (value: typeof DEAD) => void;
  private readonly death = new Promise<typeof DEAD>((resolve) => (this.died = resolve));

  constructor(private readonly chaos: Chaos) {}

  async start(): Promise<this> {
    this.proxy = createServer((client) => this.accept(client));
    await new Promise<void>((resolve) => this.proxy.listen(0, "127.0.0.1", resolve));
    this.app = await loadApp();
    // The client reads its address once, when it is made.
    const url = new URL(TEST_DATABASE_URL);
    url.port = String((this.proxy.address() as AddressInfo).port);
    const usual = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url.toString();
    try {
      this.app.db.db();
    } finally {
      process.env.DATABASE_URL = usual;
    }
    return this;
  }

  // Runs one request on this server, or stops waiting when the server dies.
  run<T>(request: () => Promise<T>): Promise<T | typeof DEAD> {
    if (this.dead) return Promise.resolve(DEAD);
    const running = context.run(this, request);
    running.catch(() => {});
    return Promise.race([running, this.death]);
  }

  arm(crash: Crash | null): void {
    this.crash = crash;
    this.seen = { redis: 0, stripe: 0, postgres: 0 };
  }

  // Calls since the server was last armed.
  get calls(): Record<Service, number> {
    return { ...this.seen };
  }

  // Counts a call and says whether this is the one that goes wrong.
  hit(service: Service): Crash | null {
    this.seen[service]++;
    const crash = this.crash;
    if (!crash || crash.service !== service || crash.step !== this.seen[service]) return null;
    this.crash = null;
    return crash;
  }

  die(): void {
    this.dead = true;
    for (const c of this.connections) this.cut(c, "death");
    this.died(DEAD);
  }

  get busy(): boolean {
    return [...this.connections].some((c) => c.cut || c.running > 0);
  }

  async stop(): Promise<void> {
    if (!this.dead) await this.app.db.closeDb();
    this.dead = true;
    for (const c of this.connections) c.upstream.destroy();
    for (const client of this.clients) client.destroy();
    await new Promise<void>((resolve) => this.proxy.close(() => resolve()));
  }
  private readonly clients = new Set<Socket>();

  // Postgres finishes what it already has, then sees the end of the connection.
  private cut(c: Connection, effect: Crash["effect"]): void {
    if (c.cut) return;
    c.cut = true;
    if (effect === "error") c.client.destroy();
    c.upstream.end();
  }

  private accept(client: Socket): void {
    this.clients.add(client);
    client.on("error", () => {});
    client.on("close", () => this.clients.delete(client));
    if (this.dead) return; // silent
    const upstream = connect(port, host);
    const c: Connection = { client, upstream, running: 0, cut: false };
    this.connections.add(c);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    upstream.on("error", () => {});
    upstream.on("close", () => {
      this.connections.delete(c);
      if (!this.dead) client.destroy();
    });
    client.on("close", () => upstream.end());

    // One entry per statement, in the order they were sent.
    const statements: { crash: Crash | null; executed: boolean }[] = [];
    let greeted = false;
    let loggedIn = false;
    let muted = false;
    const statementCrash = (sql: string) => (sql.includes("conticx.") ? this.hit("postgres") : null);

    const fromClient = frames((frame, type) => {
      if (c.cut) return;
      if (type === "P" || type === "Q") {
        const start = type === "Q" ? 5 : frame.indexOf(0, 5) + 1;
        const crash = statementCrash(frame.toString("utf8", start, frame.indexOf(0, start)));
        if (crash?.when === "before") {
          this.chaos.crashed(crash, "statement");
          return crash.effect === "death" ? this.die() : this.cut(c, "error");
        }
        statements.push({ crash, executed: type === "Q" });
        c.running++;
      }
      if (type === "E") {
        const current = statements.find((s) => !s.executed);
        if (current) {
          current.executed = true;
          if (current.crash) muted = true;
        }
      }
      upstream.write(frame);
    }, () => {
      const first = !greeted;
      greeted = true;
      return first; // the first message has no type byte
    });
    client.on("data", fromClient);

    const fromPostgres = frames((frame, type) => {
      if (type === "Z") {
        if (!loggedIn) loggedIn = true;
        else {
          c.running--;
          const done = statements.shift();
          if (done?.crash && !c.cut) {
            this.chaos.crashed(done.crash, "statement");
            return done.crash.effect === "death" ? this.die() : this.cut(c, "error");
          }
        }
      }
      if (!c.cut && !muted) client.write(frame);
    }, () => false);
    upstream.on("data", fromPostgres);
  }
}

// Splits a byte stream into Postgres messages: a type byte, a length that
// counts itself, and the content.
function frames(onFrame: (frame: Buffer, type: string) => void, untyped: () => boolean) {
  let rest: Buffer = Buffer.alloc(0);
  let noType: boolean | null = null;
  return (chunk: Buffer) => {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    for (;;) {
      noType ??= untyped();
      const head = noType ? 0 : 1;
      if (rest.length < head + 4) return;
      const size = head + rest.readUInt32BE(head);
      if (rest.length < size) return;
      const frame = rest.subarray(0, size);
      rest = rest.subarray(size);
      const type = noType ? "" : String.fromCharCode(frame[0]);
      noType = null;
      onFrame(frame, type);
    }
  };
}

export class Chaos {
  readonly crashes: Record<Service, number> = { redis: 0, stripe: 0, postgres: 0 };
  readonly moments: Record<string, number> = {}; // "redis before", "stripe late", "death", ...
  readonly stripeErrors: Record<string, number> = {}; // 500s the stand-in answered, by request
  // Refund requests whose repeat key holds a saved 500.
  readonly saved500 = new Set<string>();
  log: (line: string) => void = () => {};
  private readonly servers: Server[] = [];
  private inFlight = 0;
  private late: { due: number; send: () => Promise<unknown> }[] = [];
  private uninstall: (() => void) | null = null;

  // Returns what undoes it.
  install(): () => void {
    const real = globalThis.fetch;
    globalThis.fetch = (input, init) => this.fetch(real, input, init);
    const undo = () => {
      globalThis.fetch = real;
      this.uninstall = null;
    };
    this.uninstall = undo;
    return undo;
  }

  async server(): Promise<Server> {
    const server = await new Server(this).start();
    this.servers.push(server);
    return server;
  }

  async stop(): Promise<void> {
    await Promise.all(this.servers.map((s) => s.stop()));
    this.uninstall?.();
  }

  crashed(crash: Crash, what: string): void {
    this.crashes[crash.service]++;
    for (const key of [`${crash.service} ${crash.when}`, crash.effect]) this.moments[key] = (this.moments[key] ?? 0) + 1;
    this.log(`   ${crash.effect} ${crash.when} ${crash.service} call ${crash.step}: ${what}`);
  }

  // Nothing is on its way any more, except what arrives late on purpose.
  async quiet(): Promise<void> {
    while (this.inFlight > 0 || this.servers.some((s) => s.busy)) await sleep(1);
  }

  // Lets the calls that are due arrive. Without a step number: all of them.
  async deliverLate(step = Infinity): Promise<void> {
    const due = this.late.filter((l) => l.due <= step);
    this.late = this.late.filter((l) => l.due > step);
    for (const l of due) {
      this.log("   a late call arrives");
      await l.send().catch(() => {});
    }
  }
  now = 0; // the current step, for calls that arrive late

  private async send(real: typeof fetch, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    this.inFlight++;
    try {
      const res = await real(input, init);
      // Read it here, so that "the answer arrived" is one moment.
      return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
    } finally {
      this.inFlight--;
    }
  }

  private async fetch(real: typeof fetch, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const server = context.getStore();
    if (!server) return real(input, init);
    if (server.dead) return never();
    const url = new URL(input instanceof Request ? input.url : input);
    const service: Service = url.origin === TEST_REDIS_URL ? "redis" : "stripe";
    const body = typeof init?.body === "string" ? init.body : "";
    const what = service === "redis" ? redisCommand(body) : `${init?.method ?? "GET"} ${url.pathname}`;

    const crash = server.hit(service);
    if (!crash) {
      const answer = await this.send(real, input, init);
      if (server.dead) return never();
      if (service === "stripe" && answer.status >= 500) this.noteStripeError(what, body);
      return answer;
    }
    if (crash.when === "late") {
      this.late.push({ due: this.now + 1 + (crash.step % 4), send: () => this.send(real, input, { ...init, signal: null }) });
    } else if (crash.when !== "before") {
      const answer = await this.send(real, input, init);
      if (server.dead) return never();
      if (service === "stripe" && answer.status >= 500) this.noteStripeError(what, body);
    }
    this.crashed(crash, what);
    if (crash.effect === "death") {
      server.die();
      return never();
    }
    if (service === "stripe" || crash.when === "again") throw new TypeError("fetch failed (test)");
    // The Upstash client repeats a broken request, but not an error answer.
    return Response.json({ error: "test: redis failed" }, { status: 500 });
  }

  private noteStripeError(what: string, body: string): void {
    this.stripeErrors[what.replace(/pi_\w+/, "id")] = (this.stripeErrors[what.replace(/pi_\w+/, "id")] ?? 0) + 1;
    const request = new URLSearchParams(body).get("metadata[refund_request_id]");
    if (request) this.saved500.add(request);
  }
}

// The commands of a request, for the trace.
function redisCommand(body: string): string {
  try {
    const parsed = JSON.parse(body) as unknown[];
    const commands = (Array.isArray(parsed[0]) ? parsed : [parsed]) as unknown[][];
    return commands
      .map((c) => {
        const verb = String(c[0]).toLowerCase();
        if (verb !== "eval") return `${verb} ${String(c[1]).slice(0, 24)}`;
        const script = String(c[1]);
        const name = [
          ["ownerIndexKey", "reserve"],
          ["ticketsReturned", "apply paid"],
          ["requireNoPaymentId = ARGV[6]", "transition"],
          ["bad_payment_id", "attach payment"],
          ["bad_flag", "flag"],
          ["UNSEEDED", "read seats"],
        ].find(([mark]) => script.includes(mark));
        return `script ${name?.[1] ?? "?"}`;
      })
      .join(" + ");
  } catch {
    return "redis";
  }
}
