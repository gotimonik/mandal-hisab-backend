import { z } from "zod";
import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { latinName } from "@/lib/transliterate";

/**
 * Voice entry on collection day: the admin says "Ramesh na 500" (in Gujarati, Hindi or English)
 * and the phone's speech recognition gives text, often in Gujarati letters even for names saved
 * in English. Here the spoken words are compared with every active member's name in all its
 * spellings (Gujarati / Hindi / English, as kept for search), and the best few are returned.
 */

export const VoiceMatchQuery = z.object({ q: z.string().trim().min(1).max(200) });

/** words of 2+ letters, lower-cased, in English letters too when spoken in Gujarati / Hindi */
function words(text: string): string[] {
  const plain = text.toLowerCase().replace(/[0-9०-९૦-૯.,₹/-]+/g, " ");
  const latin = latinName(plain) ?? "";
  return [...new Set(`${plain} ${latin}`.split(/\s+/).filter((w) => w.length >= 2))];
}

/** "ramesha" ~ "ramesh", "patel" ~ "patela": the same start, give or take the last letter */
const close = (a: string, b: string) => {
  const n = Math.min(a.length, b.length);
  if (n < 3) return a === b;
  const k = Math.max(3, n - 1);
  return a.slice(0, k) === b.slice(0, k);
};

// little words said around the name ("na", "bhai", "ne", "rupiya" …) never decide a match
const FILLER = new Set(["na", "ne", "no", "ni", "nu", "ka", "ki", "ke", "bhai", "ben", "rupiya", "rupee", "rupees", "rs", "hapta", "haptu", "jama", "aapya", "diya", "paid", "from", "mathi", "se"]);

export async function voiceMatch(ctx: OrgContext, q: string) {
  const said = words(q).filter((w) => !FILLER.has(w));
  if (said.length === 0) return { matches: [] };
  const c = await cols();
  const members = await c.members.find({ organizationId: ctx.orgId, status: "active" }, { projection: { name: 1, membershipNumber: 1, searchText: 1 } }).toArray();
  const scored = members
    .map((m) => {
      const own = (m.searchText ?? m.name.toLowerCase()).split(/\s+/).filter((w) => w.length >= 2);
      const score = said.filter((w) => own.some((o) => close(w, o))).length;
      return { memberId: m._id, name: m.name, membershipNumber: m.membershipNumber, score };
    })
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return { matches: scored.slice(0, 5) };
}
