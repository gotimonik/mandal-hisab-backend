import { cols } from "@/lib/collections";

/**
 * Totals shown on the public website home page. Only whole-platform counts — never a
 * Mandal's name, a person or any single Mandal's money — and only active Mandals count.
 * Cached in memory, as the home page doesn't need to-the-minute numbers.
 */
export interface PublicStats {
  mandals: number;
  members: number;
  cities: number;
  haptaEntries: number;
  haptaCollectedPaise: number;
  upadsGiven: number;
  updatedAt: string;
}

const TTL_MS = 10 * 60 * 1000;
let cached: { at: number; value: PublicStats } | null = null;

export function clearPublicStatsCache() {
  cached = null;
}

export async function publicStats(): Promise<PublicStats> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
  const c = await cols();
  const active = await c.organizations.find({ status: "active" }, { projection: { _id: 1, city: 1 } }).toArray();
  const ids = active.map((o) => o._id);
  const cities = new Set(active.map((o) => (o.city ?? "").trim().toLowerCase()).filter(Boolean));

  const [members, hapta, upadsGiven] = await Promise.all([
    c.members.countDocuments({ organizationId: { $in: ids }, status: "active" }),
    c.payments
      .aggregate<{ n: number; paise: number }>([
        { $match: { organizationId: { $in: ids }, kind: "hapta", status: "verified" } },
        { $group: { _id: null, n: { $sum: 1 }, paise: { $sum: "$amountPaise" } } },
      ])
      .toArray(),
    c.fundLoans.countDocuments({ organizationId: { $in: ids }, status: { $in: ["active", "closed"] } }),
  ]);

  const value: PublicStats = {
    mandals: active.length,
    members,
    cities: cities.size,
    haptaEntries: hapta[0]?.n ?? 0,
    haptaCollectedPaise: hapta[0]?.paise ?? 0,
    upadsGiven,
    updatedAt: new Date().toISOString(),
  };
  cached = { at: Date.now(), value };
  return value;
}
