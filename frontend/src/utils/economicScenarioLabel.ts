/**
 * Normalise les anciens libellés de scénarios économiques encore présents
 * dans des caches historiques produits avant le renommage v4.3.46.
 */
export function normalizeEconomicScenarioLabel(input: string | null | undefined): string {
  const value = (input ?? '').trim()
  if (!value) return '—'

  // L'ancien scénario « Guerre » est désormais nommé « Industrie commerciale ».
  if (/^Guerre(?:\s*\(.*\))?$/i.test(value)) {
    return 'Industrie commerciale (Industrie + Commerce)'
  }
  if (/^Complexe militaro-industriel$/i.test(value)) {
    return 'Industrie commerciale (Industrie + Commerce)'
  }

  // L'ancien qualificatif était ajouté en suffixe à deux scénarios fixes.
  return value
    .replace(/\s*\+\s*Complexe militaro-industriel/giu, '')
    .replace(/\s+Complexe militaro-industriel/giu, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\(\s*\)/g, '')
    .trim() || '—'
}
