export const BUSINESS_TIME_ZONE = "Asia/Hong_Kong";

const options = { timeZone: BUSINESS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" };
const calendar = new Intl.DateTimeFormat("en-CA", options);
const clock = new Intl.DateTimeFormat("en-CA", {
  ...options, hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit"
});

export function businessDate(ms = Date.now()) {
  return Number.isFinite(ms) && !Number.isNaN(new Date(ms).getTime()) ? calendar.format(ms) : undefined;
}

function midnight(date, daysAhead) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const [year, month, day] = date.split("-").map(Number);
  const utc = Date.UTC(year, month - 1, day);
  if (new Date(utc).toISOString().slice(0, 10) !== date) return undefined;

  const target = Date.UTC(year, month - 1, day + daysAhead);
  let ms = target;
  // Recheck the offset at local midnight in case it differs from UTC midnight.
  for (let i = 0; i < 2; i++) {
    const p = Object.fromEntries(clock.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
    ms += target - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  }
  return ms;
}

export function dayStartMs(date) {
  return midnight(date, 0);
}

export function dayEndMs(date) {
  const next = midnight(date, 1);
  return next === undefined ? undefined : next - 1;
}
