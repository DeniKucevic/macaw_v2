import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createFakeDb } from "./fake-db";

const fake = vi.hoisted(() => ({ db: null as any }));
vi.mock("@/lib/db", () => ({
  get db() {
    return fake.db;
  },
}));

import { POST } from "@/app/api/device/[deviceId]/sync-entries/route";

const DAY_EPOCH = Math.floor(new Date("2026-12-01T09:00:00Z").getTime() / 1000);

function seed() {
  const s = fake.db.store;
  s.device = [{ id: "d1", gymId: "g1", secret: "s3cret" }];
  s.user = [
    { id: "u1", gymId: "g1", role: "MEMBER", name: "Ana" },
    { id: "x1", gymId: "other-gym", role: "MEMBER", name: "Stranac" },
  ];
  s.rfidTag = [
    { id: "t1", tagId: "CARD-ANA", userId: "u1", isActive: true },
    { id: "t2", tagId: "CARD-FOREIGN", userId: "x1", isActive: true },
  ];
  s.plan = [{ id: "p1", type: "SESSION_BASED", name: "12 treninga" }];
  s.membership = [
    { id: "m1", gymId: "g1", userId: "u1", planId: "p1", status: "ACTIVE", sessionsTotal: 12, sessionsUsed: 0 },
  ];
}

const sync = async (entries: { tagId: string; at?: number }[], secret = "s3cret") => {
  const res = await POST(
    new NextRequest("http://localhost/api/device/d1/sync-entries", {
      method: "POST",
      body: JSON.stringify({ secret, entries }),
    }),
    { params: Promise.resolve({ deviceId: "d1" }) }
  );
  return { status: res.status, body: await res.json() };
};
const entries = () => fake.db.store.entry ?? [];
const sessionsUsed = () => fake.db.store.membership[0].sessionsUsed;

beforeEach(() => {
  fake.db = createFakeDb();
  seed();
});

describe("offline entry sync", () => {
  it("keeps the original time, marks the entry as offline and charges the session", async () => {
    await sync([{ tagId: "CARD-ANA", at: DAY_EPOCH }]);
    expect(entries()).toHaveLength(1);
    expect(entries()[0].enteredAt.toISOString()).toBe("2026-12-01T09:00:00.000Z");
    expect(entries()[0].notes).toBe("Ulazak van mreže (sinhronizovano)");
    expect(sessionsUsed()).toBe(1);
  });

  it("is safe to retry: the same upload twice counts the visit once", async () => {
    await sync([{ tagId: "CARD-ANA", at: DAY_EPOCH }]);
    const again = await sync([{ tagId: "CARD-ANA", at: DAY_EPOCH }]);
    expect(again.body).toMatchObject({ synced: 0, duplicates: 1 });
    expect(entries()).toHaveLength(1);
    expect(sessionsUsed()).toBe(1);
  });

  it("unknown time: a device without a set clock gets arrival time, flagged as unknown", async () => {
    const before = Date.now();
    await sync([{ tagId: "CARD-ANA", at: 0 }, { tagId: "CARD-ANA", at: 12345 }]);
    for (const e of entries()) {
      expect(e.notes).toBe("Ulazak van mreže (sinhronizovano) — vreme nepoznato");
      expect(e.enteredAt.getTime()).toBeGreaterThanOrEqual(before);
    }
  });

  it("unknown card: recorded as refused, with no member and no session charged", async () => {
    const r = await sync([{ tagId: "CARD-NOBODY", at: DAY_EPOCH }]);
    expect(r.body).toMatchObject({ unknown: 1, synced: 0 });
    expect(entries()[0]).toMatchObject({ userId: null, membershipId: null });
    expect(entries()[0].notes).toContain("ODBIJEN: Nepoznata kartica van mreže (CARD-NOBODY)");
    expect(sessionsUsed()).toBe(0);
  });

  it("a card from another gym counts as unknown here", async () => {
    const r = await sync([{ tagId: "CARD-FOREIGN", at: DAY_EPOCH }]);
    expect(r.body).toMatchObject({ unknown: 1 });
    expect(entries()[0].userId).toBeNull();
  });

  it("writes a device log line summarising the sync", async () => {
    await sync([
      { tagId: "CARD-ANA", at: DAY_EPOCH },
      { tagId: "CARD-ANA", at: DAY_EPOCH },
      { tagId: "CARD-NOBODY", at: DAY_EPOCH },
    ]);
    expect(fake.db.store.deviceLog[0].message).toBe(
      "Sinhronizovano 1 ulazaka van mreže (1 duplikata, 1 nepoznatih)"
    );
  });

  it("rejects a device with the wrong secret and stores nothing", async () => {
    const r = await sync([{ tagId: "CARD-ANA", at: DAY_EPOCH }], "wrong");
    expect(r.status).toBe(401);
    expect(entries()).toHaveLength(0);
  });
});
