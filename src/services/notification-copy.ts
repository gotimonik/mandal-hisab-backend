import { formatMoney } from "@/lib/currency";

/**
 * The words of every notification, in English, Gujarati and Hindi.
 *
 * A notification stores a `key` and its `params` (amounts in paise, dates as ISO strings, names
 * as text). The words are put together when it's read — in the reader's language — so the
 * in-app list and the phone push always match the language the person picked.
 * Pushes also get the Mandal's name in the title (see push.service), so it's clear which
 * Mandal it's about when someone is in more than one.
 */

export type Lang = "en" | "gu" | "hi";
export const isLang = (v: unknown): v is Lang => v === "en" || v === "gu" || v === "hi";

export type CopyParams = Record<string, string | number | null | undefined>;
export interface NotificationCopy {
  key: CopyKey;
  /** `cur` is the Mandal's currency; keys ending in Paise are money, in Date are dates, in Month are YYYY-MM months. */
  params: CopyParams;
}

/** Build the stored copy for a notification. */
export function copy(key: CopyKey, params: CopyParams, currency: string): NotificationCopy {
  return { key, params: { ...params, cur: currency } };
}

/* ------------------------------------------------------------------ formatting helpers */

const LOCALE: Record<Lang, string> = { en: "en-IN", gu: "gu-IN", hi: "hi-IN" };
const METHOD: Record<Lang, Record<string, string>> = {
  en: { cash: "cash", upi: "UPI", bank: "bank transfer", bank_transfer: "bank transfer", cheque: "cheque", card: "card" },
  gu: { cash: "રોકડ", upi: "UPI", bank: "બેંક ટ્રાન્સફર", bank_transfer: "બેંક ટ્રાન્સફર", cheque: "ચેક", card: "કાર્ડ" },
  hi: { cash: "नकद", upi: "UPI", bank: "बैंक ट्रांसफ़र", bank_transfer: "बैंक ट्रांसफ़र", cheque: "चेक", card: "कार्ड" },
};

interface F {
  lang: Lang;
  /** text */
  s(k: string): string;
  n(k: string): number;
  has(k: string): boolean;
  /** money (key holds paise) */
  m(k: string): string;
  /** date (key holds an ISO date) — "05 Nov 2026" in the reader's language */
  d(k: string): string;
  /** month (key holds YYYY-MM) — "November 2026" */
  month(k: string): string;
  /** payment method — "cash" / "રોકડ" / "नकद" */
  method(k: string): string;
  /** time of day (key holds "HH:mm") — "6:30 pm" */
  time(k: string): string;
}

function fmt(lang: Lang, p: CopyParams): F {
  const cur = String(p.cur ?? "INR");
  const raw = (k: string) => p[k];
  return {
    lang,
    s: (k) => String(raw(k) ?? ""),
    n: (k) => Number(raw(k) ?? 0),
    has: (k) => raw(k) !== undefined && raw(k) !== null && raw(k) !== "" && raw(k) !== 0,
    m: (k) => formatMoney(Number(raw(k) ?? 0), cur),
    d: (k) => {
      const v = raw(k);
      if (!v) return "";
      return new Intl.DateTimeFormat(LOCALE[lang], { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC", numberingSystem: "latn" }).format(new Date(String(v)));
    },
    month: (k) => {
      const v = String(raw(k) ?? "");
      if (!/^\d{4}-\d{2}$/.test(v)) return v;
      return new Intl.DateTimeFormat(LOCALE[lang], { month: "long", year: "numeric", timeZone: "UTC", numberingSystem: "latn" }).format(new Date(`${v}-01T00:00:00Z`));
    },
    method: (k) => METHOD[lang][String(raw(k) ?? "")] ?? String(raw(k) ?? ""),
    time: (k) => {
      const v = String(raw(k) ?? "");
      const hm = /^(\d{2}):(\d{2})$/.exec(v);
      if (!hm) return v;
      return new Intl.DateTimeFormat(LOCALE[lang], { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "UTC", numberingSystem: "latn" }).format(new Date(Date.UTC(2000, 0, 1, Number(hm[1]), Number(hm[2]))));
    },
  };
}

type Words = { title: string; body: string };
type Tpl = (f: F) => Words;

/** "in 3 days" / "tomorrow" / "today" */
const inDays = (f: F, en: [string, string, string], gu: [string, string, string], hi: [string, string, string]) => {
  const d = f.n("days");
  const [today, tomorrow, later] = f.lang === "gu" ? gu : f.lang === "hi" ? hi : en;
  return d === 0 ? today : d === 1 ? tomorrow : later.replace("{n}", String(d));
};
/** "Diwali fund · Oct 2026" — the scheme (when known) and the period */
const schemePeriod = (f: F) => [f.s("scheme"), f.s("period")].filter(Boolean).join(" · ");
const reason = (f: F) => (f.has("reason") ? f.s("reason") : "");

/* ---- meet-ups: when, the way people say it — "કાલે સાંજે 6:30 વાગ્યે, તા. 23/10/2026" */
const DAY_WORD: Record<Lang, { today: string; tomorrow: string }> = {
  en: { today: "today", tomorrow: "tomorrow" },
  gu: { today: "આજે", tomorrow: "કાલે" },
  hi: { today: "आज", tomorrow: "कल" },
};
const WEEKDAY: Record<Lang, string[]> = {
  en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  gu: ["રવિવારે", "સોમવારે", "મંગળવારે", "બુધવારે", "ગુરુવારે", "શુક્રવારે", "શનિવારે"],
  hi: ["रविवार", "सोमवार", "मंगलवार", "बुधवार", "गुरुवार", "शुक्रवार", "शनिवार"],
};
/** morning, afternoon, evening, night */
const DAY_PART: Record<Lang, [string, string, string, string]> = {
  en: ["morning", "afternoon", "evening", "night"],
  gu: ["સવારે", "બપોરે", "સાંજે", "રાત્રે"],
  hi: ["सुबह", "दोपहर", "शाम", "रात"],
};
const dayPart = (hour: number) => (hour >= 4 && hour < 12 ? 0 : hour >= 12 && hour < 16 ? 1 : hour >= 16 && hour < 20 ? 2 : 3);

/** The meeting date as people write it: "23/10/2026". */
function meetingDmy(f: F) {
  const d = new Date(f.s("date"));
  return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;
}

/**
 * "કાલે સાંજે 6:30 વાગ્યે, તા. 23/10/2026" / "कल शाम 6:30 बजे, दिनांक 23/10/2026" /
 * "tomorrow evening, 6:30 pm (23/10/2026)". `when` (today | tomorrow) is worked out when the
 * notification is sent, like a message someone writes; otherwise the weekday is used.
 */
function meetingWhen(f: F): string {
  const d = new Date(f.s("date"));
  const dmy = meetingDmy(f);
  const [h, m] = f.s("time").split(":").map(Number);
  const part = DAY_PART[f.lang][dayPart(h)];
  const rel = f.s("when");
  const clock = `${h % 12 || 12}:${String(m).padStart(2, "0")}`;
  if (f.lang === "en") {
    const day = rel === "today" ? (dayPart(h) === 3 ? "tonight" : `this ${part}`) : rel === "tomorrow" ? `tomorrow ${part}` : `on ${WEEKDAY.en[d.getUTCDay()]} ${part}`;
    return `${day}, ${f.time("time")} (${dmy})`;
  }
  const day = rel === "today" || rel === "tomorrow" ? DAY_WORD[f.lang][rel] : WEEKDAY[f.lang][d.getUTCDay()];
  return f.lang === "gu" ? `${day} ${part} ${clock} વાગ્યે, તા. ${dmy}` : `${day} ${part} ${clock} बजे, दिनांक ${dmy}`;
}
const alsoThatDay = (f: F, label: string) => (f.has("events") ? `\n${label}: ${f.s("events")}` : "");


/* ---- Personal Hisab */
/** The starter categories' names in each language (renamed ones keep the person's own name). */
const PH_CAT: Record<string, [string, string, string]> = {
  food: ["Food & dining", "જમવાનું અને નાસ્તો", "खाना और नाश्ता"],
  groceries: ["Groceries", "કરિયાણું", "किराना"],
  transport: ["Travel & fuel", "મુસાફરી અને પેટ્રોલ", "सफ़र और पेट्रोल"],
  bills: ["Bills & recharge", "બિલ અને રિચાર્જ", "बिल और रिचार्ज"],
  home: ["Rent & home", "ભાડું અને ઘર", "किराया और घर"],
  shopping: ["Shopping", "ખરીદી", "ख़रीदारी"],
  health: ["Health & medicine", "દવા અને સારવાર", "दवा और इलाज"],
  education: ["Education", "ભણતર", "पढ़ाई"],
  family: ["Family & gifts", "પરિવાર અને ભેટ", "परिवार और तोहफ़े"],
  festival: ["Festivals & religious", "તહેવાર અને ધાર્મિક", "त्योहार और धार्मिक"],
  savings: ["Mandal hapta & savings", "મંડળનો હપ્તો અને બચત", "मंडल का हफ़्ता और बचत"],
  loan: ["Loan & EMI", "લોન અને EMI", "लोन और EMI"],
  other: ["Other expense", "બીજો ખર્ચ", "दूसरा ख़र्च"],
};
const phCat = (f: F) => {
  const k = PH_CAT[f.s("catKey")];
  return k ? k[f.lang === "gu" ? 1 : f.lang === "hi" ? 2 : 0] : f.s("name");
};
/** "House rent · ₹12,000" */
const phWhat = (f: F) => (f.has("amountPaise") ? `${f.s("title")} · ${f.m("amountPaise")}` : f.s("title"));
/** "today at 10:00 am" / "tomorrow at …" / "on 05 Nov 2026 at …" */
function phWhen(f: F) {
  const rel = f.s("when");
  const at = f.time("time");
  if (f.lang === "gu") return `${rel === "today" ? "આજે" : rel === "tomorrow" ? "કાલે" : `${f.d("dueDate")} ના રોજ`} ${at} વાગ્યે`;
  if (f.lang === "hi") return `${rel === "today" ? "आज" : rel === "tomorrow" ? "कल" : `${f.d("dueDate")} को`} ${at} बजे`;
  return `${rel === "today" ? "today" : rel === "tomorrow" ? "tomorrow" : `on ${f.d("dueDate")}`} at ${at}`;
}

/* ------------------------------------------------------------------ the copy */

const COPY = {

  /* ---- Personal Hisab (no Mandal) */
  "personal.reminder": {
    en: (f) => ({ title: `Reminder: ${f.s("title")}`, body: `${phWhat(f)} is due ${phWhen(f)}.${f.has("note") ? ` ${f.s("note")}` : ""}` }),
    gu: (f) => ({ title: `યાદ અપાવું: ${f.s("title")}`, body: `${phWhat(f)} ${phWhen(f)} ભરવાનું છે.${f.has("note") ? ` ${f.s("note")}` : ""}` }),
    hi: (f) => ({ title: `याद दिलाना: ${f.s("title")}`, body: `${phWhat(f)} ${phWhen(f)} चुकाना है।${f.has("note") ? ` ${f.s("note")}` : ""}` }),
  },
  "personal.collect": {
    en: (f) => ({ title: f.has("person") ? `Collect from ${f.s("person")}: ${f.s("title")}` : `Money to collect: ${f.s("title")}`, body: `${phWhat(f)} — ${f.has("person") ? `${f.s("person")} said they'd give it` : "due to come in"} ${phWhen(f)}.${f.has("phone") ? ` Call: ${f.s("phone")}.` : ""}${f.has("note") ? ` ${f.s("note")}` : ""}` }),
    gu: (f) => ({ title: f.has("person") ? `${f.s("person")} પાસેથી લેવાના: ${f.s("title")}` : `લેવાના પૈસા: ${f.s("title")}`, body: `${phWhat(f)} — ${f.has("person") ? `${f.s("person")} એ ${phWhen(f)} આપવાનું કહ્યું છે` : `${phWhen(f)} આવવાના છે`}.${f.has("phone") ? ` ફોન: ${f.s("phone")}.` : ""}${f.has("note") ? ` ${f.s("note")}` : ""}` }),
    hi: (f) => ({ title: f.has("person") ? `${f.s("person")} से लेने हैं: ${f.s("title")}` : `लेने वाले पैसे: ${f.s("title")}`, body: `${phWhat(f)} — ${f.has("person") ? `${f.s("person")} ने ${phWhen(f)} देने को कहा है` : `${phWhen(f)} आने हैं`}।${f.has("phone") ? ` फ़ोन: ${f.s("phone")}।` : ""}${f.has("note") ? ` ${f.s("note")}` : ""}` }),
  },
  "personal.nudge": {
    en: (f) => ({
      title: f.n("noted") ? "Udhar to ask for today" : "Noted today's spending?",
      body: [f.n("noted") ? "" : "Take a minute to note what you spent and got today — it works offline too.", f.n("udharDue") ? `${f.n("udharDue")} udhar ${f.n("udharDue") === 1 ? "is" : "are"} due today.` : ""].filter(Boolean).join(" "),
    }),
    gu: (f) => ({
      title: f.n("noted") ? "આજે ઉધાર માંગવાના છે" : "આજનો ખર્ચ લખ્યો?",
      body: [f.n("noted") ? "" : "એક મિનિટમાં આજે શું ખર્ચ્યું અને શું મળ્યું તે લખી દો — ઇન્ટરનેટ વગર પણ ચાલે છે.", f.n("udharDue") ? `આજે ${f.n("udharDue")} ઉધારની તારીખ છે.` : ""].filter(Boolean).join(" "),
    }),
    hi: (f) => ({
      title: f.n("noted") ? "आज उधार मांगना है" : "आज का खर्च लिखा?",
      body: [f.n("noted") ? "" : "एक मिनट में आज क्या खर्च किया और क्या मिला, लिख लें — इंटरनेट के बिना भी चलता है।", f.n("udharDue") ? `आज ${f.n("udharDue")} उधार की तारीख है।` : ""].filter(Boolean).join(" "),
    }),
  },
  "personal.family.joined": {
    en: (f) => ({ title: `${f.s("name")} joined ${f.s("book")}`, body: "They can now see this book and add their own spending." }),
    gu: (f) => ({ title: `${f.s("name")} "${f.s("book")}" માં જોડાયા`, body: "હવે તેઓ આ ચોપડો જોઈ શકે છે અને પોતાનો ખર્ચ લખી શકે છે." }),
    hi: (f) => ({ title: `${f.s("name")} "${f.s("book")}" में जुड़ गए`, body: "अब वे यह बही देख सकते हैं और अपना खर्च लिख सकते हैं।" }),
  },
  "personal.family.left": {
    en: (f) => ({ title: `${f.s("name")} left ${f.s("book")}`, body: "What they added stays in the book." }),
    gu: (f) => ({ title: `${f.s("name")} "${f.s("book")}" માંથી નીકળી ગયા`, body: "તેમણે લખેલી નોંધ ચોપડામાં રહેશે." }),
    hi: (f) => ({ title: `${f.s("name")} "${f.s("book")}" से निकल गए`, body: "उनकी लिखी एंट्री बही में रहेंगी।" }),
  },
  "personal.family.removed": {
    en: (f) => ({ title: `You are no longer in ${f.s("book")}`, body: `${f.s("name")} removed you from this family book. Your own hisab isn't touched.` }),
    gu: (f) => ({ title: `તમે હવે "${f.s("book")}" માં નથી`, body: `${f.s("name")} એ તમને આ ફેમિલી ચોપડામાંથી કાઢ્યા છે. તમારો પોતાનો હિસાબ એમનો એમ છે.` }),
    hi: (f) => ({ title: `आप अब "${f.s("book")}" में नहीं हैं`, body: `${f.s("name")} ने आपको इस फ़ैमिली बही से हटा दिया है। आपका अपना हिसाब वैसा ही है।` }),
  },
  "personal.family.deleted": {
    en: (f) => ({ title: `${f.s("book")} was deleted`, body: `${f.s("name")} deleted this family book. Your own hisab isn't touched.` }),
    gu: (f) => ({ title: `"${f.s("book")}" કાઢી નાખ્યો`, body: `${f.s("name")} એ આ ફેમિલી ચોપડો કાઢી નાખ્યો છે. તમારો પોતાનો હિસાબ એમનો એમ છે.` }),
    hi: (f) => ({ title: `"${f.s("book")}" हटा दी गई`, body: `${f.s("name")} ने यह फ़ैमिली बही हटा दी है। आपका अपना हिसाब वैसा ही है।` }),
  },
  "personal.family.yours": {
    en: (f) => ({ title: `${f.s("book")} is yours now`, body: "The person who made this family book deleted their account, so you look after it now." }),
    gu: (f) => ({ title: `"${f.s("book")}" હવે તમારો છે`, body: "આ ફેમિલી ચોપડો બનાવનારે પોતાનું ખાતું કાઢી નાખ્યું છે, એટલે હવે તમે તેને સંભાળો છો." }),
    hi: (f) => ({ title: `"${f.s("book")}" अब आपकी है`, body: "यह फ़ैमिली बही बनाने वाले ने अपना खाता हटा दिया है, इसलिए अब आप इसे संभालेंगे।" }),
  },
  "personal.weekly": {
    en: (f) => ({ title: `Your week: ${f.m("spentPaise")} spent`, body: `${f.has("lessPaise") ? `${f.m("lessPaise")} less than last week.` : f.has("morePaise") ? `${f.m("morePaise")} more than last week.` : f.n("compared") ? "The same as last week." : "See where it went."}` }),
    gu: (f) => ({ title: `તમારું અઠવાડિયું: ${f.m("spentPaise")} ખર્ચ`, body: `${f.has("lessPaise") ? `ગયા અઠવાડિયા કરતાં ${f.m("lessPaise")} ઓછા.` : f.has("morePaise") ? `ગયા અઠવાડિયા કરતાં ${f.m("morePaise")} વધુ.` : f.n("compared") ? "ગયા અઠવાડિયા જેટલા જ." : "પૈસા ક્યાં ગયા તે જુઓ."}` }),
    hi: (f) => ({ title: `आपका हफ़्ता: ${f.m("spentPaise")} खर्च`, body: `${f.has("lessPaise") ? `पिछले हफ़्ते से ${f.m("lessPaise")} कम।` : f.has("morePaise") ? `पिछले हफ़्ते से ${f.m("morePaise")} ज़्यादा।` : f.n("compared") ? "पिछले हफ़्ते जितना ही।" : "देखें पैसा कहाँ गया।"}` }),
  },
  "personal.budget.near": {
    en: (f) => ({ title: f.has("overall") ? "80% of your monthly budget used" : `80% of your ${phCat(f)} budget used`, body: `You've spent ${f.m("spentPaise")} of ${f.m("budgetPaise")} in ${f.month("month")}.` }),
    gu: (f) => ({ title: f.has("overall") ? "મહિનાના બજેટના 80% વપરાઈ ગયા" : `${phCat(f)} ના બજેટના 80% વપરાઈ ગયા`, body: `${f.month("month")} માં ${f.m("budgetPaise")} માંથી ${f.m("spentPaise")} ખર્ચાઈ ગયા છે.` }),
    hi: (f) => ({ title: f.has("overall") ? "महीने के बजट का 80% इस्तेमाल हो गया" : `${phCat(f)} के बजट का 80% इस्तेमाल हो गया`, body: `${f.month("month")} में ${f.m("budgetPaise")} में से ${f.m("spentPaise")} ख़र्च हो गए हैं।` }),
  },
  "personal.budget.over": {
    en: (f) => ({ title: f.has("overall") ? "Monthly budget exceeded" : `${phCat(f)} budget exceeded`, body: `You've spent ${f.m("spentPaise")} in ${f.month("month")} — ${f.m("overPaise")} over your ${f.m("budgetPaise")} budget.` }),
    gu: (f) => ({ title: f.has("overall") ? "મહિનાનું બજેટ વટાઈ ગયું" : `${phCat(f)} નું બજેટ વટાઈ ગયું`, body: `${f.month("month")} માં ${f.m("spentPaise")} ખર્ચાયા — ${f.m("budgetPaise")} ના બજેટ કરતાં ${f.m("overPaise")} વધુ.` }),
    hi: (f) => ({ title: f.has("overall") ? "महीने का बजट पार हो गया" : `${phCat(f)} का बजट पार हो गया`, body: `${f.month("month")} में ${f.m("spentPaise")} ख़र्च हुए — ${f.m("budgetPaise")} के बजट से ${f.m("overPaise")} ज़्यादा।` }),
  },
  /* ---- payments */
  "payment.pending": {
    en: (f) => ({ title: "Payment to verify", body: `${f.m("amountPaise")} from ${f.s("payer")} is waiting for you to verify it. A receipt is issued once you do.` }),
    gu: (f) => ({ title: "ચુકવણીની ખાતરી કરો", body: `${f.s("payer")} તરફથી ${f.m("amountPaise")} તમારી ખાતરીની રાહ જુએ છે. ખાતરી પછી રસીદ બનશે.` }),
    hi: (f) => ({ title: "भुगतान जाँचें", body: `${f.s("payer")} से ${f.m("amountPaise")} आपकी जाँच का इंतज़ार कर रहा है। जाँच के बाद रसीद बनेगी।` }),
  },
  "payment.request": {
    en: (f) => ({ title: `${f.s("member")} says they paid`, body: `${f.m("amountPaise")} in ${f.method("method")} for ${f.s("purpose") === "other" ? `“${f.s("note")}”` : f.has("scheme") ? f.s("scheme") : "monthly hapta"}. Verify it to issue a receipt.` }),
    gu: (f) => ({ title: `${f.s("member")} એ ચુકવણી કરી`, body: `${f.s("purpose") === "other" ? `“${f.s("note")}”` : f.has("scheme") ? f.s("scheme") : "માસિક હપ્તા"} માટે ${f.method("method")} માં ${f.m("amountPaise")}. ખાતરી કરીને રસીદ આપો.` }),
    hi: (f) => ({ title: `${f.s("member")} ने भुगतान किया`, body: `${f.s("purpose") === "other" ? `“${f.s("note")}”` : f.has("scheme") ? f.s("scheme") : "मासिक हफ़्ते"} के लिए ${f.method("method")} में ${f.m("amountPaise")}। जाँच कर रसीद दें।` }),
  },
  "payment.verified": {
    en: (f) => ({ title: "Payment received", body: `Your payment of ${f.m("amountPaise")} is verified. Your receipt is ready.` }),
    gu: (f) => ({ title: "ચુકવણી મળી ગઈ", body: `તમારી ${f.m("amountPaise")} ની ચુકવણીની ખાતરી થઈ ગઈ. તમારી રસીદ તૈયાર છે.` }),
    hi: (f) => ({ title: "भुगतान मिल गया", body: `आपके ${f.m("amountPaise")} के भुगतान की जाँच हो गई। आपकी रसीद तैयार है।` }),
  },
  "payment.rejected": {
    en: (f) => ({ title: "Payment not verified", body: `Your payment of ${f.m("amountPaise")} couldn't be verified${reason(f) ? `: ${reason(f)}` : ""}. Speak to your treasurer if this looks wrong.` }),
    gu: (f) => ({ title: "ચુકવણીની ખાતરી ન થઈ", body: `તમારી ${f.m("amountPaise")} ની ચુકવણીની ખાતરી ન થઈ${reason(f) ? `: ${reason(f)}` : ""}. ભૂલ લાગે તો ખજાનચી સાથે વાત કરો.` }),
    hi: (f) => ({ title: "भुगतान की जाँच नहीं हुई", body: `आपके ${f.m("amountPaise")} के भुगतान की जाँच नहीं हो पाई${reason(f) ? `: ${reason(f)}` : ""}। ग़लत लगे तो ख़ज़ांची से बात करें।` }),
  },

  /* ---- hapta reminders */
  "installment.reminder": {
    en: (f) => ({ title: `Hapta due ${inDays(f, ["today", "tomorrow", "in {n} days"], ["", "", ""], ["", "", ""])}`, body: `${schemePeriod(f)}: ${f.m("amountPaise")} to pay by ${f.d("dueDate")}.` }),
    gu: (f) => ({ title: `હપ્તો ${inDays(f, ["", "", ""], ["આજે ભરવાનો છે", "કાલે ભરવાનો છે", "{n} દિવસમાં ભરવાનો છે"], ["", "", ""])}`, body: `${schemePeriod(f)}: ${f.d("dueDate")} સુધીમાં ${f.m("amountPaise")} ભરવાના છે.` }),
    hi: (f) => ({ title: `हफ़्ता ${inDays(f, ["", "", ""], ["", "", ""], ["आज भरना है", "कल भरना है", "{n} दिन में भरना है"])}`, body: `${schemePeriod(f)}: ${f.d("dueDate")} तक ${f.m("amountPaise")} भरने हैं।` }),
  },
  "installment.overdue": {
    en: (f) => ({ title: "Hapta overdue", body: `${schemePeriod(f)}: ${f.m("amountPaise")} is ${f.n("lateDays")} days late. Please pay your treasurer.` }),
    gu: (f) => ({ title: "હપ્તો મોડો થયો", body: `${schemePeriod(f)}: ${f.m("amountPaise")} ${f.n("lateDays")} દિવસથી બાકી છે. કૃપા કરીને ખજાનચીને ભરો.` }),
    hi: (f) => ({ title: "हफ़्ता देर से", body: `${schemePeriod(f)}: ${f.m("amountPaise")} ${f.n("lateDays")} दिन से बाकी है। कृपया ख़ज़ांची को भरें।` }),
  },
  "installment.changed": {
    en: (f) => ({ title: "Hapta schedule changed", body: `${schemePeriod(f)}: the ${f.s("change") === "due_date" ? "due date" : "amount"} was changed${reason(f) ? ` — ${reason(f)}` : ""}.` }),
    gu: (f) => ({ title: "હપ્તાનું સમયપત્રક બદલાયું", body: `${schemePeriod(f)}: ${f.s("change") === "due_date" ? "ભરવાની તારીખ" : "રકમ"} બદલાઈ${reason(f) ? ` — ${reason(f)}` : ""}.` }),
    hi: (f) => ({ title: "हफ़्ते का समय बदला", body: `${schemePeriod(f)}: ${f.s("change") === "due_date" ? "भरने की तारीख़" : "रकम"} बदली गई${reason(f) ? ` — ${reason(f)}` : ""}।` }),
  },
  "scheme.assigned": {
    en: (f) => ({ title: "Added to a hapta scheme", body: `You're now in ${f.s("scheme")}${f.has("amountPaise") ? ` — ${f.m("amountPaise")} per installment` : ""}.` }),
    gu: (f) => ({ title: "હપ્તા યોજનામાં ઉમેર્યા", body: `હવે તમે ${f.s("scheme")} માં છો${f.has("amountPaise") ? ` — હપ્તા દીઠ ${f.m("amountPaise")}` : ""}.` }),
    hi: (f) => ({ title: "हफ़्ता योजना में जोड़ा गया", body: `अब आप ${f.s("scheme")} में हैं${f.has("amountPaise") ? ` — प्रति हफ़्ता ${f.m("amountPaise")}` : ""}।` }),
  },

  /* ---- loans (EMI) */
  "loan.reminder": {
    en: (f) => ({ title: `Loan installment due ${inDays(f, ["today", "tomorrow", "in {n} days"], ["", "", ""], ["", "", ""])}`, body: `${f.s("loan")}, installment ${f.n("sequence")}: ${f.m("amountPaise")} to pay by ${f.d("dueDate")}.` }),
    gu: (f) => ({ title: `લોનનો હપ્તો ${inDays(f, ["", "", ""], ["આજે ભરવાનો છે", "કાલે ભરવાનો છે", "{n} દિવસમાં ભરવાનો છે"], ["", "", ""])}`, body: `${f.s("loan")}, હપ્તો ${f.n("sequence")}: ${f.d("dueDate")} સુધીમાં ${f.m("amountPaise")} ભરવાના છે.` }),
    hi: (f) => ({ title: `लोन की किस्त ${inDays(f, ["", "", ""], ["", "", ""], ["आज भरनी है", "कल भरनी है", "{n} दिन में भरनी है"])}`, body: `${f.s("loan")}, किस्त ${f.n("sequence")}: ${f.d("dueDate")} तक ${f.m("amountPaise")} भरने हैं।` }),
  },
  "loan.approved": {
    en: (f) => ({ title: "Loan approved", body: `Your loan ${f.s("loan")} of ${f.m("amountPaise")} is approved.` }),
    gu: (f) => ({ title: "લોન મંજૂર", body: `તમારી ${f.m("amountPaise")} ની લોન ${f.s("loan")} મંજૂર થઈ ગઈ.` }),
    hi: (f) => ({ title: "लोन मंज़ूर", body: `आपका ${f.m("amountPaise")} का लोन ${f.s("loan")} मंज़ूर हो गया।` }),
  },
  "loan.rejected": {
    en: (f) => ({ title: "Loan not approved", body: `Your loan application ${f.s("loan")} wasn't approved${reason(f) ? `: ${reason(f)}` : ""}.` }),
    gu: (f) => ({ title: "લોન મંજૂર ન થઈ", body: `તમારી લોન અરજી ${f.s("loan")} મંજૂર ન થઈ${reason(f) ? `: ${reason(f)}` : ""}.` }),
    hi: (f) => ({ title: "लोन मंज़ूर नहीं हुआ", body: `आपका लोन आवेदन ${f.s("loan")} मंज़ूर नहीं हुआ${reason(f) ? `: ${reason(f)}` : ""}।` }),
  },
  "loan.rate_changed": {
    en: (f) => ({ title: "Loan interest changed", body: `${f.s("loan")}: interest is ${f.s("rate")}% a year from ${f.d("fromDate")}. Your schedule is updated.` }),
    gu: (f) => ({ title: "લોનનું વ્યાજ બદલાયું", body: `${f.s("loan")}: ${f.d("fromDate")} થી વ્યાજ વાર્ષિક ${f.s("rate")}% છે. તમારું સમયપત્રક અપડેટ થયું.` }),
    hi: (f) => ({ title: "लोन का ब्याज बदला", body: `${f.s("loan")}: ${f.d("fromDate")} से ब्याज सालाना ${f.s("rate")}% है। आपका शेड्यूल अपडेट हो गया।` }),
  },

  /* ---- upad (loans from the Mandal fund) */
  "upadRequest.new": {
    en: (f) => ({ title: "Upad request", body: `${f.s("member")} asked for ${f.m("amountPaise")} upad${f.has("purpose") ? ` — ${f.s("purpose")}` : ""}. Approve or decline it in Upad.` }),
    gu: (f) => ({ title: "ઉપાડની માંગણી", body: `${f.s("member")} એ ${f.m("amountPaise")} ઉપાડ માંગ્યો${f.has("purpose") ? ` — ${f.s("purpose")}` : ""}. ઉપાડમાં મંજૂર કે નામંજૂર કરો.` }),
    hi: (f) => ({ title: "उपाड़ की माँग", body: `${f.s("member")} ने ${f.m("amountPaise")} उपाड़ माँगा${f.has("purpose") ? ` — ${f.s("purpose")}` : ""}। उपाड़ में मंज़ूर या नामंज़ूर करें।` }),
  },
  "upadGuarantor.asked": {
    en: (f) => ({ title: `${f.s("member")} asks you to stand guarantor`, body: `For an upad of ${f.m("amountPaise")}${f.has("purpose") ? ` (${f.s("purpose")})` : ""}. Open the app to agree or say no.` }),
    gu: (f) => ({ title: `${f.s("member")} તમને જામીન થવા કહે છે`, body: `${f.m("amountPaise")} ના ઉપાડ માટે${f.has("purpose") ? ` (${f.s("purpose")})` : ""}. હા કે ના કહેવા એપ ખોલો.` }),
    hi: (f) => ({ title: `${f.s("member")} आपको ज़मानती बनने को कहते हैं`, body: `${f.m("amountPaise")} के उपाड़ के लिए${f.has("purpose") ? ` (${f.s("purpose")})` : ""}। हाँ या ना कहने के लिए ऐप खोलें।` }),
  },
  "upadGuarantor.agreed": {
    en: (f) => ({ title: "The guarantor agreed", body: `${f.s("guarantor")} stands guarantor for ${f.s("member")}'s upad of ${f.m("amountPaise")}.` }),
    gu: (f) => ({ title: "જામીને હા પાડી", body: `${f.s("member")} ના ${f.m("amountPaise")} ઉપાડ માટે ${f.s("guarantor")} જામીન છે.` }),
    hi: (f) => ({ title: "ज़मानती ने हाँ कहा", body: `${f.s("member")} के ${f.m("amountPaise")} उपाड़ के लिए ${f.s("guarantor")} ज़मानती हैं।` }),
  },
  "upadGuarantor.declined": {
    en: (f) => ({ title: "The guarantor said no", body: `${f.s("guarantor")} can't stand guarantor for your upad of ${f.m("amountPaise")}. You can ask someone else; your place in the queue stays.` }),
    gu: (f) => ({ title: "જામીને ના પાડી", body: `તમારા ${f.m("amountPaise")} ઉપાડ માટે ${f.s("guarantor")} જામીન થઈ શકશે નહીં. બીજા કોઈને પૂછી શકો છો; લાઇનમાં તમારો નંબર એ જ રહેશે.` }),
    hi: (f) => ({ title: "ज़मानती ने मना किया", body: `आपके ${f.m("amountPaise")} उपाड़ के लिए ${f.s("guarantor")} ज़मानती नहीं बन सकते। किसी और से पूछ सकते हैं; लाइन में आपका नंबर वही रहेगा।` }),
  },
  "upadGuarantor.set": {
    en: (f) => ({ title: "You are down as guarantor", body: `The admin put you down as guarantor for ${f.s("member")}'s upad of ${f.m("amountPaise")}. If that isn't right, speak to the admin.` }),
    gu: (f) => ({ title: "તમે જામીન તરીકે નોંધાયા છો", body: `એડમિને ${f.s("member")} ના ${f.m("amountPaise")} ઉપાડ માટે તમને જામીન તરીકે નોંધ્યા છે. આ ખોટું હોય તો એડમિન સાથે વાત કરો.` }),
    hi: (f) => ({ title: "आप ज़मानती के रूप में दर्ज हैं", body: `एडमिन ने ${f.s("member")} के ${f.m("amountPaise")} उपाड़ के लिए आपको ज़मानती दर्ज किया है। यह गलत हो तो एडमिन से बात करें।` }),
  },
  "upadRequest.rejected": {
    en: (f) => ({ title: "Upad request not approved", body: `Your request for ${f.m("amountPaise")} wasn't approved${reason(f) ? `: ${reason(f)}` : ""}.` }),
    gu: (f) => ({ title: "ઉપાડની માંગણી મંજૂર ન થઈ", body: `તમારી ${f.m("amountPaise")} ની માંગણી મંજૂર ન થઈ${reason(f) ? `: ${reason(f)}` : ""}.` }),
    hi: (f) => ({ title: "उपाड़ की माँग मंज़ूर नहीं हुई", body: `आपकी ${f.m("amountPaise")} की माँग मंज़ूर नहीं हुई${reason(f) ? `: ${reason(f)}` : ""}।` }),
  },
  "upadRequest.passed": {
    en: (f) => ({ title: "Someone goes before you for upad", body: `Another member was put before you in the upad queue. Reason: ${f.s("reason")}. See your place in My upad.` }),
    gu: (f) => ({ title: "ઉપાડમાં તમારી પહેલાં બીજા સભ્ય", body: `ઉપાડની લાઇનમાં બીજા સભ્યને તમારી પહેલાં મૂક્યા. કારણ: ${f.s("reason")}. તમારો નંબર મારા ઉપાડમાં જુઓ.` }),
    hi: (f) => ({ title: "उपाड़ में आपसे पहले दूसरे सदस्य", body: `उपाड़ की लाइन में दूसरे सदस्य को आपसे पहले रखा गया। कारण: ${f.s("reason")}। अपना नंबर मेरे उपाड़ में देखें।` }),
  },
  "fundLoan.given": {
    en: (f) => ({ title: "Upad given to you", body: `${f.m("amountPaise")} upad (${f.s("number")}). Interest: ${f.s("rate")}% a month, from ${f.month("fromMonth")}.${f.has("installments") ? ` Return it in ${f.s("installments")} monthly installments of ${f.m("installmentPaise")}, with the interest.` : ""}` }),
    gu: (f) => ({ title: "તમને ઉપાડ મળ્યો", body: `${f.m("amountPaise")} ઉપાડ (${f.s("number")}). વ્યાજ: માસિક ${f.s("rate")}%, ${f.month("fromMonth")} થી.${f.has("installments") ? ` ઉપાડ ${f.s("installments")} માસિક હપ્તામાં, દર મહિને ${f.m("installmentPaise")} વ્યાજ સાથે ભરવાનો રહેશે.` : ""}` }),
    hi: (f) => ({ title: "आपको उपाड़ मिला", body: `${f.m("amountPaise")} उपाड़ (${f.s("number")})। ब्याज: मासिक ${f.s("rate")}%, ${f.month("fromMonth")} से।${f.has("installments") ? ` उपाड़ ${f.s("installments")} मासिक किस्तों में, हर महीने ${f.m("installmentPaise")} ब्याज के साथ लौटाना है।` : ""}` }),
  },
  "fundLoan.edited": {
    en: (f) => ({ title: "Your upad was corrected", body: `${f.s("number")} is now ${f.m("amountPaise")} at ${f.s("rate")}% a month.${f.has("reason") ? ` Reason: ${f.s("reason")}` : ""}` }),
    gu: (f) => ({ title: "તમારો ઉપાડ સુધાર્યો", body: `${f.s("number")} હવે ${f.m("amountPaise")}, માસિક ${f.s("rate")}% વ્યાજે.${f.has("reason") ? ` કારણ: ${f.s("reason")}` : ""}` }),
    hi: (f) => ({ title: "आपका उपाड़ सुधारा गया", body: `${f.s("number")} अब ${f.m("amountPaise")}, मासिक ${f.s("rate")}% ब्याज पर।${f.has("reason") ? ` कारण: ${f.s("reason")}` : ""}` }),
  },
  "org.moneyReset": {
    en: (f) => ({ title: "Mandal hisab reset", body: `${f.s("actor")} cleared all hapta, upad and interest entries to start the hisab afresh. Members are kept; balances will be brought in again.` }),
    gu: (f) => ({ title: "મંડળનો હિસાબ ફરી શરૂ", body: `${f.s("actor")} એ હિસાબ નવેસરથી શરૂ કરવા બધા હપ્તા, ઉપાડ અને વ્યાજની એન્ટ્રી કાઢી નાખી. સભ્યો એ જ છે; બાકી રકમ ફરીથી ઉમેરાશે.` }),
    hi: (f) => ({ title: "मंडल का हिसाब फिर से शुरू", body: `${f.s("actor")} ने हिसाब नए सिरे से शुरू करने के लिए सभी हप्ता, उपाड़ और ब्याज की एंट्री हटा दीं। सदस्य वही हैं; बकाया रकम फिर से जोड़ी जाएगी।` }),
  },
  "org.removedOnReset": {
    en: (f) => ({ title: `Removed from ${f.s("mandal")}`, body: `${f.s("actor")} restarted the Mandal's hisab and removed all members. Your account is fine — ask the admin for a new invitation if you should be in it.` }),
    gu: (f) => ({ title: `${f.s("mandal")} માંથી દૂર`, body: `${f.s("actor")} એ મંડળનો હિસાબ નવેસરથી શરૂ કર્યો અને બધા સભ્યો દૂર કર્યા. તમારું એકાઉન્ટ સલામત છે — તમે મંડળમાં હોવ તો એડમિન પાસે નવું આમંત્રણ માગો.` }),
    hi: (f) => ({ title: `${f.s("mandal")} से हटाया गया`, body: `${f.s("actor")} ने मंडल का हिसाब नए सिरे से शुरू किया और सभी सदस्य हटा दिए। आपका खाता सुरक्षित है — मंडल में होना हो तो एडमिन से नया निमंत्रण माँगें।` }),
  },
  "fundLoan.announced": {
    en: (f) => ({ title: "Upad given", body: `${f.s("member")} took ${f.m("amountPaise")} upad from the Mandal fund. Cash available now: ${f.m("availablePaise")}.` }),
    gu: (f) => ({ title: "ઉપાડ આપ્યો", body: `${f.s("member")} એ મંડળના ફંડમાંથી ${f.m("amountPaise")} ઉપાડ લીધો. હવે ઉપલબ્ધ રોકડ: ${f.m("availablePaise")}.` }),
    hi: (f) => ({ title: "उपाड़ दिया गया", body: `${f.s("member")} ने मंडल के फ़ंड से ${f.m("amountPaise")} उपाड़ लिया। अब उपलब्ध नकद: ${f.m("availablePaise")}।` }),
  },
  "upadClaim.new": {
    en: (f) => ({ title: `${f.s("member")} paid upad`, body: `${[f.has("interestPaise") ? `${f.m("interestPaise")} interest` : "", f.has("principalPaise") ? `${f.m("principalPaise")} returned` : ""].filter(Boolean).join(" + ")} on ${f.s("loan")}, in ${f.method("method")}. Verify it to issue a receipt.` }),
    gu: (f) => ({ title: `${f.s("member")} એ ઉપાડની ચુકવણી કરી`, body: `${f.s("loan")} પર ${f.method("method")} માં ${[f.has("interestPaise") ? `${f.m("interestPaise")} વ્યાજ` : "", f.has("principalPaise") ? `${f.m("principalPaise")} પરત` : ""].filter(Boolean).join(" + ")}. ખાતરી કરીને રસીદ આપો.` }),
    hi: (f) => ({ title: `${f.s("member")} ने उपाड़ चुकाया`, body: `${f.s("loan")} पर ${f.method("method")} में ${[f.has("interestPaise") ? `${f.m("interestPaise")} ब्याज` : "", f.has("principalPaise") ? `${f.m("principalPaise")} वापस` : ""].filter(Boolean).join(" + ")}। जाँच कर रसीद दें।` }),
  },
  "upadClaim.verified": {
    en: (f) => ({ title: "Upad payment received", body: `Your payment of ${f.m("amountPaise")} was received. Your receipt is ready.` }),
    gu: (f) => ({ title: "ઉપાડની ચુકવણી મળી", body: `તમારી ${f.m("amountPaise")} ની ચુકવણી મળી ગઈ. તમારી રસીદ તૈયાર છે.` }),
    hi: (f) => ({ title: "उपाड़ का भुगतान मिला", body: `आपका ${f.m("amountPaise")} का भुगतान मिल गया। आपकी रसीद तैयार है।` }),
  },
  "upadClaim.rejected": {
    en: (f) => ({ title: "Upad payment not verified", body: `Your payment of ${f.m("amountPaise")} couldn't be verified${reason(f) ? `: ${reason(f)}` : ""}.` }),
    gu: (f) => ({ title: "ઉપાડની ચુકવણીની ખાતરી ન થઈ", body: `તમારી ${f.m("amountPaise")} ની ચુકવણીની ખાતરી ન થઈ${reason(f) ? `: ${reason(f)}` : ""}.` }),
    hi: (f) => ({ title: "उपाड़ के भुगतान की जाँच नहीं हुई", body: `आपके ${f.m("amountPaise")} के भुगतान की जाँच नहीं हो पाई${reason(f) ? `: ${reason(f)}` : ""}।` }),
  },

  /* ---- savings */
  "interest.credited": {
    en: (f) => ({ title: "Interest added to your savings", body: `${f.m("amountPaise")} interest for ${f.month("periodMonth")}.` }),
    gu: (f) => ({ title: "તમારી બચતમાં વ્યાજ ઉમેરાયું", body: `${f.month("periodMonth")} નું ${f.m("amountPaise")} વ્યાજ.` }),
    hi: (f) => ({ title: "आपकी बचत में ब्याज जुड़ा", body: `${f.month("periodMonth")} का ${f.m("amountPaise")} ब्याज।` }),
  },
  "withdrawal.paid": {
    en: (f) => ({ title: "Savings paid out to you", body: `${f.m("amountPaise")} (${f.s("number")}). Your savings balance is now ${f.m("balancePaise")}.` }),
    gu: (f) => ({ title: "તમને બચત પરત મળી", body: `${f.m("amountPaise")} (${f.s("number")}). હવે તમારી બચત ${f.m("balancePaise")} છે.` }),
    hi: (f) => ({ title: "आपको बचत वापस मिली", body: `${f.m("amountPaise")} (${f.s("number")})। अब आपकी बचत ${f.m("balancePaise")} है।` }),
  },

  /* ---- expenses */
  "expense.pending": {
    en: (f) => ({ title: "Expense to approve", body: `${f.m("amountPaise")} to ${f.s("payee")} for ${f.s("category")}.` }),
    gu: (f) => ({ title: "ખર્ચ મંજૂર કરો", body: `${f.s("category")} માટે ${f.s("payee")} ને ${f.m("amountPaise")}.` }),
    hi: (f) => ({ title: "ख़र्च मंज़ूर करें", body: `${f.s("category")} के लिए ${f.s("payee")} को ${f.m("amountPaise")}।` }),
  },
  "expense.approved": {
    en: (f) => ({ title: "Expense approved", body: `${f.m("amountPaise")} to ${f.s("payee")} was approved.` }),
    gu: (f) => ({ title: "ખર્ચ મંજૂર થયો", body: `${f.s("payee")} ને ${f.m("amountPaise")} મંજૂર થયા.` }),
    hi: (f) => ({ title: "ख़र्च मंज़ूर हुआ", body: `${f.s("payee")} को ${f.m("amountPaise")} मंज़ूर हुए।` }),
  },
  "expense.rejected": {
    en: (f) => ({ title: "Expense not approved", body: `${f.m("amountPaise")} to ${f.s("payee")}${reason(f) ? `: ${reason(f)}` : ""}.` }),
    gu: (f) => ({ title: "ખર્ચ મંજૂર ન થયો", body: `${f.s("payee")} ને ${f.m("amountPaise")}${reason(f) ? `: ${reason(f)}` : ""}.` }),
    hi: (f) => ({ title: "ख़र्च मंज़ूर नहीं हुआ", body: `${f.s("payee")} को ${f.m("amountPaise")}${reason(f) ? `: ${reason(f)}` : ""}।` }),
  },

  /* ---- people */
  /* ---- meet-ups */
  "meeting.scheduled": {
    en: (f) => ({ title: `Mandal meeting · ${meetingDmy(f)}`, body: `The Mandal meets ${meetingWhen(f)}, at ${f.s("place")}.${alsoThatDay(f, "Also that day")}` }),
    gu: (f) => ({ title: `મંડળની મીટિંગ · તા. ${meetingDmy(f)}`, body: `${meetingWhen(f)} ના રોજ ${f.s("place")} માં મંડળ રાખેલ છે.${alsoThatDay(f, "એ દિવસે સાથે")}` }),
    hi: (f) => ({ title: `मंडल की मीटिंग · दिनांक ${meetingDmy(f)}`, body: `${meetingWhen(f)} को ${f.s("place")} में मंडल की मीटिंग रखी गई है।${alsoThatDay(f, "उस दिन साथ में")}` }),
  },
  "meeting.cancelled": {
    en: (f) => ({ title: "Mandal meeting cancelled", body: `The Mandal meeting ${meetingWhen(f)}, at ${f.s("place")}, is cancelled${reason(f) ? `: ${reason(f)}` : ""}.` }),
    gu: (f) => ({ title: "મંડળ રદ કરેલ છે", body: `${meetingWhen(f)} ના રોજ ${f.s("place")} માં રાખેલ મંડળ રદ કરેલ છે${reason(f) ? `: ${reason(f)}` : ""}.` }),
    hi: (f) => ({ title: "मंडल की मीटिंग रद्द", body: `${meetingWhen(f)} को ${f.s("place")} में रखी गई मंडल की मीटिंग रद्द कर दी गई है${reason(f) ? `: ${reason(f)}` : ""}।` }),
  },

  /* ---- member voting */
  "poll.new": {
    en: (f) => ({ title: "Your vote is needed", body: `${f.s("question")}\nVote by ${f.d("endsOn")}.` }),
    gu: (f) => ({ title: "તમારો મત આપો", body: `${f.s("question")}\n${f.d("endsOn")} સુધીમાં મત આપો.` }),
    hi: (f) => ({ title: "अपना वोट दें", body: `${f.s("question")}\n${f.d("endsOn")} तक वोट दें।` }),
  },
  "poll.remind": {
    en: (f) => ({ title: "You haven't voted yet", body: `${f.s("question")}\nVote by ${f.d("endsOn")}.` }),
    gu: (f) => ({ title: "તમારો મત હજી બાકી છે", body: `${f.s("question")}\n${f.d("endsOn")} સુધીમાં મત આપો.` }),
    hi: (f) => ({ title: "आपका वोट अभी बाकी है", body: `${f.s("question")}\n${f.d("endsOn")} तक वोट दें।` }),
  },
  "poll.result": {
    en: (f) => ({ title: "Voting result", body: `${f.s("question")}\n${!f.n("total") ? "Nobody voted." : f.n("yesNo") ? `Yes ${f.n("yes")}, No ${f.n("no")}.` : f.has("winner") ? `Most votes: ${f.s("winner")} (${f.n("votes")}).` : "It is a tie."}` }),
    gu: (f) => ({ title: "મતદાનનું પરિણામ", body: `${f.s("question")}\n${!f.n("total") ? "કોઈએ મત આપ્યો નથી." : f.n("yesNo") ? `હા ${f.n("yes")}, ના ${f.n("no")}.` : f.has("winner") ? `સૌથી વધુ મત: ${f.s("winner")} (${f.n("votes")}).` : "સરખા મત મળ્યા છે."}` }),
    hi: (f) => ({ title: "वोटिंग का नतीजा", body: `${f.s("question")}\n${!f.n("total") ? "किसी ने वोट नहीं दिया।" : f.n("yesNo") ? `हाँ ${f.n("yes")}, नहीं ${f.n("no")}।` : f.has("winner") ? `सबसे ज़्यादा वोट: ${f.s("winner")} (${f.n("votes")})।` : "बराबर वोट मिले हैं।"}` }),
  },

  "membership.request": {
    en: (f) => ({ title: "New join request", body: `${f.s("name")} wants to join. Approve or decline in Users & joining.` }),
    gu: (f) => ({ title: "જોડાવાની નવી વિનંતી", body: `${f.s("name")} જોડાવા માંગે છે. વપરાશકર્તાઓ અને જોડાણમાં મંજૂર કે નામંજૂર કરો.` }),
    hi: (f) => ({ title: "जुड़ने की नई माँग", body: `${f.s("name")} जुड़ना चाहते हैं। यूज़र और जुड़ाव में मंज़ूर या नामंज़ूर करें।` }),
  },
  "membership.approve": {
    en: () => ({ title: "Welcome to the Mandal", body: "Your request to join was approved. You can now see the Mandal's hisab." }),
    gu: () => ({ title: "મંડળમાં સ્વાગત છે", body: "તમારી જોડાવાની વિનંતી મંજૂર થઈ. હવે તમે મંડળનો હિસાબ જોઈ શકો છો." }),
    hi: () => ({ title: "मंडल में स्वागत है", body: "आपकी जुड़ने की माँग मंज़ूर हो गई। अब आप मंडल का हिसाब देख सकते हैं।" }),
  },
  "membership.reject": {
    en: () => ({ title: "Join request declined", body: "Your request to join wasn't approved. Ask the Mandal admin if you think this is a mistake." }),
    gu: () => ({ title: "જોડાવાની વિનંતી નામંજૂર", body: "તમારી જોડાવાની વિનંતી મંજૂર ન થઈ. ભૂલ લાગે તો મંડળના એડમિનને પૂછો." }),
    hi: () => ({ title: "जुड़ने की माँग नामंज़ूर", body: "आपकी जुड़ने की माँग मंज़ूर नहीं हुई। ग़लत लगे तो मंडल के एडमिन से पूछें।" }),
  },
  "organization.status": {
    en: (f) => ({ title: { active: "Mandal approved", suspended: "Mandal suspended", rejected: "Mandal not approved", closed: "Mandal closed", archived: "Mandal archived" }[f.s("status")] ?? `Mandal ${f.s("status")}`, body: `${{ active: "Your Mandal is approved and ready to use.", suspended: "Your Mandal has been suspended.", rejected: "Your Mandal wasn't approved.", closed: "Your Mandal is closed.", archived: "Your Mandal is archived — its history stays available to read." }[f.s("status")] ?? `Your Mandal is now ${f.s("status")}.`}${reason(f) ? ` ${reason(f)}` : ""}` }),
    gu: (f) => ({ title: { active: "મંડળ મંજૂર", suspended: "મંડળ સ્થગિત", rejected: "મંડળ મંજૂર ન થયું", closed: "મંડળ બંધ", archived: "મંડળ આર્કાઇવ થયું" }[f.s("status")] ?? `મંડળ ${f.s("status")}`, body: `${{ active: "તમારું મંડળ મંજૂર થયું અને વાપરવા તૈયાર છે.", suspended: "તમારું મંડળ સ્થગિત કરાયું છે.", rejected: "તમારું મંડળ મંજૂર ન થયું.", closed: "તમારું મંડળ બંધ થયું.", archived: "તમારું મંડળ આર્કાઇવ થયું — તેનો હિસાબ વાંચવા માટે ઉપલબ્ધ રહેશે." }[f.s("status")] ?? `તમારું મંડળ હવે ${f.s("status")} છે.`}${reason(f) ? ` ${reason(f)}` : ""}` }),
    hi: (f) => ({ title: { active: "मंडल मंज़ूर", suspended: "मंडल निलंबित", rejected: "मंडल मंज़ूर नहीं हुआ", closed: "मंडल बंद", archived: "मंडल आर्काइव हुआ" }[f.s("status")] ?? `मंडल ${f.s("status")}`, body: `${{ active: "आपका मंडल मंज़ूर हो गया और इस्तेमाल के लिए तैयार है।", suspended: "आपका मंडल निलंबित किया गया है।", rejected: "आपका मंडल मंज़ूर नहीं हुआ।", closed: "आपका मंडल बंद हो गया।", archived: "आपका मंडल आर्काइव हुआ — इसका हिसाब पढ़ने के लिए उपलब्ध रहेगा।" }[f.s("status")] ?? `आपका मंडल अब ${f.s("status")} है।`}${reason(f) ? ` ${reason(f)}` : ""}` }),
  },

  /* ---- platform admin */
  "platform.orgPending": {
    en: (f) => ({ title: "New Mandal to approve", body: `${f.s("name")}${f.has("city") ? `, ${f.s("city")}` : ""} — registered by ${f.s("creator")}. Tap to review and approve.` }),
    gu: (f) => ({ title: "મંજૂર કરવા નવું મંડળ", body: `${f.s("name")}${f.has("city") ? `, ${f.s("city")}` : ""} — ${f.s("creator")} એ નોંધાવ્યું. જોઈને મંજૂર કરવા ટૅપ કરો.` }),
    hi: (f) => ({ title: "मंज़ूरी के लिए नया मंडल", body: `${f.s("name")}${f.has("city") ? `, ${f.s("city")}` : ""} — ${f.s("creator")} ने रजिस्टर किया। देखकर मंज़ूर करने के लिए टैप करें।` }),
  },

  /* ---- closing the Mandal */
  "settlement.started": {
    en: (f) => ({ title: "The Mandal is closing", body: `Your final payout will be ${f.m("netPaise")}: savings ${f.m("savingsPaise")}${f.has("mandalSharePaise") ? ` + your share of the Mandal's money ${f.m("mandalSharePaise")}` : ""}${f.has("upadOwedPaise") ? ` − upad still owed ${f.m("upadOwedPaise")}` : ""}.` }),
    gu: (f) => ({ title: "મંડળ બંધ થઈ રહ્યું છે", body: `તમને છેલ્લે ${f.m("netPaise")} મળશે: બચત ${f.m("savingsPaise")}${f.has("mandalSharePaise") ? ` + મંડળના પૈસામાં તમારો ભાગ ${f.m("mandalSharePaise")}` : ""}${f.has("upadOwedPaise") ? ` − બાકી ઉપાડ ${f.m("upadOwedPaise")}` : ""}.` }),
    hi: (f) => ({ title: "मंडल बंद हो रहा है", body: `आपको आख़िर में ${f.m("netPaise")} मिलेंगे: बचत ${f.m("savingsPaise")}${f.has("mandalSharePaise") ? ` + मंडल के पैसे में आपका हिस्सा ${f.m("mandalSharePaise")}` : ""}${f.has("upadOwedPaise") ? ` − बाकी उपाड़ ${f.m("upadOwedPaise")}` : ""}।` }),
  },
  "settlement.paid": {
    en: (f) => ({ title: "Final payout paid", body: `${f.m("netPaise")} was paid to you${f.has("upadPaise") ? ` (after upad ${f.m("upadPaise")})` : ""}. Thank you for being part of the Mandal.` }),
    gu: (f) => ({ title: "છેલ્લી ચુકવણી થઈ", body: `તમને ${f.m("netPaise")} ચૂકવાયા${f.has("upadPaise") ? ` (ઉપાડ ${f.m("upadPaise")} બાદ)` : ""}. મંડળનો ભાગ બનવા બદલ આભાર.` }),
    hi: (f) => ({ title: "आख़िरी भुगतान हुआ", body: `आपको ${f.m("netPaise")} दिए गए${f.has("upadPaise") ? ` (उपाड़ ${f.m("upadPaise")} के बाद)` : ""}। मंडल का हिस्सा बनने के लिए धन्यवाद।` }),
  },
  "settlement.closed": {
    en: () => ({ title: "Mandal closed", body: "All payouts are done and the Mandal is closed. Its history stays available to read." }),
    gu: () => ({ title: "મંડળ બંધ થયું", body: "બધી ચુકવણી થઈ ગઈ અને મંડળ બંધ થયું. તેનો હિસાબ વાંચવા માટે ઉપલબ્ધ રહેશે." }),
    hi: () => ({ title: "मंडल बंद हुआ", body: "सारे भुगतान हो गए और मंडल बंद हो गया। इसका हिसाब पढ़ने के लिए उपलब्ध रहेगा।" }),
  },
} satisfies Record<string, Record<Lang, Tpl>>;

export type CopyKey = keyof typeof COPY;
export const COPY_KEYS = Object.keys(COPY) as CopyKey[];

/** The title and body of a notification in a language (English if the key is unknown). */
export function renderCopy(lang: Lang, c: NotificationCopy): Words {
  const t = (COPY as Record<string, Record<Lang, Tpl>>)[c.key];
  if (!t) return { title: c.key, body: "" };
  return (t[lang] ?? t.en)(fmt(lang, c.params));
}
