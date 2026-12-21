import { describe, expect, test } from "bun:test";
import {
  DEMO_COPY,
  type DemoCopy,
  getDemoCopy,
  type SupportedLocale,
} from "../admin/admin-i18n.ts";

describe("demo-mode admin i18n", () => {
  const locales = Object.keys(DEMO_COPY) as SupportedLocale[];
  const enKeys = Object.keys(DEMO_COPY.en).sort();

  test("all locales have exact key parity and non-empty strings", () => {
    expect(locales.sort()).toEqual(["en", "ja", "zh-CN", "zh-TW"]);
    for (const loc of locales) {
      const copy = DEMO_COPY[loc];
      expect(Object.keys(copy).sort()).toEqual(enKeys);
      for (const [k, v] of Object.entries(copy)) {
        expect(typeof v).toBe("string");
        expect(v.trim().length, `${loc}.${k} should be non-empty`).toBeGreaterThan(0);
      }
    }
  });

  test("getDemoCopy resolves locale variants with en fallback", () => {
    expect(getDemoCopy("zh-TW")).toEqual(DEMO_COPY["zh-TW"]);
    expect(getDemoCopy("zh-HK")).toEqual(DEMO_COPY["zh-TW"]);
    expect(getDemoCopy("zh-CN")).toEqual(DEMO_COPY["zh-CN"]);
    expect(getDemoCopy("zh")).toEqual(DEMO_COPY["zh-CN"]);
    expect(getDemoCopy("ja-JP")).toEqual(DEMO_COPY.ja);
    expect(getDemoCopy("en-US")).toEqual(DEMO_COPY.en);
    expect(getDemoCopy("de")).toEqual(DEMO_COPY.en);

    // Compile-time enforcement: DemoCopy rejects missing or extra keys.
    if (false as boolean) {
      // @ts-expect-error missing required keys must fail typecheck
      const missing: DemoCopy = { title: "Demo" };
      const extra: DemoCopy = {
        ...DEMO_COPY.en,
        // @ts-expect-error excess key must fail typecheck
        extraKey: "nope",
      };
      void missing;
      void extra;
    }
  });
});
