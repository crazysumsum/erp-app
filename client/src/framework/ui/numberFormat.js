// Pass the original decimal string to Intl so large SQL DECIMAL values stay exact.
const currencies = new Set(Intl.supportedValuesOf("currency"));
const decimalPattern = /^-?\d+(?:\.(\d+))?$/u;

function currencyPlaces(currencyCode) {
  if (!currencies.has(currencyCode)) return undefined;
  return new Intl.NumberFormat("zh-HK", { style: "currency", currency: currencyCode }).resolvedOptions().minimumFractionDigits;
}

// Keep the full line precision if rounding to the currency would change its value.
export function formatLineAmount(value, currencyCode) {
  const fraction = decimalPattern.exec(String(value ?? ""))?.[1] ?? "";
  const places = currencyPlaces(currencyCode) ?? fraction.length;
  return formatMoney(value, currencyCode, /[1-9]/u.test(fraction.slice(places)) ? fraction.length : places);
}

export function formatMoney(value, currencyCode, decimalPlaces) {
  const text = String(value ?? "");
  const match = decimalPattern.exec(text);
  if (!match) return text || "—";

  const places = decimalPlaces ?? currencyPlaces(currencyCode) ?? match[1]?.length ?? 0;
  return new Intl.NumberFormat("zh-HK", {
    minimumFractionDigits: places, maximumFractionDigits: places
  }).format(text);
}

export function formatQuantity(value) {
  const text = String(value ?? "");
  if (!decimalPattern.test(text) || !text.includes(".")) return text || "—";
  return text.replace(/0+$/u, "").replace(/\.$/u, "");
}
