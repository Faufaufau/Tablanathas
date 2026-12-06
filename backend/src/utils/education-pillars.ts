export type RequestedPillarBonus = {
  key: string;
  cost: number;
  count: unknown;
};

/**
 * Adapte une sélection de bonus par défaut à la capacité réelle d'un pays.
 * Chaque bonus distinct est sélectionné au plus une fois. Les bonus les moins
 * coûteux sont servis en priorité lorsque la capacité ne permet pas tout le choix.
 */
export function fitDefaultPillarBonuses(
  capacity: number | null,
  requested: RequestedPillarBonus[],
): Record<string, number> {
  const selected: Record<string, number> = {};
  let remaining = capacity === null ? 0 : Math.max(0, Math.floor(capacity));

  for (const bonus of [...requested].sort((a, b) => a.cost - b.cost)) {
    if (!Number.isFinite(bonus.cost) || bonus.cost <= 0) {
      throw new Error(`Coût de pilier invalide pour le bonus ${bonus.key}.`);
    }
    const wantedValue = Number(bonus.count);
    const wanted = Number.isFinite(wantedValue) && wantedValue > 0 ? 1 : 0;
    const count = wanted && remaining >= bonus.cost ? 1 : 0;
    selected[bonus.key] = count;
    remaining -= count * bonus.cost;
  }

  return selected;
}

/** Convertit un taux d'éducation brut en nombre entier de piliers disponibles. */
export function educationPillarCapacity(
  rawRatio: unknown,
  percentage: unknown,
  totalPillars: number,
): number | null {
  if (!Number.isInteger(totalPillars) || totalPillars < 0) {
    throw new Error('Le nombre total de piliers doit être un entier positif ou nul.');
  }
  const ratio = rawRatio === null || rawRatio === undefined || rawRatio === ''
    ? Number.NaN
    : Number(rawRatio);
  const pct = percentage === null || percentage === undefined || percentage === ''
    ? Number.NaN
    : Number(percentage);
  const normalized = Number.isFinite(ratio) ? ratio : Number.isFinite(pct) ? pct / 100 : Number.NaN;
  if (!Number.isFinite(normalized) || normalized < 0) return null;
  return Math.round(Math.min(1, normalized) * totalPillars);
}
