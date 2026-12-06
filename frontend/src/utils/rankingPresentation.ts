export function techSupRankingClass(value: string | number | null | undefined): string {
  const level = Number(value)
  if (!Number.isFinite(level) || level <= 10) return 'ranking-tier--default'
  if (level <= 25) return 'ranking-tier--green'
  if (level <= 50) return 'ranking-tier--yellow'
  if (level <= 100) return 'ranking-tier--red ranking-tier--bold'
  return 'ranking-tier--white ranking-tier--bold'
}

export function economicPotentialRankingClass(value: string | number | null | undefined): string {
  const potential = Number(value)
  if (!Number.isFinite(potential) || potential <= 10_000) return 'ranking-tier--default'
  if (potential <= 50_000) return 'ranking-tier--green'
  if (potential <= 250_000) return 'ranking-tier--yellow'
  if (potential <= 1_000_000) return 'ranking-tier--red ranking-tier--bold'
  return 'ranking-tier--white ranking-tier--bold'
}
