/**
 * Génère des graduations numériques régulièrement espacées.
 * Le pas est choisi parmi une série de valeurs lisibles (1, 2, 5, 10, 20, 50…)
 * afin d'obtenir un nombre de repères proche de targetCount.
 */
export function getRegularTicks(
  values: number[],
  options: { targetCount?: number; integerOnly?: boolean } = {},
): number[] {
  const { targetCount = 9, integerOnly = false } = options
  const finiteValues = values.filter((value) => Number.isFinite(value))
  if (finiteValues.length === 0) return []

  const min = Math.min(...finiteValues)
  const max = Math.max(...finiteValues)
  const span = max - min
  if (span <= 0) return [integerOnly ? Math.round(min) : min]

  const rawStep = span / Math.max(1, targetCount - 1)
  const baseExponent = Math.floor(Math.log10(rawStep))
  const candidates = new Set<number>()

  for (let exponent = baseExponent - 2; exponent <= baseExponent + 3; exponent += 1) {
    const magnitude = 10 ** exponent
    for (const factor of [1, 2, 5]) {
      const step = factor * magnitude
      if (step > 0 && Number.isFinite(step) && (!integerOnly || step >= 1)) {
        candidates.add(integerOnly ? Math.round(step) : step)
      }
    }
  }

  let bestTicks: number[] = []
  let bestScore = Number.POSITIVE_INFINITY

  for (const step of candidates) {
    if (step <= 0) continue
    const firstIndex = Math.ceil(min / step - 1e-10)
    const lastIndex = Math.floor(max / step + 1e-10)
    const count = lastIndex - firstIndex + 1
    if (count <= 0 || count > 500) continue

    // On privilégie 6 à 10 repères, sans sacrifier l'espacement régulier.
    let score = Math.abs(count - targetCount)
    if (count < 6) score += (6 - count) * 1
    if (count > 12) score += (count - 12) * 0.6

    const ticks = Array.from({ length: count }, (_, index) => {
      const value = (firstIndex + index) * step
      const normalized = Number(value.toPrecision(12))
      return integerOnly ? Math.round(normalized) : normalized
    })

    if (
      score < bestScore ||
      (score === bestScore && ticks.length > bestTicks.length)
    ) {
      bestScore = score
      bestTicks = ticks
    }
  }

  if (bestTicks.length > 0) return bestTicks
  return [integerOnly ? Math.round(min) : min, integerOnly ? Math.round(max) : max]
}

export function getRegularCycleTicks(turns: number[]): number[] {
  return getRegularTicks(turns, { targetCount: 9, integerOnly: true })
}
