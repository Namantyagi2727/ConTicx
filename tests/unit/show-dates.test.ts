import { afterEach, describe, expect, it, vi } from "vitest";
import { events, getEvent, getEvents } from "@/lib/events";
import { formatDateStamp, formatTime } from "@/lib/format";

// Show dates move with today: always weeks ahead, on the same weekday and at
// the same time on the venue's clock. Pure — no network, no Redis.

const DAY_MS = 24 * 60 * 60 * 1000;
const PATTERN: Record<string, { weekday: string; show: string }> = {
  "neon-nights": { weekday: "SAT", show: "7:00 PM" },
  "indie-echoes": { weekday: "SUN", show: "8:00 PM" },
  "midnight-parade": { weekday: "SAT", show: "7:30 PM" },
};

const dateOn = (id: string, now: string) => getEvent(id, new Date(now))!.date;

const ORIGINAL_TZ = process.env.TZ;
afterEach(() => {
  vi.useRealTimers();
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

describe("show dates", () => {
  it("stay weeks ahead, in order, on their weekday and start time, all year round", () => {
    // Every five hours for two years: all days, all hours, four clock changes.
    const start = Date.parse("2026-12-20T00:00:00Z");
    for (let t = start; t < start + 731 * DAY_MS; t += 5 * 60 * 60 * 1000) {
      const catalog = getEvents(new Date(t));
      expect(catalog.map((e) => e.id)).toEqual(Object.keys(PATTERN));
      let previous = t;
      for (const event of catalog) {
        expect(event.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00[+-]\d{2}:\d{2}$/);
        const instant = Date.parse(event.date);
        const daysAhead = (instant - t) / DAY_MS;
        expect(daysAhead).toBeGreaterThan(19);
        expect(daysAhead).toBeLessThan(49);
        expect(instant).toBeGreaterThan(previous);
        previous = instant;
        // Formatting goes from the instant through the zone's own rules, so
        // it would show a wrong hour if the offset were wrong.
        expect(formatDateStamp(event.date, event.venueTimeZone).weekday).toBe(PATTERN[event.id].weekday);
        expect(formatTime(event.date, event.venueTimeZone)).toBe(PATTERN[event.id].show);
      }
    }
  });

  it("carry the offset of the show's own day, not today's", () => {
    // Booked in summer time for a winter-time show, and the other way round.
    expect(dateOn("neon-nights", "2026-10-15T12:00:00Z")).toBe("2026-11-07T19:00:00-05:00");
    expect(dateOn("neon-nights", "2027-02-24T12:00:00Z")).toBe("2027-03-20T19:00:00-04:00");
    // Shows on the very days the clocks change.
    expect(dateOn("indie-echoes", "2026-09-30T12:00:00Z")).toBe("2026-11-01T20:00:00-05:00");
    expect(dateOn("indie-echoes", "2027-02-10T12:00:00Z")).toBe("2027-03-14T20:00:00-04:00");
  });

  it("change once a week, at midnight on Monday in the venue's zone", () => {
    // Monday 2027-01-04, 00:00 in New York is 05:00 UTC.
    expect(dateOn("neon-nights", "2026-12-28T05:00:00Z")).toBe("2027-01-23T19:00:00-05:00");
    expect(dateOn("neon-nights", "2027-01-04T04:59:59Z")).toBe("2027-01-23T19:00:00-05:00");
    expect(dateOn("neon-nights", "2027-01-04T05:00:00Z")).toBe("2027-01-30T19:00:00-05:00");
  });

  it("don't depend on the time zone of the machine", () => {
    const now = "2027-01-04T04:59:59Z";
    for (const zone of ["UTC", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      process.env.TZ = zone;
      expect(dateOn("neon-nights", now)).toBe("2027-01-23T19:00:00-05:00");
    }
  });

  it("are worked out per read, so a long-running process never keeps an old one", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T12:00:00Z") });
    const listed = events.find((e) => e.id === "neon-nights")!;
    const snapshot = getEvent("neon-nights")!;
    expect(listed.date).toBe(snapshot.date);
    const before = snapshot.date;

    vi.setSystemTime(new Date("2027-03-01T12:00:00Z"));
    expect(listed.date).toBe("2027-03-27T19:00:00-04:00");
    expect(events.map((e) => e.date)).toEqual(getEvents().map((e) => e.date));
    // What a caller already read does not change under it.
    expect(snapshot.date).toBe(before);
  });

  it("are not contradicted by the descriptions", () => {
    for (const event of events) {
      expect(event.description).not.toMatch(
        /\b(january|february|march|april|june|july|august|september|october|november|december|spring|summer|fall|autumn|winter|next year|20\d\d)\b/i
      );
    }
  });
});
