export type WarSide = 'attacker' | 'defender'

// Incrémenté lorsque les règles de calcul changent afin de recalculer les résultats stockés.
export const WAR_SIMULATION_ENGINE_VERSION = 3

export type WarBlazons = {
  attack: number
  defense: number
  conquest: number
  protection: number
  elimination: number
  survival: number
}

export type WarBattalionInput = {
  soldiers: number
  blazons: WarBlazons
}

export type WarBattleInput = {
  battleNumber: number
  attacker: WarBattalionInput
  defender: WarBattalionInput
}

type MutableBattalion = {
  battleNumber: number
  initialSoldiers: number
  remainingSoldiers: number
  remainingSoldiersBefore: number
  blazons: WarBlazons
}

export type WarBattalionEffect = {
  battleNumber: number
  initialSoldiers: number
  soldiersBefore: number
  soldiersAfter: number
  blazons: WarBlazons
  powerMultiplier: number
  power: number
  eliminationDifference: number
  eliminationRate: number
  lossesInflicted: number
  lossesReceived: number
  conquestMultiplier: number
  conquestPoints: number
  expiresAfterBattle: number
}

export type WarBattleSideResult = {
  newBattalionSoldiers: number
  activeBattalions: number[]
  activeSoldiersBefore: number
  power: number
  losses: number
  activeSoldiersAfter: number
  demobilizedSoldiers: number
  survivorsByBattalion: Array<{ battleNumber: number; soldiers: number; expiresAfterBattle: number }>
  conquestPoints: number
  battalionEffects: WarBattalionEffect[]
}

export type WarBattleResult = {
  engineVersion: number
  battleNumber: number
  pointsAtStake: number
  winnerSide: WarSide
  defenderWonTie: boolean
  attacker: WarBattleSideResult
  defender: WarBattleSideResult
  scoreAfter: { attacker: number; defender: number }
  conquestScoreAfter: { attacker: number; defender: number }
  consecutiveWins: number
  status: 'active' | 'completed'
  winnerAtEnd: WarSide | null
  endReason: 'score_gap' | 'win_streak' | 'battle_limit' | null
}

export type WarSimulationResult = {
  status: 'active' | 'completed'
  winnerSide: WarSide | null
  endReason: 'score_gap' | 'win_streak' | 'battle_limit' | null
  score: { attacker: number; defender: number }
  conquestScore: { attacker: number; defender: number }
  consecutiveWins: number
  nextBattleNumber: number
  battles: WarBattleResult[]
}

const TURN_POINTS = [2, 4, 9, 9, 6, 4, 2, 1]
const INITIAL_SCORE = 4
const ATTACK_POWER = [1.10, 1.23, 1.40, 1.63, 2.00, 2.50]
const DEFENSE_POWER = [1.15, 1.30, 1.50, 1.80, 2.20, 2.80]
const ELIMINATION_RATE = [0.20, 0.35, 0.55, 0.85]
const SURVIVAL_RATE = [0.20, 0.10, 0.05]
const CONQUEST_RATE = [1.00, 1.20, 1.40, 1.70, 2.10, 3.00]
const PROTECTION_RATE = [1.00, 0.85, 0.70, 0.55, 0.40]
const MAX_KILLS_PER_SOLDIER = 10

export function emptyWarBlazons(): WarBlazons {
  return { attack: 0, defense: 0, conquest: 0, protection: 0, elimination: 0, survival: 0 }
}

function totalSoldiers(battalions: MutableBattalion[]): number {
  return battalions.reduce((sum, battalion) => sum + battalion.remainingSoldiers, 0)
}

function positiveDifferenceMultiplier(difference: number, values: number[]): number {
  if (difference <= 0) return 1
  return values[Math.min(difference - 1, values.length - 1)]
}

// Les cellules « - » des derniers paliers ne définissent pas de nouveau taux :
// le dernier palier chiffré est conservé lorsque l'écart le dépasse.
function eliminationRate(difference: number): number {
  if (difference >= 0) return ELIMINATION_RATE[Math.min(difference, ELIMINATION_RATE.length - 1)]
  return SURVIVAL_RATE[Math.min(Math.abs(difference), SURVIVAL_RATE.length - 1)]
}

function conquestMultiplier(difference: number): number {
  if (difference >= 0) return CONQUEST_RATE[Math.min(difference, CONQUEST_RATE.length - 1)]
  return PROTECTION_RATE[Math.min(Math.abs(difference), PROTECTION_RATE.length - 1)]
}

type BattalionCombatStats = {
  powerMultiplier: number
  power: number
  eliminationDifference: number
  eliminationRate: number
  conquestMultiplier: number
}

function weightedAgainstOpponents(
  battalion: MutableBattalion,
  opponents: MutableBattalion[],
  getValue: (own: MutableBattalion, opponent: MutableBattalion) => number,
): number {
  const opponentSoldiers = totalSoldiers(opponents)
  if (opponentSoldiers <= 0) return 1
  return opponents.reduce((sum, opponent) => (
    sum + opponent.remainingSoldiers * getValue(battalion, opponent)
  ), 0) / opponentSoldiers
}

function weightedDifferenceAndRate(
  battalion: MutableBattalion,
  opponents: MutableBattalion[],
  ownKey: 'elimination',
  opponentKey: 'survival',
): { difference: number; rate: number } {
  const opponentSoldiers = totalSoldiers(opponents)
  if (opponentSoldiers <= 0) return { difference: 0, rate: 0 }
  let differenceSum = 0
  let rateSum = 0
  for (const opponent of opponents) {
    const difference = battalion.blazons[ownKey] - opponent.blazons[opponentKey]
    differenceSum += opponent.remainingSoldiers * difference
    rateSum += opponent.remainingSoldiers * eliminationRate(difference)
  }
  return {
    difference: differenceSum / opponentSoldiers,
    rate: rateSum / opponentSoldiers,
  }
}

function calculateBattalionStats(
  own: MutableBattalion[],
  opponents: MutableBattalion[],
  side: WarSide,
): Map<number, BattalionCombatStats> {
  const stats = new Map<number, BattalionCombatStats>()
  for (const battalion of own) {
    const opponentSoldiers = totalSoldiers(opponents)
    const power = opponentSoldiers > 0
      ? opponents.reduce((sum, enemy) => {
        const matchupMultiplier = side === 'attacker'
          ? positiveDifferenceMultiplier(battalion.blazons.attack - enemy.blazons.defense, ATTACK_POWER)
          : positiveDifferenceMultiplier(battalion.blazons.defense - enemy.blazons.attack, DEFENSE_POWER)
        // Ce bataillon produit sa propre part de puissance contre chaque
        // bataillon ennemi, pondérée par les effectifs de cette cible.
        return sum + battalion.remainingSoldiers * (enemy.remainingSoldiers / opponentSoldiers) * matchupMultiplier
      }, 0)
      : battalion.remainingSoldiers
    const powerMultiplier = battalion.remainingSoldiers > 0 ? power / battalion.remainingSoldiers : 1
    const conquestMultiplierValue = weightedAgainstOpponents(battalion, opponents, (unit, enemy) => (
      conquestMultiplier(unit.blazons.conquest - enemy.blazons.protection)
    ))
    const eliminationStats = weightedDifferenceAndRate(battalion, opponents, 'elimination', 'survival')
    stats.set(battalion.battleNumber, {
      powerMultiplier,
      power,
      eliminationDifference: eliminationStats.difference,
      eliminationRate: eliminationStats.rate,
      conquestMultiplier: conquestMultiplierValue,
    })
  }
  return stats
}

type DamageResult = {
  lossesByTarget: Map<number, number>
  killsBySource: Map<number, number>
}

/**
 * Chaque bataillon inflige ses propres dégâts aux bataillons ennemis :
 * son Élimination est comparée à la Survie de chaque cible. Le plafond de
 * 10 × soldats s'applique séparément à chaque bataillon qui inflige les pertes.
 * Les dégâts simultanés sont calculés avant toute mise à jour des survivants.
 */
function calculateDamage(sourceBattalions: MutableBattalion[], targetBattalions: MutableBattalion[]): DamageResult {
  const lossesByTarget = new Map<number, number>()
  const killsBySource = new Map<number, number>()
  const sourceTotalSoldiers = totalSoldiers(sourceBattalions)
  if (sourceTotalSoldiers <= 0 || targetBattalions.length === 0) {
    for (const target of targetBattalions) lossesByTarget.set(target.battleNumber, 0)
    return { lossesByTarget, killsBySource }
  }

  // Pour chaque bataillon cible, les taux de chaque bataillon attaquant sont
  // combinés en une moyenne pondérée par les soldats survivants de l'attaquant.
  // Les pertes ainsi obtenues sont propres à cette cible ; on les additionne
  // ensuite entre cibles, sans additionner directement les taux d'élimination.
  const contributionsByTarget = new Map<number, Map<number, number>>()
  const potentialKillsBySource = new Map<number, number>()

  for (const source of sourceBattalions) {
    if (source.remainingSoldiers <= 0) continue
    const sourceWeight = source.remainingSoldiers / sourceTotalSoldiers
    let sourcePotentialTotal = 0

    for (const target of targetBattalions) {
      if (target.remainingSoldiers <= 0) continue
      const potentialKills = target.remainingSoldiers
        * sourceWeight
        * eliminationRate(source.blazons.elimination - target.blazons.survival)
      const targetContributions = contributionsByTarget.get(target.battleNumber) ?? new Map<number, number>()
      targetContributions.set(source.battleNumber, potentialKills)
      contributionsByTarget.set(target.battleNumber, targetContributions)
      sourcePotentialTotal += potentialKills
    }

    potentialKillsBySource.set(source.battleNumber, sourcePotentialTotal)
  }

  // Le plafond de 10 × effectif s'applique individuellement à chaque
  // bataillon attaquant, sur l'ensemble des bataillons ennemis ciblés.
  const scaleBySource = new Map<number, number>()
  for (const source of sourceBattalions) {
    const potential = potentialKillsBySource.get(source.battleNumber) ?? 0
    const maximum = source.remainingSoldiers * MAX_KILLS_PER_SOLDIER
    scaleBySource.set(source.battleNumber, potential > maximum && potential > 0 ? maximum / potential : 1)
  }

  for (const target of targetBattalions) {
    const targetContributions = contributionsByTarget.get(target.battleNumber) ?? new Map<number, number>()
    const scaledContributions = [...targetContributions.entries()].map(([sourceNumber, potential]) => ({
      sourceNumber,
      kills: potential * (scaleBySource.get(sourceNumber) ?? 1),
    }))
    const potentialTargetLosses = scaledContributions.reduce((sum, item) => sum + item.kills, 0)
    const actualTargetLosses = Math.min(target.remainingSoldiers, potentialTargetLosses)
    const targetScale = potentialTargetLosses > 0 ? actualTargetLosses / potentialTargetLosses : 1
    lossesByTarget.set(target.battleNumber, actualTargetLosses)

    for (const item of scaledContributions) {
      const actualKills = item.kills * targetScale
      killsBySource.set(item.sourceNumber, (killsBySource.get(item.sourceNumber) ?? 0) + actualKills)
    }
  }

  return { lossesByTarget, killsBySource }
}

function applyDamage(battalions: MutableBattalion[], damage: DamageResult): void {
  for (const battalion of battalions) {
    const losses = damage.lossesByTarget.get(battalion.battleNumber) ?? 0
    battalion.remainingSoldiers = Math.max(0, battalion.remainingSoldiers - losses)
  }
}

function calculateArmyConquestPoints(
  battalions: MutableBattalion[],
  stats: Map<number, BattalionCombatStats>,
  pointsAtStake: number,
  won: boolean,
): number {
  if (!won) return 0
  const totalBefore = battalions.reduce((sum, battalion) => sum + battalion.remainingSoldiersBefore, 0)
  if (totalBefore <= 0) return 0
  // Les points sont calculés pour chaque bataillon avec son propre coefficient,
  // puis additionnés : aucun coefficient moyen n'est appliqué à toute l'armée.
  return battalions.reduce((sum, battalion) => {
    const multiplier = stats.get(battalion.battleNumber)?.conquestMultiplier ?? 1
    return sum + pointsAtStake * (battalion.remainingSoldiersBefore / totalBefore) * multiplier
  }, 0)
}

function makeSideResult(args: {
  newBattalion: MutableBattalion
  battleNumber: number
  active: MutableBattalion[]
  activeSoldiersBefore: number
  power: number
  losses: number
  activeSoldiersAfter: number
  conquestPoints: number
  stats: Map<number, BattalionCombatStats>
  incomingDamage: DamageResult
  outgoingDamage: DamageResult
  pointsAtStake: number
  won: boolean
}): WarBattleSideResult {
  const ownSoldiers = args.activeSoldiersBefore
  const battalionEffects = args.active.map((battalion) => {
    const stats = args.stats.get(battalion.battleNumber)
    const soldiersAfter = battalion.remainingSoldiers
    const conquestPoints = args.won && ownSoldiers > 0 && stats
      ? args.pointsAtStake * battalion.remainingSoldiersBefore / ownSoldiers * stats.conquestMultiplier
      : 0
    return {
      battleNumber: battalion.battleNumber,
      initialSoldiers: battalion.initialSoldiers,
      soldiersBefore: battalion.remainingSoldiersBefore,
      soldiersAfter,
      blazons: { ...battalion.blazons },
      powerMultiplier: stats?.powerMultiplier ?? 1,
      power: stats?.power ?? 0,
      eliminationDifference: stats?.eliminationDifference ?? 0,
      eliminationRate: stats?.eliminationRate ?? 0,
      lossesInflicted: args.outgoingDamage.killsBySource.get(battalion.battleNumber) ?? 0,
      lossesReceived: args.incomingDamage.lossesByTarget.get(battalion.battleNumber) ?? 0,
      conquestMultiplier: stats?.conquestMultiplier ?? 1,
      conquestPoints,
      expiresAfterBattle: battalion.battleNumber + 3,
    }
  })

  const demobilizedSoldiers = args.active
    .filter((battalion) => battalion.battleNumber + 3 === args.battleNumber)
    .reduce((sum, battalion) => sum + battalion.remainingSoldiers, 0)

  return {
    newBattalionSoldiers: args.newBattalion.initialSoldiers,
    activeBattalions: args.active.map((battalion) => battalion.battleNumber),
    activeSoldiersBefore: ownSoldiers,
    power: args.power,
    losses: args.losses,
    activeSoldiersAfter: args.activeSoldiersAfter,
    demobilizedSoldiers,
    survivorsByBattalion: args.active.map((battalion) => ({
      battleNumber: battalion.battleNumber,
      soldiers: battalion.remainingSoldiers,
      expiresAfterBattle: battalion.battleNumber + 3,
    })),
    conquestPoints: args.conquestPoints,
    battalionEffects,
  }
}

export function simulateWar(inputs: WarBattleInput[]): WarSimulationResult {
  const ordered = [...inputs].sort((a, b) => a.battleNumber - b.battleNumber)
  const attackerBattalions: MutableBattalion[] = []
  const defenderBattalions: MutableBattalion[] = []
  const battles: WarBattleResult[] = []
  const score = { attacker: INITIAL_SCORE, defender: INITIAL_SCORE }
  const conquestScore = { attacker: 0, defender: 0 }
  let previousWinner: WarSide | null = null
  let consecutiveWins = 0
  let status: 'active' | 'completed' = 'active'
  let winnerSide: WarSide | null = null
  let endReason: WarSimulationResult['endReason'] = null

  ordered.forEach((input, index) => {
    if (status === 'completed') return
    const expectedNumber = index + 1
    if (input.battleNumber !== expectedNumber) {
      throw new Error(`Les batailles doivent être numérotées sans interruption (tour attendu : ${expectedNumber}).`)
    }
    if (!Number.isSafeInteger(input.attacker.soldiers) || input.attacker.soldiers < 0
      || !Number.isSafeInteger(input.defender.soldiers) || input.defender.soldiers < 0) {
      throw new Error(`Les effectifs du tour ${input.battleNumber} doivent être des entiers positifs ou nuls.`)
    }

    const number = input.battleNumber
    const newAttacker: MutableBattalion = {
      battleNumber: number,
      initialSoldiers: input.attacker.soldiers,
      remainingSoldiers: input.attacker.soldiers,
      remainingSoldiersBefore: input.attacker.soldiers,
      blazons: { ...input.attacker.blazons },
    }
    const newDefender: MutableBattalion = {
      battleNumber: number,
      initialSoldiers: input.defender.soldiers,
      remainingSoldiers: input.defender.soldiers,
      remainingSoldiersBefore: input.defender.soldiers,
      blazons: { ...input.defender.blazons },
    }
    attackerBattalions.push(newAttacker)
    defenderBattalions.push(newDefender)

    const activeAttacker = attackerBattalions.filter((battalion) => number <= battalion.battleNumber + 3 && battalion.remainingSoldiers > 0)
    const activeDefender = defenderBattalions.filter((battalion) => number <= battalion.battleNumber + 3 && battalion.remainingSoldiers > 0)
    // Les effectifs et les effets sont figés au début du tour pour garantir
    // une résolution simultanée des pertes des deux camps.
    for (const battalion of [...activeAttacker, ...activeDefender]) {
      battalion.remainingSoldiersBefore = battalion.remainingSoldiers
    }
    const attackerSoldiers = totalSoldiers(activeAttacker)
    const defenderSoldiers = totalSoldiers(activeDefender)
    const attackerStats = calculateBattalionStats(activeAttacker, activeDefender, 'attacker')
    const defenderStats = calculateBattalionStats(activeDefender, activeAttacker, 'defender')
    const attackerPower = activeAttacker.reduce((sum, battalion) => sum + (attackerStats.get(battalion.battleNumber)?.power ?? 0), 0)
    const defenderPower = activeDefender.reduce((sum, battalion) => sum + (defenderStats.get(battalion.battleNumber)?.power ?? 0), 0)
    const tieTolerance = Math.max(1, Math.abs(attackerPower), Math.abs(defenderPower)) * Number.EPSILON * 4
    const defenderWonTie = Math.abs(defenderPower - attackerPower) <= tieTolerance
    const roundWinner: WarSide = defenderWonTie || defenderPower > attackerPower ? 'defender' : 'attacker'
    const pointsAtStake = TURN_POINTS[number - 1]

    const attackerDamage = calculateDamage(activeAttacker, activeDefender)
    const defenderDamage = calculateDamage(activeDefender, activeAttacker)
    applyDamage(activeAttacker, defenderDamage)
    applyDamage(activeDefender, attackerDamage)

    const attackerLosses = [...defenderDamage.lossesByTarget.values()].reduce((sum, value) => sum + value, 0)
    const defenderLosses = [...attackerDamage.lossesByTarget.values()].reduce((sum, value) => sum + value, 0)
    const attackerDemobilized = activeAttacker
      .filter((battalion) => battalion.battleNumber + 3 === number)
      .reduce((sum, battalion) => sum + battalion.remainingSoldiers, 0)
    const defenderDemobilized = activeDefender
      .filter((battalion) => battalion.battleNumber + 3 === number)
      .reduce((sum, battalion) => sum + battalion.remainingSoldiers, 0)
    const attackerSoldiersAfter = totalSoldiers(activeAttacker) - attackerDemobilized
    const defenderSoldiersAfter = totalSoldiers(activeDefender) - defenderDemobilized
    const attackerConquestPoints = calculateArmyConquestPoints(activeAttacker, attackerStats, pointsAtStake, roundWinner === 'attacker')
    const defenderConquestPoints = calculateArmyConquestPoints(activeDefender, defenderStats, pointsAtStake, roundWinner === 'defender')

    score[roundWinner] += pointsAtStake
    conquestScore.attacker += attackerConquestPoints
    conquestScore.defender += defenderConquestPoints
    consecutiveWins = previousWinner === roundWinner ? consecutiveWins + 1 : 1
    previousWinner = roundWinner

    let battleEndReason: WarSimulationResult['endReason'] = null
    const scoreGap = Math.abs(score.attacker - score.defender)
    if (consecutiveWins >= 4) {
      status = 'completed'
      winnerSide = roundWinner
      battleEndReason = 'win_streak'
    } else if (scoreGap >= 16) {
      status = 'completed'
      winnerSide = score.attacker > score.defender ? 'attacker' : 'defender'
      battleEndReason = 'score_gap'
    } else if (number === TURN_POINTS.length) {
      status = 'completed'
      winnerSide = score.attacker === score.defender
        ? null
        : score.attacker > score.defender ? 'attacker' : 'defender'
      battleEndReason = 'battle_limit'
    }
    if (battleEndReason) endReason = battleEndReason

    const attackerResult = makeSideResult({
      newBattalion: newAttacker,
      battleNumber: number,
      active: activeAttacker,
      activeSoldiersBefore: attackerSoldiers,
      power: attackerPower,
      losses: attackerLosses,
      activeSoldiersAfter: attackerSoldiersAfter,
      conquestPoints: attackerConquestPoints,
      stats: attackerStats,
      incomingDamage: defenderDamage,
      outgoingDamage: attackerDamage,
      pointsAtStake,
      won: roundWinner === 'attacker',
    })
    const defenderResult = makeSideResult({
      newBattalion: newDefender,
      battleNumber: number,
      active: activeDefender,
      activeSoldiersBefore: defenderSoldiers,
      power: defenderPower,
      losses: defenderLosses,
      activeSoldiersAfter: defenderSoldiersAfter,
      conquestPoints: defenderConquestPoints,
      stats: defenderStats,
      incomingDamage: attackerDamage,
      outgoingDamage: defenderDamage,
      pointsAtStake,
      won: roundWinner === 'defender',
    })

    battles.push({
      engineVersion: WAR_SIMULATION_ENGINE_VERSION,
      battleNumber: number,
      pointsAtStake,
      winnerSide: roundWinner,
      defenderWonTie,
      attacker: attackerResult,
      defender: defenderResult,
      scoreAfter: { ...score },
      conquestScoreAfter: { ...conquestScore },
      consecutiveWins,
      status,
      winnerAtEnd: status === 'completed' ? winnerSide : null,
      endReason: battleEndReason,
    })
  })

  const lastBattleNumber = battles[battles.length - 1]?.battleNumber ?? 0
  return {
    status,
    winnerSide,
    endReason,
    score,
    conquestScore,
    consecutiveWins,
    nextBattleNumber: lastBattleNumber + 1,
    battles,
  }
}
