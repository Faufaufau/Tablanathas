export type ScheduleSlot = {
  key: string;
  localAt: string;
  date: string;
  time: string;
  phase: "start" | "end";
  scheduledFor: Date;
};

export const ANATHAS_TIME_SLOTS: Array<{ time: string; phase: ScheduleSlot["phase"] }> = [
  { time: "00:00", phase: "end" },
  { time: "05:05", phase: "start" },
  { time: "18:00", phase: "end" },
  { time: "20:05", phase: "start" },
];

function zonedParts(date: Date, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
}

function localDateTimeToUtc(date: string, time: string, timeZone: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const desired = Date.UTC(year, month - 1, day, hour, minute, 0);
  let candidate = desired;
  // Ajustement itératif : prend en compte automatiquement l'heure d'été / d'hiver.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const parts = zonedParts(new Date(candidate), timeZone);
    const represented = Date.UTC(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour), Number(parts.minute), Number(parts.second),
    );
    const delta = represented - desired;
    if (delta === 0) break;
    candidate -= delta;
  }
  return new Date(candidate);
}

export function dateKey(date: Date, timeZone: string): string {
  const parts = zonedParts(date, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function buildSlotsForDate(date: string, timeZone: string): ScheduleSlot[] {
  return ANATHAS_TIME_SLOTS.map(({ time, phase }) => ({
    key: `anathas:${date}:${time}`,
    localAt: `${date} ${time} ${timeZone}`,
    date,
    time,
    phase,
    scheduledFor: localDateTimeToUtc(date, time, timeZone),
  }));
}

/** Même calcul horaire partagé par le Worker (sans accès DB) et le service de capture. */
export function getCurrentDueSlotKey(now: Date, timeZone: string): string | null {
  const today = dateKey(now, timeZone);
  const dueSlot = buildSlotsForDate(today, timeZone)
    .filter((slot) => slot.scheduledFor.getTime() <= now.getTime())
    .sort((a, b) => a.scheduledFor.getTime() - b.scheduledFor.getTime())
    .at(-1);
  return dueSlot?.key ?? null;
}
