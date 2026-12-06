import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { AlertTriangle, ArrowLeft, ChevronRight, Crosshair, Pencil, Plus, Shield, Swords, Trash2, Trophy, X } from 'lucide-react'
import {
  addWarBattle,
  createWar,
  deleteWar,
  deleteWarBattle,
  getWarCountries,
  getWarDetail,
  getWars,
  updateWarBattle,
  type WarBattalionInput,
  type WarBlazons,
  type WarCountry,
  type WarDetail,
  type WarListItem,
  type WarSide,
} from '../api/war'
import { formatNumber } from '../utils/numberFormat'
import ConfirmDialog from '../components/ConfirmDialog'

type PendingDeletion =
  | { kind: 'war'; war: WarListItem }
  | { kind: 'battle'; warId: string; warName: string; battleNumber: number }
  | null

const BLAZONS: Array<{ key: keyof WarBlazons; label: string; short: string }> = [
  { key: 'attack', label: 'Attaque', short: 'ATK' },
  { key: 'defense', label: 'Défense', short: 'DEF' },
  { key: 'conquest', label: 'Conquête', short: 'CONQ' },
  { key: 'protection', label: 'Protection', short: 'PROT' },
  { key: 'elimination', label: 'Élimination', short: 'ÉLIM' },
  { key: 'survival', label: 'Survie', short: 'SURV' },
]

function emptyBattalion(): WarBattalionInput {
  return {
    soldiers: 1,
    blazons: { attack: 0, defense: 0, conquest: 0, protection: 0, elimination: 0, survival: 0 },
  }
}

function formatPower(value: number): string {
  return formatNumber(value, { maximumFractionDigits: 0 })
}

function sideLabel(side: WarSide, attackerName: string, defenderName: string): string {
  return side === 'attacker' ? attackerName : defenderName
}

function normalizeBattalionForSide(input: WarBattalionInput, side: WarSide): WarBattalionInput {
  return {
    soldiers: input.soldiers,
    blazons: {
      ...input.blazons,
      ...(side === 'attacker' ? { defense: 0 } : { attack: 0 }),
    },
  }
}

function getEndReasonLabel(reason: WarDetail['end_reason']): string {
  if (reason === 'score_gap') return 'Écart de 16 points atteint'
  if (reason === 'win_streak') return 'Quatre victoires consécutives'
  if (reason === 'battle_limit') return 'Huit batailles résolues'
  return 'En cours'
}


type MobilizationAssessment = {
  exceeded: boolean
  requestedSoldiers: number
  activeSoldiers: number
  maxAdditionalSoldiers: number
  reserveCapacityMt: number
  productionMtPerTurn: number
  accumulatedProductionMt: number
  availableMaterialMt: number
  requiredMaterialMt: number
  divisor: number
}

function activeSoldiersBeforeBattle(war: WarDetail, battleNumber: number, side: WarSide): number | null {
  if (battleNumber <= 1) return 0
  const previousBattle = war.battles.find((battle) => battle.battle_number === battleNumber - 1)
  if (!previousBattle?.result) return null

  return previousBattle.result[side].survivorsByBattalion.reduce((total, battalion) => {
    // Les unités mortes (0 survivant) et les bataillons démobilisés avant ce
    // tour ne consomment plus de matériel militaire.
    if (battalion.soldiers <= 0 || battalion.expiresAfterBattle < battleNumber) return total
    return total + battalion.soldiers
  }, 0)
}

function assessMobilization(
  country: WarCountry | undefined,
  war: WarDetail,
  battleNumber: number,
  side: WarSide,
  requestedSoldiers: number,
): MobilizationAssessment | null {
  if (!country?.has_capacity_data) return null
  const reserveCapacityMt = Number(country.industrial_reserve_capacity_mt)
  const productionMtPerTurn = Number(country.industry_material_productivity)
  const divisor = Number(country.soldier_material_divisor)
  const activeSoldiers = activeSoldiersBeforeBattle(war, battleNumber, side)
  if (activeSoldiers === null || !Number.isFinite(reserveCapacityMt) || reserveCapacityMt < 0
    || !Number.isFinite(productionMtPerTurn) || productionMtPerTurn < 0
    || !Number.isFinite(divisor) || divisor <= 0) return null

  // La réserve théorique est disponible au premier tour. La production de
  // chaque tour déjà écoulé s'ajoute avant le tour courant.
  const elapsedTurns = Math.max(0, battleNumber - 1)
  const accumulatedProductionMt = productionMtPerTurn * elapsedTurns
  const availableMaterialMt = reserveCapacityMt + accumulatedProductionMt
  const activeMillions = activeSoldiers / 1_000_000
  // Inversion de la formule de coût marginal du tableur :
  // coût = diviseur × (nouveau_total^1,3 - total_déjà_engagé^1,3).
  const maximumTotalSoldiers = 1_000_000 * Math.pow(
    Math.max(availableMaterialMt / divisor + Math.pow(activeMillions, 1.3), 0),
    1 / 1.3,
  )
  const maxAdditionalSoldiers = Math.max(0, Math.floor(maximumTotalSoldiers - activeSoldiers))
  const requested = Math.max(0, Math.floor(Number.isFinite(requestedSoldiers) ? requestedSoldiers : 0))
  const requiredMaterialMt = divisor * (
    Math.pow((activeSoldiers + requested) / 1_000_000, 1.3) - Math.pow(activeMillions, 1.3)
  )

  return {
    exceeded: requested > maxAdditionalSoldiers,
    requestedSoldiers: requested,
    activeSoldiers,
    maxAdditionalSoldiers,
    reserveCapacityMt,
    productionMtPerTurn,
    accumulatedProductionMt,
    availableMaterialMt,
    requiredMaterialMt: Math.max(0, requiredMaterialMt),
    divisor,
  }
}

function MobilizationNotice({
  assessment,
  countryName,
  battleNumber,
}: {
  assessment: MobilizationAssessment | null
  countryName: string
  battleNumber: number
}) {
  if (!assessment?.exceeded) return null
  return (
    <div className="war-capacity-notice" role="status">
      <AlertTriangle size={17} aria-hidden="true" />
      <div>
        <strong>Capacité théorique dépassée</strong>
        <p>{countryName} ne peut théoriquement pas engager {formatNumber(assessment.requestedSoldiers)} soldats au tour {battleNumber} : cela dépasse ses capacités théoriques.</p>
        <small>
          Environ {formatNumber(assessment.maxAdditionalSoldiers)} soldats supplémentaires disponibles après prise en compte des {formatNumber(assessment.activeSoldiers)} soldats encore engagés.
          {' '}Réserve : {formatNumber(assessment.reserveCapacityMt, { maximumFractionDigits: 1 })} Mt · production cumulée : {formatNumber(assessment.accumulatedProductionMt, { maximumFractionDigits: 1 })} Mt.
        </small>
      </div>
    </div>
  )
}

function BattalionEditor({
  title,
  value,
  onChange,
  side,
  capacityAssessment,
  battleNumber,
}: {
  title: string
  value: WarBattalionInput
  onChange: (next: WarBattalionInput) => void
  side: WarSide
  capacityAssessment: MobilizationAssessment | null
  battleNumber: number
}) {
  function updateBlazon(key: keyof WarBlazons, raw: string) {
    const parsed = Number(raw)
    onChange({
      ...value,
      blazons: { ...value.blazons, [key]: Number.isFinite(parsed) ? Math.max(0, Math.min(2_147_483_647, Math.floor(parsed))) : 0 },
    })
  }

  return (
    <section className="war-battalion-editor">
      <header className="war-battalion-editor__header">
        <div><p className="eyebrow">NOUVEAU BATAILLON</p><h3>{title}</h3></div>
        <Shield size={20} />
      </header>
      <label className="form-field">
        Soldats engagés
        <input
          type="number"
          min="0"
          max="9007199254740991"
          step="1"
          value={value.soldiers}
          onChange={(event) => {
            const parsed = Number(event.target.value)
            onChange({ ...value, soldiers: Number.isFinite(parsed) ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsed))) : 0 })
          }}
          required
        />
      </label>
      <MobilizationNotice assessment={capacityAssessment} countryName={title} battleNumber={battleNumber} />
      <div className="war-blazon-grid">
        {BLAZONS.filter((blazon) => side === 'attacker' ? blazon.key !== 'defense' : blazon.key !== 'attack').map((blazon) => (
          <label className="form-field" key={blazon.key}>
            <span>{blazon.label}</span>
            <input
              type="number"
              min="0"
              max="2147483647"
              step="1"
              value={value.blazons[blazon.key]}
              onChange={(event) => updateBlazon(blazon.key, event.target.value)}
            />
          </label>
        ))}
      </div>
    </section>
  )
}

function BlazonSummary({ values, side }: { values: WarBlazons; side: WarSide }) {
  return (
    <div className="war-blazon-summary">
      {BLAZONS.filter((item) => side === 'attacker' ? item.key !== 'defense' : item.key !== 'attack').map((item) => (
        <span key={item.key} className={values[item.key] > 0 ? 'is-present' : ''}>
          <small>{item.short}</small><strong>{values[item.key]}</strong>
        </span>
      ))}
    </div>
  )
}

export default function WarPage({ scenarioId }: { scenarioId: string }) {
  const [countries, setCountries] = useState<WarCountry[]>([])
  const [wars, setWars] = useState<WarListItem[]>([])
  const [selectedWarId, setSelectedWarId] = useState('')
  const [selectedWar, setSelectedWar] = useState<WarDetail | null>(null)
  const [editingBattleNumber, setEditingBattleNumber] = useState<number | null>(null)
  const battleEditorRef = useRef<HTMLElement | null>(null)
  const [warName, setWarName] = useState('')
  const [attackerId, setAttackerId] = useState('')
  const [defenderId, setDefenderId] = useState('')
  const [attackerBattalion, setAttackerBattalion] = useState<WarBattalionInput>(emptyBattalion)
  const [defenderBattalion, setDefenderBattalion] = useState<WarBattalionInput>(emptyBattalion)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [deletingWarId, setDeletingWarId] = useState<string | null>(null)
  const [deletingBattleNumber, setDeletingBattleNumber] = useState<number | null>(null)
  const [pendingDeletion, setPendingDeletion] = useState<PendingDeletion>(null)
  const [deleteConfirmBusy, setDeleteConfirmBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useLayoutEffect(() => {
    if (editingBattleNumber === null) return

    // The editor is inserted above the battle history. Bring it into view so
    // editing an older battle is immediately visible even when the user has
    // clicked the button near the bottom of a long history.
    battleEditorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [editingBattleNumber])

  async function refreshWars() {
    const rows = await getWars(scenarioId)
    setWars(rows)
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setSelectedWarId('')
    setSelectedWar(null)
    setEditingBattleNumber(null)
    Promise.all([getWarCountries(scenarioId), getWars(scenarioId)])
      .then(([countryData, warRows]) => {
        if (cancelled) return
        setCountries(countryData.countries)
        setWars(warRows)
        setAttackerId((current) => countryData.countries.some((country) => String(country.player_id) === current)
          ? current : String(countryData.countries[0]?.player_id ?? ''))
        setDefenderId((current) => countryData.countries.some((country) => String(country.player_id) === current)
          ? current : String(countryData.countries[1]?.player_id ?? countryData.countries[0]?.player_id ?? ''))
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Impossible de charger les guerres.')
      })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [scenarioId])

  async function openWar(warId: string) {
    setError(null)
    setSelectedWarId(warId)
    setSelectedWar(null)
    setEditingBattleNumber(null)
    try {
      setSelectedWar(await getWarDetail(warId))
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Impossible de charger cette guerre.')
      setSelectedWarId('')
    }
  }

  async function handleCreateWar(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSaving(true)
    setError(null)
    try {
      const created = await createWar({
        scenario_id: scenarioId,
        war_name: warName.trim(),
        attacker_player_id: attackerId,
        defender_player_id: defenderId,
      })
      setWarName('')
      setSelectedWarId(created.war_id)
      setSelectedWar(created)
      await refreshWars()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Impossible de créer cette guerre.')
    } finally {
      setSaving(false)
    }
  }

  function requestDeleteWar(war: WarListItem) {
    setPendingDeletion({ kind: 'war', war })
  }

  function requestDeleteBattle(battle: WarDetail['battles'][number]) {
    if (!selectedWar) return
    setPendingDeletion({
      kind: 'battle',
      warId: selectedWar.war_id,
      warName: selectedWar.war_name,
      battleNumber: battle.battle_number,
    })
  }

  async function confirmPendingDeletion() {
    if (!pendingDeletion || deleteConfirmBusy) return
    setDeleteConfirmBusy(true)
    setError(null)
    try {
      if (pendingDeletion.kind === 'war') {
        const war = pendingDeletion.war
        setDeletingWarId(war.war_id)
        await deleteWar(war.war_id)
        setWars((current) => current.filter((item) => item.war_id !== war.war_id))
      } else {
        const { warId, battleNumber } = pendingDeletion
        setDeletingBattleNumber(battleNumber)
        const updated = await deleteWarBattle(warId, battleNumber)
        setSelectedWar(updated)
        setEditingBattleNumber(null)
        setAttackerBattalion(emptyBattalion())
        setDefenderBattalion(emptyBattalion())
        await refreshWars()
      }
      setPendingDeletion(null)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Impossible de supprimer cet élément.')
      setPendingDeletion(null)
    } finally {
      setDeletingWarId(null)
      setDeletingBattleNumber(null)
      setDeleteConfirmBusy(false)
    }
  }

  function beginEditBattle(battle: WarDetail['battles'][number]) {
    setEditingBattleNumber(battle.battle_number)
    setAttackerBattalion(normalizeBattalionForSide(battle.attacker, 'attacker'))
    setDefenderBattalion(normalizeBattalionForSide(battle.defender, 'defender'))
    setError(null)
  }

  function cancelEditBattle() {
    setEditingBattleNumber(null)
    setAttackerBattalion(emptyBattalion())
    setDefenderBattalion(emptyBattalion())
  }

  async function handleSaveBattle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedWar) return
    setSaving(true)
    setError(null)
    try {
      const input = {
        attacker: normalizeBattalionForSide(attackerBattalion, 'attacker'),
        defender: normalizeBattalionForSide(defenderBattalion, 'defender'),
      }
      const updated = editingBattleNumber === null
        ? await addWarBattle(selectedWar.war_id, input)
        : await updateWarBattle(selectedWar.war_id, editingBattleNumber, input)
      setSelectedWar(updated)
      setEditingBattleNumber(null)
      setAttackerBattalion(emptyBattalion())
      setDefenderBattalion(emptyBattalion())
      await refreshWars()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Impossible d’enregistrer cette bataille.')
    } finally {
      setSaving(false)
    }
  }

  const latestResult = [...(selectedWar?.battles ?? [])].reverse().find((battle) => battle.result)?.result ?? null
  const score = latestResult?.scoreAfter ?? { attacker: 4, defender: 4 }
  const conquestScore = latestResult?.conquestScoreAfter ?? { attacker: 0, defender: 0 }
  const nextBattleNumber = (selectedWar?.battles.length ?? 0) + 1
  const activeFormBattleNumber = editingBattleNumber ?? nextBattleNumber
  const attackerCountry = selectedWar
    ? countries.find((country) => String(country.player_id) === String(selectedWar.attacker_player_id))
    : undefined
  const defenderCountry = selectedWar
    ? countries.find((country) => String(country.player_id) === String(selectedWar.defender_player_id))
    : undefined
  const attackerCapacityAssessment = selectedWar
    ? assessMobilization(attackerCountry, selectedWar, activeFormBattleNumber, 'attacker', attackerBattalion.soldiers)
    : null
  const defenderCapacityAssessment = selectedWar
    ? assessMobilization(defenderCountry, selectedWar, activeFormBattleNumber, 'defender', defenderBattalion.soldiers)
    : null
  const countryCount = countries.length
  const sortedWars = wars

  if (loading) return <div className="page-content"><p className="page-message">Chargement des guerres…</p></div>

  return (
    <div className="page-content war-page">
      <ConfirmDialog
        open={pendingDeletion !== null}
        title={pendingDeletion?.kind === 'battle' ? `Supprimer la bataille ${pendingDeletion.battleNumber} et la suite ?` : 'Supprimer cette guerre ?'}
        message={pendingDeletion?.kind === 'battle'
          ? `La bataille ${pendingDeletion.battleNumber} et toutes les batailles suivantes de « ${pendingDeletion.warName} » seront définitivement supprimées. Les résultats conservés avant ce tour seront recalculés.`
          : pendingDeletion?.kind === 'war'
            ? `La guerre « ${pendingDeletion.war.war_name} » et toutes ses batailles seront définitivement supprimées. Cette action est irréversible.`
            : ''}
        confirmLabel="Supprimer définitivement"
        busy={deleteConfirmBusy}
        onCancel={() => { if (!deleteConfirmBusy) setPendingDeletion(null) }}
        onConfirm={confirmPendingDeletion}
      />
      {error && <p className="notice notice--error" role="alert">{error}</p>}

      {!selectedWarId && (
        <>
          <section className="panel">
            <div className="panel-header">
              <div><h2>Créer une guerre</h2><p>Choisis les deux pays qui s'affronteront.</p></div>
              <Swords size={22} />
            </div>
            {countryCount < 2 ? (
              <p className="war-empty-message">Il faut au moins deux pays enregistrés dans cette partie pour créer une guerre.</p>
            ) : (
              <form className="war-create-form" onSubmit={handleCreateWar}>
                <label className="form-field">
                  Nom de la guerre
                  <input value={warName} onChange={(event) => setWarName(event.target.value)} maxLength={100} placeholder="Ex. Guerre des frontières" required />
                </label>
                <div className="form-grid form-grid--two war-create-form__countries">
                  <label className="form-field">
                    Attaquant
                    <select value={attackerId} onChange={(event) => {
                      const next = event.target.value
                      setAttackerId(next)
                      if (next === defenderId) setDefenderId(countries.find((country) => String(country.player_id) !== next)?.player_id.toString() ?? '')
                    }} required>
                      {countries.map((country) => <option key={country.player_id} value={String(country.player_id)}>{country.player_name}</option>)}
                    </select>
                  </label>
                  <label className="form-field">
                    Défenseur
                    <select value={defenderId} onChange={(event) => setDefenderId(event.target.value)} required>
                      {countries.map((country) => <option key={country.player_id} value={String(country.player_id)} disabled={String(country.player_id) === attackerId}>{country.player_name}</option>)}
                    </select>
                  </label>
                </div>
                <div className="form-actions war-create-form__actions"><button className="primary-button" type="submit" disabled={saving || !attackerId || !defenderId || attackerId === defenderId}><Plus size={16} />Créer la guerre</button></div>
              </form>
            )}
          </section>

          <section className="panel">
            <div className="panel-header"><div><h2>Guerres enregistrées</h2><p>Les guerres sont privées à ton compte et propres à la partie sélectionnée.</p></div><span className="player-count">{formatNumber(wars.length)} guerre(s)</span></div>
            {sortedWars.length === 0 ? (
              <p className="war-empty-message">Aucune guerre n'a encore été créée.</p>
            ) : (
              <div className="war-list">
                {sortedWars.map((war) => (
                  <div className="war-list__item" key={war.war_id}>
                    <button className="war-list__open" type="button" onClick={() => void openWar(war.war_id)}>
                      <span className={`war-status-dot ${war.status}`} />
                      <span className="war-list__main"><strong>{war.war_name}</strong><small>{war.attacker_name} <span>contre</span> {war.defender_name}</small></span>
                      <span className="war-list__score"><strong>{war.attacker_score} – {war.defender_score}</strong><small>Conquête : {formatNumber(war.attacker_conquest_score, { maximumFractionDigits: 2 })} – {formatNumber(war.defender_conquest_score, { maximumFractionDigits: 2 })}</small><small>Tour {war.battle_count}/8</small></span>
                      <ChevronRight size={18} />
                    </button>
                    <button
                      type="button"
                      className="danger-button war-list__delete"
                      onClick={() => requestDeleteWar(war)}
                      disabled={deletingWarId === war.war_id}
                      aria-label={`Supprimer la guerre ${war.war_name}`}
                      title="Supprimer cette guerre"
                    >
                      <Trash2 size={16} />
                      <span>{deletingWarId === war.war_id ? 'Suppression…' : 'Supprimer'}</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {selectedWarId && selectedWar && (
        <>
          <div className="war-toolbar">
            <button type="button" className="secondary-button" onClick={() => { setSelectedWarId(''); setSelectedWar(null); setEditingBattleNumber(null); setError(null) }}><ArrowLeft size={16} />Toutes les guerres</button>
            <span className={`war-status-label ${selectedWar.status}`}>{selectedWar.status === 'active' ? 'Guerre en cours' : 'Guerre terminée'}</span>
          </div>

          <section className="panel war-overview">
            <div className="panel-header"><div><p className="eyebrow">SIMULATION STRATÉGIQUE</p><h2>{selectedWar.war_name}</h2><p>{selectedWar.attacker_name} attaque {selectedWar.defender_name}.</p></div><Swords size={25} /></div>
            <div className="war-score-grid">
              <div className="war-score-card"><span>{selectedWar.attacker_name}</span><strong>{formatNumber(score.attacker)}</strong><small>{formatNumber(conquestScore.attacker, { maximumFractionDigits: 2 })} points de conquête</small></div>
              <div className="war-score-card war-score-card--defender"><span>{selectedWar.defender_name}</span><strong>{formatNumber(score.defender)}</strong><small>{formatNumber(conquestScore.defender, { maximumFractionDigits: 2 })} points de conquête</small></div>
            </div>
            {selectedWar.status === 'completed' && (
              <div className="war-finish-notice">
                <Trophy size={19} />
                <div><strong>{selectedWar.winner_side ? `${sideLabel(selectedWar.winner_side, selectedWar.attacker_name, selectedWar.defender_name)} remporte la guerre` : 'La guerre se termine à égalité'}</strong><small>{getEndReasonLabel(selectedWar.end_reason)}</small></div>
              </div>
            )}
          </section>

          {(editingBattleNumber !== null || (selectedWar.status === 'active' && nextBattleNumber <= 8)) && (
            <section ref={battleEditorRef} className="panel war-battle-editor-panel" id="war-battle-editor">
              <div className="panel-header">
                <div>
                  <h2>{editingBattleNumber !== null ? `Modifier la bataille ${editingBattleNumber}` : `Configurer la bataille ${nextBattleNumber}`}</h2>
                  <p>{editingBattleNumber !== null
                    ? 'La modification recalcule automatiquement cette bataille et toutes les suivantes, y compris le score et les survivants.'
                    : `${[2, 4, 9, 9, 6, 4, 2, 1][nextBattleNumber - 1]} points au score sont en jeu. Les bataillons des trois tours précédents restent actifs.`}</p>
                </div>
                <Crosshair size={22} />
              </div>
              <form onSubmit={handleSaveBattle}>
                <div className="war-battalions-grid">
                  <BattalionEditor side="attacker" title={selectedWar.attacker_name} value={attackerBattalion} onChange={setAttackerBattalion} capacityAssessment={attackerCapacityAssessment} battleNumber={activeFormBattleNumber} />
                  <BattalionEditor side="defender" title={selectedWar.defender_name} value={defenderBattalion} onChange={setDefenderBattalion} capacityAssessment={defenderCapacityAssessment} battleNumber={activeFormBattleNumber} />
                </div>
                <div className="form-actions">
                  <button type="submit" className="primary-button" disabled={saving}>
                    {saving ? 'Recalcul…' : editingBattleNumber !== null ? `Enregistrer et recalculer depuis le tour ${editingBattleNumber}` : `Engager les bataillons et résoudre la bataille ${nextBattleNumber}`}
                  </button>
                  {editingBattleNumber !== null && <button type="button" className="secondary-button" onClick={cancelEditBattle} disabled={saving}><X size={16} />Annuler</button>}
                </div>
              </form>
            </section>
          )}

          <section className="panel">
            <div className="panel-header"><div><h2>Historique des batailles</h2><p>Chaque bataillon contribue pendant son tour et les trois tours suivants. Tu peux modifier une bataille passée pour recalculer la suite.</p></div><span className="player-count">{selectedWar.battles.length}/8</span></div>
            {selectedWar.battles.length === 0 ? (
              <p className="war-empty-message">Aucune bataille résolue. Configure les deux premiers bataillons pour lancer la guerre.</p>
            ) : (
              <div className="war-battle-history">
                {selectedWar.battles.map((battle) => {
                  const result = battle.result
                  if (!result) return (
                    <article className={`war-battle-card${editingBattleNumber === battle.battle_number ? ' is-editing' : ''}`} key={battle.battle_id}>
                      <header className="war-battle-card__header">
                        <div><p className="eyebrow">BATAILLE {battle.battle_number}</p><h3>Tour non résolu</h3></div>
                        <div className="war-battle-card__actions">
                          <button type="button" className="secondary-button" onClick={() => beginEditBattle(battle)}><Pencil size={15} />Modifier</button>
                          <button
                            type="button"
                            className="danger-button war-delete-icon-button"
                            onClick={() => requestDeleteBattle(battle)}
                            disabled={deletingBattleNumber === battle.battle_number}
                            aria-label={`Supprimer la bataille ${battle.battle_number} et toutes celles qui suivent`}
                            title="Supprimer cette bataille et la suite"
                          ><Trash2 size={15} /></button>
                        </div>
                      </header>
                      <MobilizationNotice
                        assessment={assessMobilization(attackerCountry, selectedWar, battle.battle_number, 'attacker', battle.attacker.soldiers)}
                        countryName={selectedWar.attacker_name}
                        battleNumber={battle.battle_number}
                      />
                      <MobilizationNotice
                        assessment={assessMobilization(defenderCountry, selectedWar, battle.battle_number, 'defender', battle.defender.soldiers)}
                        countryName={selectedWar.defender_name}
                        battleNumber={battle.battle_number}
                      />
                      <p className="war-empty-message">La guerre s'est terminée avant ce tour. Modifie cette bataille ou un tour précédent pour recalculer son issue.</p>
                    </article>
                  )
                  const attackerWon = result.winnerSide === 'attacker'
                  const winnerName = sideLabel(result.winnerSide, selectedWar.attacker_name, selectedWar.defender_name)
                  const hasAttackerDemobilization = (result.attacker.demobilizedSoldiers ?? 0) > 0
                  const hasDefenderDemobilization = (result.defender.demobilizedSoldiers ?? 0) > 0
                  return (
                    <article className={`war-battle-card${editingBattleNumber === battle.battle_number ? ' is-editing' : ''}`} key={battle.battle_id}>
                      <header className="war-battle-card__header">
                        <div><p className="eyebrow">BATAILLE {battle.battle_number} · {result.pointsAtStake} POINTS</p><h3>{winnerName} l'emporte</h3></div>
                        <div className="war-battle-card__actions">
                          {result.defenderWonTie && <span className="war-tie-badge">Égalité de puissance · défenseur</span>}
                          <button type="button" className="secondary-button" onClick={() => beginEditBattle(battle)}><Pencil size={15} />Modifier</button>
                          <button
                            type="button"
                            className="danger-button war-delete-icon-button"
                            onClick={() => requestDeleteBattle(battle)}
                            disabled={deletingBattleNumber === battle.battle_number}
                            aria-label={`Supprimer la bataille ${battle.battle_number} et toutes celles qui suivent`}
                            title="Supprimer cette bataille et la suite"
                          ><Trash2 size={15} /></button>
                        </div>
                      </header>
                      <MobilizationNotice
                        assessment={assessMobilization(attackerCountry, selectedWar, battle.battle_number, 'attacker', battle.attacker.soldiers)}
                        countryName={selectedWar.attacker_name}
                        battleNumber={battle.battle_number}
                      />
                      <MobilizationNotice
                        assessment={assessMobilization(defenderCountry, selectedWar, battle.battle_number, 'defender', battle.defender.soldiers)}
                        countryName={selectedWar.defender_name}
                        battleNumber={battle.battle_number}
                      />
                      <div className="war-battle-card__result">
                      <div className="war-battle-powers">
                        <div className={attackerWon ? 'winner' : ''}>
                          <small>{selectedWar.attacker_name}</small>
                          <strong>{formatNumber(result.attacker.activeSoldiersBefore, { maximumFractionDigits: 2 })} soldats</strong>
                          <span>Puissance : {formatPower(result.attacker.power)}</span>
                        </div>
                        <div className="war-vs">VS</div>
                        <div className={!attackerWon ? 'winner' : ''}>
                          <small>{selectedWar.defender_name}</small>
                          <strong>{formatNumber(result.defender.activeSoldiersBefore, { maximumFractionDigits: 2 })} soldats</strong>
                          <span>Puissance : {formatPower(result.defender.power)}</span>
                        </div>
                      </div>
                      <div className="war-battle-details-grid">
                        <div><small>Pertes {selectedWar.attacker_name}</small><strong>{formatNumber(result.attacker.losses, { maximumFractionDigits: 2 })}</strong><span>{formatNumber(result.attacker.activeSoldiersAfter, { maximumFractionDigits: 2 })} survivants actifs</span></div>
                        <div><small>Pertes {selectedWar.defender_name}</small><strong>{formatNumber(result.defender.losses, { maximumFractionDigits: 2 })}</strong><span>{formatNumber(result.defender.activeSoldiersAfter, { maximumFractionDigits: 2 })} survivants actifs</span></div>
                        <div><small>Points de conquête attribués</small><strong>{formatNumber(result.attacker.conquestPoints + result.defender.conquestPoints, { maximumFractionDigits: 2 })}</strong><span>Attribués au vainqueur</span></div>
                      </div>
                      {(hasAttackerDemobilization || hasDefenderDemobilization) && (
                        <div className="war-battle-demobilization">
                          {hasAttackerDemobilization && <span>{formatNumber(result.attacker.demobilizedSoldiers ?? 0, { maximumFractionDigits: 2 })} soldats de {selectedWar.attacker_name} démobilisés.</span>}
                          {hasDefenderDemobilization && <span>{formatNumber(result.defender.demobilizedSoldiers ?? 0, { maximumFractionDigits: 2 })} soldats de {selectedWar.defender_name} démobilisés.</span>}
                        </div>
                      )}
                      </div>
                      <details className="war-battle-card__more">
                        <summary>Détail des bataillons et de leurs blasons</summary>
                        <div className="war-battle-side-details">
                          {[
                            { label: selectedWar.attacker_name, warSide: 'attacker' as WarSide, result: result.attacker },
                            { label: selectedWar.defender_name, warSide: 'defender' as WarSide, result: result.defender },
                          ].map(({ label, warSide, result: side }) => (
                            <section className="war-battle-side-column" key={label}>
                              <h4>{label}</h4>
                              <p>{side.activeBattalions.length} bataillon(s) encore actif(s) au début de la résolution.</p>
                              {side.battalionEffects?.length ? (
                                <div className="war-battalion-detail-list">
                                  {side.battalionEffects.map((item) => (
                                    <article className="war-battalion-detail-card" key={item.battleNumber}>
                                      <header className="war-battalion-detail-card__header">
                                        <strong>Bataillon du tour {item.battleNumber}</strong>
                                        <span>Expire après le tour {item.expiresAfterBattle}</span>
                                      </header>
                                      <div className="war-battalion-detail-card__stats">
                                        <div><small>Soldats avant</small><strong>{formatNumber(item.soldiersBefore, { maximumFractionDigits: 2 })}</strong></div>
                                        <div><small>Soldats après</small><strong>{formatNumber(item.soldiersAfter, { maximumFractionDigits: 2 })}</strong></div>
                                        <div><small>Puissance apportée</small><strong>{formatPower(item.power)}</strong></div>
                                        <div><small>Coefficient de conquête</small><strong>×{formatNumber(item.conquestMultiplier, { maximumFractionDigits: 2 })}</strong></div>
                                        <div><small>Pertes infligées / subies</small><strong>{formatNumber(item.lossesInflicted, { maximumFractionDigits: 2 })} / {formatNumber(item.lossesReceived, { maximumFractionDigits: 2 })}</strong></div>
                                      </div>
                                      <BlazonSummary values={item.blazons} side={warSide} />
                                    </article>
                                  ))}
                                </div>
                              ) : (
                                <p className="war-battalion-editor__hint">Ce résultat provient d'une ancienne simulation. Modifie cette bataille ou un tour antérieur pour recalculer les effets par bataillon.</p>
                              )}
                            </section>
                          ))}
                        </div>
                      </details>
                      <footer className="war-battle-card__footer"><span>Score : {result.scoreAfter.attacker} – {result.scoreAfter.defender}</span><span>Conquête : {formatNumber(result.conquestScoreAfter.attacker, { maximumFractionDigits: 2 })} – {formatNumber(result.conquestScoreAfter.defender, { maximumFractionDigits: 2 })}</span></footer>
                    </article>
                  )
                })}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}
