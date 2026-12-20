import { useEffect, useState } from "react";

const isDate = (date: Date) => !Number.isNaN(date.getTime());
const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

function formatters(timeZone: string, locale: string) {
  return {
    clock: new Intl.DateTimeFormat(locale, { timeZone, hour: "numeric", minute: "2-digit" }),
    full: new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "full", timeStyle: "short" }),
    fullDay: new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "full" }),
    shortDay: new Intl.DateTimeFormat(locale, { timeZone, day: "numeric", month: "short" }),
    shortDayYear: new Intl.DateTimeFormat(locale, { timeZone, day: "numeric", month: "short", year: "numeric" }),
  };
}

let { timeZone, locale } = new Intl.DateTimeFormat().resolvedOptions();
let local = formatters(timeZone, locale);

function refreshLocalFormats() {
  const settings = new Intl.DateTimeFormat().resolvedOptions();
  if (settings.timeZone !== timeZone || settings.locale !== locale) {
    ({ timeZone, locale } = settings);
    local = formatters(timeZone, locale);
  }
  return { timeZone, locale };
}

/** Refresh visible transcripts after travel or the local day rolls over. */
export function useLocalCalendar() {
  const [calendar, setCalendar] = useState(() => ({ ...refreshLocalFormats(), day: new Date().toDateString() }));
  useEffect(() => {
    let timer: number;
    const refresh = () => {
      const now = new Date();
      const settings = refreshLocalFormats();
      const day = now.toDateString();
      setCalendar((current) => current.timeZone === settings.timeZone && current.locale === settings.locale && current.day === day ? current : { ...settings, day });
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, midnight.getTime() - now.getTime());
    };
    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  // Changes with the time zone, the locale and the day, each of which relabels dates.
  return `${calendar.timeZone}\n${calendar.locale}\n${calendar.day}`;
}

/** The time of day in the browser's time zone and locale. */
export const clockTime = (date: Date) => local.clock.format(date);

/** The full date and time, for hover and long-press. */
export const fullTime = (date: Date) => local.full.format(date);

export const fullDay = (date: Date) => local.fullDay.format(date);

/** The day divider's text: Today, Yesterday, or the short date (with the year when it isn't this year). */
export function dayLabel(date: Date, now = new Date()) {
  if (sameDay(date, now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return "Yesterday";
  return (date.getFullYear() === now.getFullYear() ? local.shortDay : local.shortDayYear).format(date);
}

/** A message opens a new day when the one before it is from another local day, or there is none. */
export function startsDay(at: string, before?: string) {
  const date = new Date(at);
  if (!isDate(date)) return false;
  const previous = before ? new Date(before) : null;
  return !previous || !isDate(previous) || !sameDay(previous, date);
}
