// Times as the wallet writes them: "14:32" within a day, and in full as
// @dusk-network/app-core writes them for every Dusk app, in English with the
// time zone they show in: "Mon 26 Oct 2026, 14:32 CET". The time of day is
// on the browser's language's clock and digits, with English words, as the
// web wallet writes it: "14:32" in Dutch or British English, "2:32 PM" in
// American English.

import { formatTime } from "@dusk-network/app-core/format";

export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// A language's clock: its hour cycle and digits, and whether its words are English.
function clockOf(language) {
  const resolved = new Intl.DateTimeFormat(language, { hour: "numeric" }).resolvedOptions();
  return {
    english: /^en(-|$)/i.test(resolved.locale),
    hourCycle: resolved.hourCycle ?? (resolved.hour12 ? "h12" : "h23"),
    numberingSystem: resolved.numberingSystem,
  };
}

const clockIn = (language, ms, seconds = false) => {
  const { english, hourCycle, numberingSystem } = clockOf(language);
  return new Intl.DateTimeFormat(english ? language : "en-US", {
    hour: hourCycle === "h23" || hourCycle === "h24" ? "2-digit" : "numeric",
    hourCycle,
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
    numberingSystem,
  }).format(new Date(ms));
};

/**
 * "14:32" or "2:32 PM", in the page's time zone and on the browser's
 * language's clock; with `seconds`, "14:32:07", for times a minute can't tell apart.
 * @param {number} ms
 * @param {{ seconds?: boolean }} [opts]
 */
export function clockText(ms, { seconds = false } = {}) {
  try {
    return clockIn(globalThis.navigator?.language || undefined, ms, seconds);
  } catch {
    // A language Intl doesn't know: its default's clock.
    return clockIn(undefined, ms, seconds);
  }
}

/**
 * The time zone a time shows in, by its short name: "CET", "EDT", "UTC", or
 * "GMT+5:30" where the zone has no other.
 * @param {number} ms
 * @returns {string}
 */
export function zoneText(ms) {
  // As a time in full writes it, so one screen's CET isn't another's MEZ.
  return dateText(ms).split(" ").at(-1) ?? "";
}

/** "14:32 CET": a time of day with its zone. */
export function zonedClockText(ms) {
  return `${clockText(ms)} ${zoneText(ms)}`.trim();
}

/** "Mon 26 Oct 2026, 14:32 CET": a time in full, in the page's time zone now. */
export function dateText(ms) {
  const language = globalThis.navigator?.language || undefined;
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  try {
    return formatTime(ms, { date: "full", locale: language, timeZone });
  } catch {
    // A language Intl doesn't know: its default's clock.
    return formatTime(ms, { date: "full", timeZone });
  }
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_MS = 24 * 60 * 60 * 1000;

const startOfDay = (ms) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

const daysAgo = (ms, now) => Math.round((startOfDay(now) - startOfDay(ms)) / DAY_MS);

function calendarDay(ms, now, weekday = true) {
  const d = new Date(ms);
  const year = d.getFullYear() === new Date(now).getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${weekday ? DAYS[d.getDay()] + " " : ""}${d.getDate()} ${MONTHS[d.getMonth()]}${year}`;
}

/**
 * A day group's title: "Today", "Yesterday", "Fri 24 Oct", or with its year
 * when it isn't this one, in the words a full date has (dateText).
 */
export function dayLabel(ms, now = Date.now()) {
  const days = daysAgo(ms, now);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return calendarDay(ms, now);
}

/** On which day and when, in a sentence, today's too: "on Mon 16 Nov at 14:32". */
export function onDayAtText(ms, now = Date.now()) {
  return `on ${calendarDay(ms, now)} at ${clockText(ms)}`;
}

/** When, in a sentence: "at 14:32", "yesterday at 14:32", "on Thu 5 Nov at 14:32". */
export function whenAtText(ms, now = Date.now(), { seconds = false } = {}) {
  const day = dayLabel(ms, now);
  const at = `at ${clockText(ms, { seconds })}`;
  return day === "Today" ? at : day === "Yesterday" ? `yesterday ${at}` : `on ${day} ${at}`;
}

/**
 * " Last read at 14:32.", for a note that figures may be out of date: when
 * they were read last, the oldest of them, where each one's is known; else "".
 * @param {...unknown} times - when each was read, in ms
 * @returns {string}
 */
export function lastReadText(...times) {
  const at = times.map(Number);
  return at.length && at.every((t) => Number.isFinite(t) && t > 0) ? ` Last read ${whenAtText(Math.min(...at))}.` : "";
}

/** When, on Home's short list: "Just now", "5 min ago", "14:32", "Yesterday", "24 Oct". */
export function recentText(ms, now = Date.now()) {
  const ago = now - ms;
  if (ago < 60_000) return "Just now";
  if (ago < 60 * 60_000) return `${Math.floor(ago / 60_000)} min ago`;
  const days = daysAgo(ms, now);
  if (days <= 0) return clockText(ms);
  if (days === 1) return "Yesterday";
  return calendarDay(ms, now, false);
}

/**
 * When, exactly and the same way on every row of a desktop page: "Today,
 * 14:32", "Yesterday, 09:05", "Fri 24 Oct, 14:32" (with its year when it
 * isn't this one); never "5 min ago".
 */
export function stampText(ms, now = Date.now()) {
  return `${dayLabel(ms, now)}, ${clockText(ms)}`;
}
