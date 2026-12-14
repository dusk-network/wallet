import { afterEach, expect, it, vi } from "vitest";
import { dayLabel, recentText, whenAtText } from "./time.js";

afterEach(() => vi.unstubAllGlobals());

const at = (day, minute = 0) => new Date(2026, 0, day, 14, minute, 7).getTime();
it.each([
  [at(3, 32), "Today", "Just now", "at 14:32:07"],
  [at(3, 27), "Today", "5 min ago", "at 14:27:07"],
  [at(2), "Yesterday", "Yesterday", "yesterday at 14:00:07"],
  [at(1), "Thu 1 Jan", "1 Jan", "on Thu 1 Jan at 14:00:07"],
  [at(0), "Wed 31 Dec 2025", "31 Dec 2025", "on Wed 31 Dec 2025 at 14:00:07"],
])("uses local calendar days and the right clock precision for %s", (ms, label, recent, when) => {
  vi.stubGlobal("navigator", { language: "en-GB" });
  const now = at(3, 32);
  expect([dayLabel(ms, now), recentText(ms, now), whenAtText(ms, now, { seconds: true })]).toEqual([label, recent, when]);
});
