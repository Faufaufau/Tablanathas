type HappinessFlagProps = {
  happiness: string | number | null | undefined
  enabled?: boolean | null
  threshold?: string | number | null
}

export default function HappinessFlag({ happiness, enabled = true, threshold = 80 }: HappinessFlagProps) {
  if (enabled === false || happiness === null || happiness === undefined || happiness === '') return null
  const score = Number(happiness)
  const limit = Number(threshold ?? 80)
  if (!Number.isFinite(score) || !Number.isFinite(limit) || score >= limit) return null
  return <span className="happiness-flag" title={`Bonheur : ${score.toLocaleString('fr-FR')} · seuil : ${limit.toLocaleString('fr-FR')}`}>
    Bonheur faible
  </span>
}
