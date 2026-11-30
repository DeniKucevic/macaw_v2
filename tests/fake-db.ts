/**
 * In-memory stand-in for the Prisma client, covering only the queries the code
 * under test makes. Tests mock "@/lib/db" with this, so business rules run
 * without a database and every row they write can be inspected.
 */
type Row = Record<string, any>;

let seq = 0;
const id = () => `id_${++seq}`;

type Where = Record<string, any>;

function matches(row: Row, where: Where = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    const v = row[k];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("gte" in cond && !(v >= cond.gte)) return false;
      if ("lte" in cond && !(v <= cond.lte)) return false;
      return true;
    }
    if (cond instanceof Date) return v instanceof Date && v.getTime() === cond.getTime();
    return v === cond;
  });
}

function table(name: string, store: Record<string, Row[]>) {
  const rows = () => (store[name] ??= []);
  return {
    async findUnique({ where }: { where: Where }) {
      return rows().find((r) => matches(r, where)) ?? null;
    },
    async findFirst({ where, orderBy }: { where?: Where; orderBy?: Record<string, "asc" | "desc"> }) {
      return sortRows(rows().filter((r) => matches(r, where)), orderBy)[0] ?? null;
    },
    async findMany({ where, orderBy }: { where?: Where; orderBy?: Record<string, "asc" | "desc"> } = {}) {
      return sortRows(rows().filter((r) => matches(r, where)), orderBy);
    },
    async create({ data }: { data: Row }) {
      const row = { id: id(), createdAt: new Date(), ...data };
      rows().push(row);
      return row;
    },
    async update({ where, data }: { where: Where; data: Row }) {
      const row = rows().find((r) => matches(r, where));
      if (!row) throw new Error(`${name} not found`);
      for (const [k, v] of Object.entries(data)) {
        row[k] = v && typeof v === "object" && "increment" in v ? (row[k] ?? 0) + v.increment : v;
      }
      return row;
    },
  };
}

function sortRows(rows: Row[], orderBy?: Record<string, "asc" | "desc">) {
  if (!orderBy) return rows;
  const [[key, dir]] = Object.entries(orderBy);
  return [...rows].sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0) * (dir === "asc" ? 1 : -1));
}

export function createFakeDb() {
  const store: Record<string, Row[]> = {};
  const db: any = {
    store,
    user: table("user", store),
    gym: table("gym", store),
    membership: table("membership", store),
    entry: table("entry", store),
    device: table("device", store),
    deviceLog: table("deviceLog", store),
    auditLog: table("auditLog", store),
    rfidTag: {
      ...table("rfidTag", store),
      // include: { user: true }
      async findUnique({ where }: { where: Where }) {
        const tag = (store.rfidTag ?? []).find((r) => matches(r, where));
        if (!tag) return null;
        return { ...tag, user: (store.user ?? []).find((u) => u.id === tag.userId) };
      },
    },
    async $transaction(fn: (tx: any) => Promise<unknown>) {
      return fn(db);
    },
  };
  // membership.findFirst/findUnique with include: { plan: true }
  const m = db.membership;
  const withPlan = (row: Row | null) =>
    row && { ...row, plan: (store.plan ?? []).find((p) => p.id === row.planId) };
  const { findFirst, findUnique } = m;
  m.findFirst = async (args: any) => withPlan(await findFirst(args));
  m.findUnique = async (args: any) => withPlan(await findUnique(args));
  return db;
}
