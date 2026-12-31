/**
 * Translates the English text the API sends (error messages, checklists, transaction
 * descriptions, labels) into the app user's language at response time.
 *
 * Nothing stored changes: old records written in English are translated the same way.
 *
 * Phrase syntax (see phrases.ts):
 *   {name}   a value copied as is (a member name, an amount, a note)
 *   {*name}  a value that is itself translated (a status, a nested phrase, a "; " list)
 *   {name+}  matches as much text as it can (by default a value matches as little as it can)
 *   [ ... ]  an optional part; in a translation it is kept only when its values were matched
 */
import { PHRASES, STATUS_WORDS } from "./phrases";

export type Lang = "en" | "gu" | "hi";
export const LANGS: readonly Lang[] = ["en", "gu", "hi"];
export const isLang = (v: unknown): v is Lang => typeof v === "string" && (LANGS as readonly string[]).includes(v);

type Tok = { lit: string } | { ph: string; tr: boolean; greedy: boolean } | { opt: Tok[] };

function parse(src: string): Tok[] {
  const out: Tok[][] = [[]];
  let lit = "";
  const flush = () => {
    if (lit) out[out.length - 1].push({ lit });
    lit = "";
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") {
      const end = src.indexOf("}", i);
      const m = /^(\*?)([A-Za-z0-9_]+)(\+?)$/.exec(src.slice(i + 1, end));
      if (end < 0 || !m) throw new Error(`Bad phrase placeholder in: ${src}`);
      flush();
      out[out.length - 1].push({ ph: m[2], tr: m[1] === "*", greedy: m[3] === "+" });
      i = end;
    } else if (ch === "[") {
      flush();
      out.push([]);
    } else if (ch === "]") {
      flush();
      const inner = out.pop()!;
      if (!out.length) throw new Error(`Unbalanced ] in: ${src}`);
      out[out.length - 1].push({ opt: inner });
    } else lit += ch;
  }
  flush();
  if (out.length !== 1) throw new Error(`Unbalanced [ in: ${src}`);
  return out[0];
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function toRegex(toks: Tok[], names: string[], trs: Set<string>): string {
  return toks
    .map((t) => {
      if ("lit" in t) return esc(t.lit);
      if ("ph" in t) {
        names.push(t.ph);
        if (t.tr) trs.add(t.ph);
        return `(?<${t.ph}>[\\s\\S]+${t.greedy ? "" : "?"})`;
      }
      return `(?:${toRegex(t.opt, names, trs)})?`;
    })
    .join("");
}

function render(toks: Tok[], vals: Record<string, string | undefined>): string | null {
  let s = "";
  for (const t of toks) {
    if ("lit" in t) s += t.lit;
    else if ("ph" in t) {
      const v = vals[t.ph];
      if (v === undefined) return null;
      s += v;
    } else {
      const inner = render(t.opt, vals);
      if (inner !== null) s += inner;
    }
  }
  return s;
}

interface Compiled {
  re: RegExp;
  trs: Set<string>;
  out: Record<Exclude<Lang, "en">, Tok[]>;
  weight: number;
}

const exact = new Map<string, Record<Exclude<Lang, "en">, string>>();
const byPrefix = new Map<string, Compiled[]>();
const openStart: Compiled[] = [];
const PREFIX = 3;

for (const [en, gu, hi] of PHRASES) {
  if (!/[{[]/.test(en)) {
    exact.set(en, { gu, hi });
    continue;
  }
  const toks = parse(en);
  const names: string[] = [];
  const trs = new Set<string>();
  const re = new RegExp(`^${toRegex(toks, names, trs)}$`);
  const weight = en.replace(/\{[^}]*\}|[[\]]/g, "").length;
  const c: Compiled = { re, trs, out: { gu: parse(gu), hi: parse(hi) }, weight };
  const first = toks[0];
  if (first && "lit" in first && first.lit.length >= PREFIX) {
    const k = first.lit.slice(0, PREFIX);
    byPrefix.set(k, [...(byPrefix.get(k) ?? []), c]);
  } else openStart.push(c);
}
for (const list of [...byPrefix.values(), openStart]) list.sort((a, b) => b.weight - a.weight);

const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthFmt: Partial<Record<Lang, Intl.DateTimeFormat>> = {};
function monthShort(lang: Lang, i: number): string {
  monthFmt[lang] ??= new Intl.DateTimeFormat(lang === "gu" ? "gu-IN" : "hi-IN", { month: "short", timeZone: "UTC" });
  return monthFmt[lang]!.format(new Date(Date.UTC(2000, i, 15)));
}
/** "Jan 2026 to Mar 2026" (older entries: "2026-01 to 2026-03"): the interest periods in upad descriptions. */
const RANGE_RE = /\b(\d{4}-\d{2}|[A-Z][a-z]{2} \d{4}) to (\d{4}-\d{2}|[A-Z][a-z]{2} \d{4})\b/g;
const MONTH_RE = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4})\b/g;
/** "Nov 2026" → "નવે 2026" (installment period labels are stored in English). */
export function translateMonths(s: string, lang: Lang): string {
  if (lang === "en") return s;
  return s.replace(RANGE_RE, (_, a: string, b: string) => `${a} ${lang === "gu" ? "થી" : "से"} ${b}`).replace(MONTH_RE, (_, m: string, y: string) => `${monthShort(lang, MONTHS_EN.indexOf(m))} ${y}`);
}

const word = (v: string, lang: Exclude<Lang, "en">): string | null => (Object.hasOwn(STATUS_WORDS, v) ? STATUS_WORDS[v][lang === "gu" ? 0 : 1] : null);

function translateValue(v: string, lang: Exclude<Lang, "en">, depth: number): string {
  const st = word(v, lang);
  if (st !== null) return st;
  const one = (p: string) => match(p, lang, depth) ?? word(p, lang);
  // a joined list ("a; b" or "a, b") where every item is known
  for (const sep of ["; ", ", "]) {
    if (!v.includes(sep)) continue;
    const parts = v.split(sep).map(one);
    if (parts.every((p) => p !== null)) return parts.join(sep);
  }
  const whole = match(v, lang, depth);
  if (whole !== null) return whole;
  for (const sep of ["; ", ", ", " — "]) {
    if (!v.includes(sep)) continue;
    const raw = v.split(sep);
    const parts = raw.map(one);
    if (parts.some((p) => p !== null)) return raw.map((p, i) => parts[i] ?? translateMonths(p, lang)).join(sep);
  }
  return translateMonths(v, lang);
}

function match(s: string, lang: Exclude<Lang, "en">, depth: number): string | null {
  const ex = exact.get(s);
  if (ex) return ex[lang];
  if (depth > 4 || s.length < 2) return null;
  const cands = [...(byPrefix.get(s.slice(0, PREFIX)) ?? []), ...openStart];
  for (const c of cands) {
    const m = c.re.exec(s);
    if (!m) continue;
    const vals: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(m.groups ?? {})) vals[k] = v === undefined ? undefined : c.trs.has(k) ? translateValue(v, lang, depth + 1) : translateMonths(v, lang);
    const out = render(c.out[lang], vals);
    if (out !== null) return out;
  }
  return null;
}

/** Translate one English message; unknown text comes back unchanged. */
export function translateText(s: string, lang: Lang): string {
  if (lang === "en" || !s) return s;
  return match(s, lang, 0) ?? s;
}

/** Fields whose text never gets translated: codes, ids, user-typed or editable values. */
const SKIP_KEYS = new Set([
  "type", "kind", "code", "status", "state", "action", "key", "method", "role", "email", "phone", "currency", "timezone", "link", "url",
  "slug", "token", "reference", "note", "notes", "purpose", "eventName", "payerName", "donorName", "payeeName", "address", "upiId",
  "nameEnglish", "logoUrl", "settings", "frequency", "side", "section", "accountKey", "path", "unit", "icon", "color", "lang", "language",
]);

/**
 * Walk an API result and translate the English text in it. `name` fields are left alone
 * (they are editable: a form would save a translation back) unless `names` is set.
 */
export function translateResult<T>(value: T, lang: Lang, opts: { names?: boolean } = {}): T {
  if (lang === "en") return value;
  const walk = (v: unknown, key: string | null, depth: number): unknown => {
    if (depth > 12 || v === null || v === undefined) return v;
    if (typeof v === "string") {
      if (key && (SKIP_KEYS.has(key) || /Id$|Ids$|At$|Date$|Number$/.test(key))) return v;
      if (key === "name" && !opts.names) return v;
      if (key === "periodLabel") {
        const t = translateText(v, lang);
        return t !== v ? t : translateMonths(v, lang);
      }
      return translateText(v, lang);
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key, depth + 1));
    if (typeof v === "object") {
      if (v instanceof Date || typeof (v as { toJSON?: unknown }).toJSON === "function") return v;
      if (key && SKIP_KEYS.has(key)) return v;
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x, k, depth + 1);
      return out;
    }
    return v;
  };
  return walk(value, null, 0) as T;
}
