import type { EventRecord } from "./types";

// Hardcoded event catalog for the prototype — no CMS or database.
//
// Show dates are not stored here. Each show has a schedule, and its date is
// worked out from the current day whenever it is read, so every show stays
// weeks ahead. This moving date is for selling only: a booked order keeps its
// own eventDate, and tickets must use that. Browser code must not show a
// catalog date either; pages get it from the server that rendered them.

// The show is on this weekday, this many weeks after the current
// Monday-to-Sunday week in the venue's time zone. All dates move together,
// once a week, at midnight on Monday at the venue.
interface Schedule {
  weeksAhead: number;
  weekday: "Sat" | "Sun";
  startTime: string; // HH:MM on the venue's clock
}

type CatalogShow = Omit<EventRecord, "date"> & { schedule: Schedule };

const SHOWS: CatalogShow[] = [
  {
    id: "neon-nights",
    name: "Neon Nights Festival",
    artist: "The Voltage Collective",
    schedule: { weeksAhead: 3, weekday: "Sat", startTime: "19:00" },
    doorsMinutesBeforeShow: 60,
    venue: "Brooklyn Steel",
    venueAddress: "319 Frost St, Brooklyn, NY 11222",
    venueTimeZone: "America/New_York",
    ageRestriction: "18+",
    genres: ["synth-pop", "indie electronic"],
    supportActs: ["Cassette Youth", "Nightbloom"],
    description:
      "The Voltage Collective bring their arena-built synth rig into a room a tenth the size — full LED wall, no seats, bass you feel in the floor. Second stop of a three-city warm-up before the new record drops.",
    posterColor: "flame",
    tiers: [
      {
        name: "GA",
        priceCents: 4500,
        totalInventory: 50,
        perk: "General floor, standing room",
      },
      {
        name: "VIP",
        priceCents: 12000,
        totalInventory: 10,
        perk: "Early entry, side platform, merch item included",
      },
    ],
  },
  {
    id: "indie-echoes",
    name: "Indie Echoes",
    artist: "Maple & Static",
    schedule: { weeksAhead: 4, weekday: "Sun", startTime: "20:00" },
    doorsMinutesBeforeShow: 45,
    venue: "Warsaw",
    venueAddress: "261 Driggs Ave, Brooklyn, NY 11222",
    venueTimeZone: "America/New_York",
    ageRestriction: "All ages",
    genres: ["dream pop", "shoegaze"],
    supportActs: ["Low Tide Radio"],
    description:
      "Maple & Static's reverb-heavy live show barely resembles the studio records — longer, louder, more pedal changes than a band twice their size. One night only before they leave for a European support tour.",
    posterColor: "violet",
    tiers: [
      {
        name: "GA",
        priceCents: 3500,
        totalInventory: 50,
        perk: "General floor, standing room",
      },
      {
        name: "VIP",
        priceCents: 9000,
        totalInventory: 10,
        perk: "Early entry, reserved balcony seat",
      },
    ],
  },
  {
    id: "midnight-parade",
    name: "Midnight Parade",
    artist: "Coral Ruins",
    schedule: { weeksAhead: 6, weekday: "Sat", startTime: "19:30" },
    doorsMinutesBeforeShow: 60,
    venue: "Elsewhere",
    venueAddress: "599 Johnson Ave, Brooklyn, NY 11237",
    venueTimeZone: "America/New_York",
    ageRestriction: "21+",
    genres: ["post-punk", "art rock"],
    supportActs: ["Vantablack", "The Municipal"],
    description:
      "Coral Ruins close out the tour where they opened it eight months ago — full band, no truncated setlist, a surprise opener nobody's naming yet. The last Brooklyn date of the run.",
    posterColor: "acid",
    tiers: [
      {
        name: "GA",
        priceCents: 4000,
        totalInventory: 50,
        perk: "General floor, standing room",
      },
      {
        name: "VIP",
        priceCents: 10000,
        totalInventory: 10,
        perk: "Early entry, upstairs bar access, merch item included",
      },
    ],
  },
];

const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_AFTER_MONDAY = { Sat: 5, Sun: 6 } as const;

// The zone's UTC offset at one instant, e.g. "-04:00".
function utcOffset(instantMs: number, timeZone: string): string {
  const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(instantMs)
    .find((part) => part.type === "timeZoneName")!.value; // "GMT-04:00", or "GMT" for UTC
  return name.slice(3) || "+00:00";
}

// The venue's calendar day at one instant, as midnight UTC of that day, so
// that adding days is plain arithmetic.
function venueDay(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(instantMs);
  const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"));
}

function showDate({ weeksAhead, weekday, startTime }: Schedule, timeZone: string, now: Date): string {
  const today = venueDay(now.getTime(), timeZone);
  const daysSinceMonday = (new Date(today).getUTCDay() + 6) % 7;
  const showDay = today + (weeksAhead * 7 - daysSinceMonday + DAYS_AFTER_MONDAY[weekday]) * DAY_MS;
  const local = `${new Date(showDay).toISOString().slice(0, 10)}T${startTime}:00`;

  // The offset depends on the instant and the instant on the offset. The
  // first guess is a few hours off, so it is checked once more: that matters
  // only on the day the clocks change.
  const guess = utcOffset(Date.parse(`${local}Z`), timeZone);
  return local + utcOffset(Date.parse(local + guess), timeZone);
}

// The whole catalog with every date worked out from the same moment.
export function getEvents(now: Date = new Date()): EventRecord[] {
  return SHOWS.map(({ schedule, ...show }) => ({
    ...show,
    date: showDate(schedule, show.venueTimeZone, now),
  }));
}

export function getEvent(id: string, now: Date = new Date()): EventRecord | undefined {
  return getEvents(now).find((event) => event.id === id);
}

// The catalog as a plain list. Each date is a getter, so a long-running
// process never keeps an old one.
export const events: EventRecord[] = SHOWS.map(({ schedule, ...show }) => ({
  ...show,
  get date() {
    return showDate(schedule, show.venueTimeZone, new Date());
  },
}));
