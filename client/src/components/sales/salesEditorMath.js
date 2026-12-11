export const validQuantity = value => typeof value === "string" && /^\d{1,14}(?:\.\d{1,6})?$/.test(value) && /[1-9]/.test(value);
export const validPrice = value => typeof value === "string" && /^\d{1,15}(?:\.\d{1,4})?$/.test(value);
function scaled(value,places) { const [whole,fraction=""]=value.split(".");return BigInt(whole)*10n**BigInt(places)+BigInt(fraction.padEnd(places,"0")); }
function validLine({ quantity, unitSellingPrice }) {
  return validQuantity(quantity) && validPrice(unitSellingPrice);
}

function lineAmountUnits({ quantity, unitSellingPrice }) {
  return (scaled(quantity, 6) * scaled(unitSellingPrice, 4) + 500000n) / 1000000n;
}

function formatAmountUnits(amount) {
  const digits = amount.toString().padStart(5, "0");
  return `${digits.slice(0, -4)}.${digits.slice(-4)}`;
}

export function previewLineAmount(line) {
  return validLine(line) ? formatAmountUnits(lineAmountUnits(line)) : "—";
}

export function previewTotal(lines) {
  if (!lines.length || !lines.every(validLine)) return "—";
  return formatAmountUnits(lines.reduce((total, line) => total + lineAmountUnits(line), 0n));
}
