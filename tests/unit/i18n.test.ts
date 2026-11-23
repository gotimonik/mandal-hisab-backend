import { describe, expect, it } from "vitest";
import { PHRASES } from "@/lib/i18n/phrases";
import { translateResult, translateText } from "@/lib/i18n/translate";

describe("API text translation", () => {
  it("keeps the same placeholders in every language", () => {
    const names = (s: string) => [...s.matchAll(/\{\*?([A-Za-z0-9_]+)\+?\}/g)].map((m) => m[1]).sort().join(",");
    for (const [en, gu, hi] of PHRASES) {
      expect(names(gu), en).toBe(names(en));
      expect(names(hi), en).toBe(names(en));
    }
  });

  it("translates fixed messages and leaves English alone", () => {
    expect(translateText("Session expired", "gu")).toBe("સત્ર પૂરું થયું. ફરી સાઇન ઇન કરો");
    expect(translateText("Session expired", "en")).toBe("Session expired");
    expect(translateText("Tent rent — Ramesh", "hi")).toBe("Tent rent — Ramesh");
  });

  it("fills in values, optional parts and nested phrases", () => {
    expect(translateText("Hapta from Ramesh (ref 123456789012)", "gu")).toBe("Ramesh તરફથી હપ્તો (રેફ 123456789012)");
    expect(translateText("Hapta from Ramesh", "hi")).toBe("Ramesh से हफ़्ता");
    expect(translateText("Reversal of T-5: Loan L-1 repayment (closure)", "hi")).toBe("T-5 उलटा: लोन L-1 चुकौती (बंद)");
    expect(translateText("Payment is already verified", "gu")).toBe("ચુકવણી પહેલેથી ખાતરી થયેલ છે");
  });

  it("translates every item of a blocker list", () => {
    const out = translateText("Finish these first: Payments waiting for verification; EMI loans still open", "gu");
    expect(out).toBe("પહેલાં આ પૂરું કરો: ખાતરી બાકી ચુકવણીઓ; EMI લોન હજુ ચાલુ છે");
  });

  it("walks a result but never touches codes or editable names", () => {
    const r = translateResult({ type: "hapta_collection", name: "Cash in hand", description: "Hapta — Nov 2026", periodLabel: "Nov 2026", blockers: ["The Mandal is being closed"] }, "hi");
    expect(r.type).toBe("hapta_collection");
    expect(r.name).toBe("Cash in hand");
    expect(r.description).not.toContain("Hapta");
    expect(r.periodLabel).not.toContain("Nov");
    expect(r.blockers[0]).toBe("मंडल बंद हो रहा है");
  });
});
