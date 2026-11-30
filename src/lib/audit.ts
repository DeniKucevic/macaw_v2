import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";

type AuditInput = {
  gymId: string;
  actorId?: string | null;
  actorName?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  targetLabel?: string;
  details?: Record<string, unknown>;
};

type Diffable = string | number | boolean | Date | null | undefined;

/**
 * Lists the fields that differ between two versions of a record as
 * `{ field: { from, to } }`, for audit details. Dates are compared by instant
 * and stored as ISO strings.
 */
export function changedFields<K extends string>(
  before: Record<K, Diffable>,
  after: Record<K, Diffable>,
  keys: readonly K[]
): Record<string, { from: Diffable; to: Diffable }> {
  const plain = (v: Diffable) => (v instanceof Date ? v.toISOString() : v ?? null);
  const out: Record<string, { from: Diffable; to: Diffable }> = {};
  for (const k of keys) {
    const from = plain(before[k]);
    const to = plain(after[k]);
    if (from !== to) out[k] = { from, to };
  }
  return out;
}

/**
 * Records an admin/system action. Best-effort: a logging failure must never
 * break the operation being logged, so errors are swallowed (and printed).
 */
export async function logAudit(input: AuditInput): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        gymId: input.gymId,
        actorId: input.actorId ?? null,
        actorName: input.actorName ?? null,
        action: input.action,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        targetLabel: input.targetLabel ?? null,
        details: (input.details ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
  } catch (e) {
    console.error("[audit] failed to record", input.action, e);
  }
}
