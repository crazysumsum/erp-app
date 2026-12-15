import { describe, expect, it } from "vitest";
import { businessDate, dayEndMs, dayStartMs } from "@/framework/time/businessDay.js";

describe("Hong Kong business day", () => {
  it("changes date at Hong Kong midnight and includes the last millisecond", () => {
    expect(businessDate(1797177599999)).toBe("2026-12-13");
    expect(businessDate(1797177600000)).toBe("2026-12-14");
    expect(dayStartMs("2026-12-14")).toBe(1797177600000);
    expect(dayEndMs("2026-12-14")).toBe(1797263999999);
  });

  it("ignores empty or invalid dates instead of rolling them forward", () => {
    for (const date of [undefined, null, "", "invalid", "2026-02-29", "2026-13-01"]) {
      expect(dayStartMs(date)).toBeUndefined();
      expect(dayEndMs(date)).toBeUndefined();
    }
    expect(businessDate(NaN)).toBeUndefined();
    expect(businessDate(null)).toBeUndefined();
    expect(businessDate(1e18)).toBeUndefined();
  });
});
