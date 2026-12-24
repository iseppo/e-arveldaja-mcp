import { addUtcDays, toUtcDay } from "../date-utils.js";

/**
 * Days on which the ECB publishes no euro reference rate: weekends and the
 * TARGET closing days (1 January, Good Friday, Easter Monday, 1 May, 25 and 26
 * December; unchanged since 2002). Input is a valid YYYY-MM-DD.
 */
const FIXED_CLOSING_DAYS = new Set(["01-01", "05-01", "12-25", "12-26"]);

/** Easter Sunday of the Gregorian year (Meeus/Jones/Butcher). */
function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return addUtcDays(`${year}-0${Math.floor(n / 31)}-01`, n % 31);
}

function isTargetClosingDay(date: string): boolean {
  const weekday = new Date(toUtcDay(date)).getUTCDay();
  if (weekday === 0 || weekday === 6 || FIXED_CLOSING_DAYS.has(date.slice(5))) return true;
  const easter = easterSunday(Number(date.slice(0, 4)));
  return date === addUtcDays(easter, -2) || date === addUtcDays(easter, 1);
}

/** Whether `rateDate` is the day itself, or the last publication day before a run of closing days that ends on `date`. */
export function isRateDayFor(rateDate: string, date: string): boolean {
  let day = date;
  while (day > rateDate && isTargetClosingDay(day)) day = addUtcDays(day, -1);
  return day === rateDate;
}
