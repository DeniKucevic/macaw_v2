import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb } from "./fake-db";

const fake = vi.hoisted(() => ({ db: null as any }));
vi.mock("@/lib/db", () => ({
  get db() {
    return fake.db;
  },
}));

import { validateAndRecordEntry } from "@/lib/entry-logic";

const GYM = "gym1";
const TZ = "Europe/Belgrade"; // UTC+1 in winter

/** Sets "now". Times in these tests are UTC instants; Belgrade is UTC+1 in December. */
const at = (iso: string) => vi.setSystemTime(new Date(iso));

function seed(opts: {
  plan: "TIME_BASED" | "SESSION_BASED";
  expiresAt?: Date | null;
  sessionsTotal?: number;
  sessionsUsed?: number;
  maxPerDay?: number;
  role?: "OWNER" | "STAFF" | "MEMBER";
  hours?: unknown;
  membership?: boolean;
}) {
  const s = fake.db.store;
  s.gym = [{ id: GYM, timezone: TZ, hours: opts.hours ?? null }];
  s.user = [{ id: "u1", gymId: GYM, role: opts.role ?? "MEMBER", name: "Ana" }];
  s.plan = [{ id: "p1", type: opts.plan, maxPerDay: opts.maxPerDay ?? 1, name: "Plan" }];
  s.membership =
    opts.membership === false
      ? []
      : [
          {
            id: "m1",
            gymId: GYM,
            userId: "u1",
            planId: "p1",
            status: "ACTIVE",
            expiresAt: opts.expiresAt ?? null,
            sessionsTotal: opts.sessionsTotal ?? null,
            sessionsUsed: opts.sessionsUsed ?? 0,
            maxPerDay: null,
            createdAt: new Date("2026-11-01T00:00:00Z"),
          },
        ];
  s.entry = [];
}

const membership = () => fake.db.store.membership[0];
const entries = () => fake.db.store.entry;
const enter = (method: "RFID" | "PHONE" | "MANUAL" | "PIN" = "RFID", commit = true) =>
  validateAndRecordEntry(GYM, "u1", method as any, commit);

beforeEach(() => {
  fake.db = createFakeDb();
  vi.useFakeTimers({ toFake: ["Date"] });
  at("2026-12-01T10:00:00Z");
});
afterEach(() => vi.useRealTimers());

describe("membership checks", () => {
  it("refuses a member with no active membership and records nothing", async () => {
    seed({ plan: "TIME_BASED", membership: false });
    expect(await enter()).toEqual({ allowed: false, reason: "Nema aktivne članarine" });
    expect(entries()).toHaveLength(0);
  });

  it("refuses an expired time-based membership and marks it EXPIRED", async () => {
    seed({ plan: "TIME_BASED", expiresAt: new Date("2026-11-30T23:00:00Z") });
    expect(await enter()).toEqual({ allowed: false, reason: "Članarina je istekla" });
    expect(membership().status).toBe("EXPIRED");
  });

  it("lets a valid time-based membership in without touching sessions", async () => {
    seed({ plan: "TIME_BASED", expiresAt: new Date("2026-12-31T00:00:00Z") });
    const r = await enter();
    expect(r.allowed).toBe(true);
    expect(entries()).toHaveLength(1);
    expect(entries()[0]).toMatchObject({ membershipId: "m1", method: "RFID" });
  });

  it("consumes one session per visit and reports what is left", async () => {
    seed({ plan: "SESSION_BASED", sessionsTotal: 10, sessionsUsed: 3 });
    const r = await enter();
    expect(r).toMatchObject({ allowed: true, membership: { sessionsLeft: 6 } });
    expect(membership().sessionsUsed).toBe(4);
  });

  it("refuses when all sessions are used and marks the membership EXPIRED", async () => {
    seed({ plan: "SESSION_BASED", sessionsTotal: 10, sessionsUsed: 10 });
    expect(await enter()).toEqual({ allowed: false, reason: "Nema preostalih treninga" });
    expect(membership().status).toBe("EXPIRED");
    expect(entries()).toHaveLength(0);
  });
});

describe("grace re-entry and daily limit", () => {
  it("allows re-entry within 1 hour for free: logged, marked, no session used", async () => {
    seed({ plan: "SESSION_BASED", sessionsTotal: 10 });
    await enter();
    at("2026-12-01T10:45:00Z");
    const r = await enter();
    expect(r.allowed).toBe(true);
    expect(membership().sessionsUsed).toBe(1);
    expect(entries()).toHaveLength(2);
    expect(entries()[1].notes).toBe("Ponovni ulazak (u roku)");
  });

  it("allows re-entry exactly at the 1-hour boundary", async () => {
    seed({ plan: "TIME_BASED" });
    await enter();
    at("2026-12-01T11:00:00Z");
    expect((await enter()).allowed).toBe(true);
  });

  it("refuses a second visit after the grace window when the limit is 1 per day", async () => {
    seed({ plan: "SESSION_BASED", sessionsTotal: 10 });
    await enter();
    at("2026-12-01T11:00:01Z");
    expect(await enter()).toEqual({ allowed: false, reason: "Već ste ušli danas" });
    expect(membership().sessionsUsed).toBe(1);
  });

  it("allows a second billable visit when the plan allows 2 per day", async () => {
    seed({ plan: "SESSION_BASED", sessionsTotal: 10, maxPerDay: 2 });
    await enter();
    at("2026-12-01T15:00:00Z");
    expect((await enter()).allowed).toBe(true);
    at("2026-12-01T17:00:00Z");
    expect(await enter()).toEqual({ allowed: false, reason: "Već ste ušli danas" });
    expect(membership().sessionsUsed).toBe(2);
  });

  it("resets the daily limit at the gym's local midnight, not UTC midnight", async () => {
    seed({ plan: "TIME_BASED" });
    at("2026-12-01T21:30:00Z"); // 22:30 in Belgrade, 1 Dec
    await enter();
    at("2026-12-01T23:30:00Z"); // 00:30 in Belgrade, 2 Dec — still 1 Dec in UTC
    expect((await enter()).allowed).toBe(true);
  });
});

describe("working hours and roles", () => {
  const closedOnTuesday = {
    tue: { isOpen: false, open: "08:00", close: "22:00" },
    wed: { isOpen: true, open: "08:00", close: "22:00" },
  };

  it("refuses card entry when the gym is closed that day", async () => {
    seed({ plan: "TIME_BASED", hours: closedOnTuesday }); // 1 Dec 2026 is a Tuesday
    expect(await enter("RFID")).toEqual({ allowed: false, reason: "Van radnog vremena" });
  });

  it("refuses card entry before opening time in the gym's timezone", async () => {
    seed({ plan: "TIME_BASED", hours: closedOnTuesday });
    at("2026-12-02T06:30:00Z"); // 07:30 in Belgrade, Wednesday, opens at 08:00
    expect(await enter("RFID")).toEqual({ allowed: false, reason: "Van radnog vremena" });
    at("2026-12-02T07:00:00Z"); // 08:00 in Belgrade
    expect((await enter("RFID")).allowed).toBe(true);
  });

  it("lets a manual staff entry through outside working hours", async () => {
    seed({ plan: "TIME_BASED", hours: closedOnTuesday });
    expect((await enter("MANUAL")).allowed).toBe(true);
  });

  it("lets staff in without a membership and without using one", async () => {
    seed({ plan: "TIME_BASED", role: "STAFF", membership: false, hours: closedOnTuesday });
    expect((await enter()).allowed).toBe(true);
    expect(entries()[0].membershipId).toBeNull();
  });

  it("with commit=false only answers: no entry written, no session used", async () => {
    seed({ plan: "SESSION_BASED", sessionsTotal: 10 });
    const r = await enter("RFID", false);
    expect(r).toMatchObject({ allowed: true, membership: { sessionsLeft: 10 } });
    expect(entries()).toHaveLength(0);
    expect(membership().sessionsUsed).toBe(0);
  });
});
