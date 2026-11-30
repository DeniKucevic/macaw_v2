import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createFakeDb } from "./fake-db";

const fake = vi.hoisted(() => ({ db: null as any, userId: "staff1" }));
vi.mock("@/lib/db", () => ({
  get db() {
    return fake.db;
  },
}));
vi.mock("@/lib/session", () => ({
  getSession: async () => ({ user: { id: fake.userId } }),
}));

import { PUT } from "@/app/api/memberships/[id]/route";
import { changedFields } from "@/lib/audit";

function seed() {
  const s = fake.db.store;
  s.user = [
    { id: "staff1", gymId: "g1", role: "STAFF", name: "Marko" },
    { id: "u1", gymId: "g1", role: "MEMBER", name: "Ana", email: null },
  ];
  s.plan = [{ id: "p1", type: "SESSION_BASED", name: "12 treninga" }];
  s.membership = [
    {
      id: "m1", gymId: "g1", userId: "u1", planId: "p1", status: "EXPIRED",
      expiresAt: new Date("2026-12-01T00:00:00Z"), sessionsTotal: 12, sessionsUsed: 12, maxPerDay: null,
    },
  ];
  // The route reads the updated row back with the plan and user included.
  const update = fake.db.membership.update;
  fake.db.membership.update = async (args: any) => {
    const row = await update(args);
    return { ...row, plan: s.plan[0], user: s.user.find((u: any) => u.id === row.userId) };
  };
}

const put = (body: unknown) =>
  PUT(
    new NextRequest("http://localhost/api/memberships/m1", { method: "PUT", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: "m1" }) }
  );
const audit = () => fake.db.store.auditLog ?? [];

beforeEach(() => {
  fake.db = createFakeDb();
  fake.userId = "staff1";
  seed();
});

describe("membership edits are audited", () => {
  it("records who added sessions, to whom, and the before/after values", async () => {
    const res = await put({ addSessions: 5 });
    expect(res.status).toBe(200);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({
      gymId: "g1",
      actorId: "staff1",
      actorName: "Marko",
      action: "MEMBERSHIP_UPDATED",
      targetType: "Membership",
      targetId: "m1",
      targetLabel: "Ana",
      details: {
        plan: "12 treninga",
        addSessions: 5,
        changes: {
          sessionsTotal: { from: 12, to: 17 },
          status: { from: "EXPIRED", to: "ACTIVE" },
        },
      },
    });
  });

  it("records a status change", async () => {
    await put({ status: "SUSPENDED" });
    expect(audit()[0].details.changes).toEqual({ status: { from: "EXPIRED", to: "SUSPENDED" } });
  });

  it("writes nothing when the edit changes nothing", async () => {
    await put({ status: "EXPIRED" });
    expect(audit()).toHaveLength(0);
  });

  it("does not let a member edit, and logs nothing", async () => {
    fake.userId = "u1";
    const res = await put({ addSessions: 5 });
    expect(res.status).toBe(403);
    expect(audit()).toHaveLength(0);
    expect(fake.db.store.membership[0].sessionsTotal).toBe(12);
  });
});

describe("changedFields", () => {
  it("compares dates by instant and stores them as ISO strings", () => {
    const d = "2026-12-01T00:00:00.000Z";
    expect(changedFields({ expiresAt: new Date(d) }, { expiresAt: new Date(d) }, ["expiresAt"])).toEqual({});
    expect(
      changedFields({ expiresAt: new Date(d) }, { expiresAt: new Date("2026-12-31T00:00:00Z") }, ["expiresAt"])
    ).toEqual({ expiresAt: { from: d, to: "2026-12-31T00:00:00.000Z" } });
  });

  it("treats undefined and null as the same 'no value'", () => {
    expect(changedFields({ maxPerDay: undefined }, { maxPerDay: null }, ["maxPerDay"])).toEqual({});
  });
});
