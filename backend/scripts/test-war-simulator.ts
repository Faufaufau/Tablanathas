import assert from 'node:assert/strict'
import { emptyWarBlazons, simulateWar, type WarBattleInput } from '../src/services/war-simulator.js'

function battle(battleNumber: number, attackerSoldiers = 1000, defenderSoldiers = 1000): WarBattleInput {
  return {
    battleNumber,
    attacker: { soldiers: attackerSoldiers, blazons: emptyWarBlazons() },
    defender: { soldiers: defenderSoldiers, blazons: emptyWarBlazons() },
  }
}

// Puissance et pertes sur deux bataillons qui n'ont pas de blasons opposés différents.
const powerBattle = battle(1, 2_000_000, 1_500_000)
powerBattle.attacker.blazons.attack = 2
powerBattle.defender.blazons.defense = 1
powerBattle.attacker.blazons.elimination = 3
powerBattle.defender.blazons.survival = 2
powerBattle.attacker.blazons.conquest = 2
powerBattle.defender.blazons.protection = 1
const powerResult = simulateWar([powerBattle]).battles[0]
assert.equal(powerResult.winnerSide, 'attacker')
assert.equal(powerResult.defender.losses, 525_000) // 35 % des 1,5 M défenseurs.
assert.equal(powerResult.attacker.losses, 400_000) // 20 % des 2 M attaquants.
assert.equal(powerResult.attacker.battalionEffects[0].conquestMultiplier, 1.20)
assert.equal(powerResult.attacker.conquestPoints, 2.4)
assert.equal(powerResult.scoreAfter.attacker, 6)

// Reproduction des valeurs de l'exemple de la feuille Guerre.
const spreadsheetExample = battle(1, 2_000_000, 1_500_000)
spreadsheetExample.attacker.blazons = { attack: 4, defense: 0, conquest: 5, protection: 0, elimination: 0, survival: 1 }
spreadsheetExample.defender.blazons = { attack: 0, defense: 5, conquest: 0, protection: 0, elimination: 3, survival: 1 }
const spreadsheetResult = simulateWar([spreadsheetExample]).battles[0]
assert.equal(spreadsheetResult.engineVersion, 3)
assert.equal(spreadsheetResult.attacker.power, 2_000_000)
assert.ok(Math.abs(spreadsheetResult.defender.power - 1_725_000) < 1e-8)
assert.equal(spreadsheetResult.attacker.losses, 1_100_000)
assert.equal(spreadsheetResult.defender.losses, 150_000)
assert.equal(spreadsheetResult.attacker.activeSoldiersAfter, 900_000)
assert.equal(spreadsheetResult.defender.activeSoldiersAfter, 1_350_000)
assert.equal(spreadsheetResult.attacker.battalionEffects[0].conquestMultiplier, 3)
assert.equal(spreadsheetResult.attacker.conquestPoints, 6)

// Les multiplicateurs de puissance sont calculés bataillon par bataillon.
const localPower = battle(1, 1_000_000, 1_000_000)
const localPowerSecond = battle(2, 500_000, 500_000)
localPower.attacker.blazons.attack = 6
localPowerSecond.attacker.blazons.attack = 0
localPower.defender.blazons.defense = 1
localPowerSecond.defender.blazons.defense = 1
const localPowerResult = simulateWar([localPower, localPowerSecond]).battles[1]
assert.equal(localPowerResult.attacker.battalionEffects[0].powerMultiplier, 2)
assert.equal(localPowerResult.attacker.battalionEffects[1].powerMultiplier, 1)
assert.equal(localPowerResult.attacker.battalionEffects[0].power, 1_600_000) // 800 000 survivants × 2.
assert.equal(localPowerResult.attacker.battalionEffects[1].power, 500_000)
assert.equal(localPowerResult.attacker.power, 2_100_000) // Somme des puissances individuelles, sans moyenne entre bataillons.

// Les points de conquête utilisent la moyenne pondérée des effets propres à chaque bataillon.
const conquestOne = battle(1, 1_000_000, 0)
conquestOne.attacker.blazons.conquest = 5
conquestOne.attacker.blazons.attack = 6
const conquestTwo = battle(2, 500_000, 1_500_000)
conquestTwo.attacker.blazons.conquest = 0
const conquestResult = simulateWar([conquestOne, conquestTwo]).battles[1]
const expectedWeightedConquest = (1_000_000 * 3 + 500_000 * 1) / 1_500_000
assert.ok(Math.abs(conquestResult.attacker.conquestPoints - 4 * expectedWeightedConquest) < 1e-8)
assert.ok(Math.abs(conquestResult.attacker.conquestPoints - conquestResult.attacker.battalionEffects.reduce((sum, item) => sum + item.conquestPoints, 0)) < 1e-8)

// Les protections sont également propres à chaque bataillon défensif et pondérées par ses survivants.
const protectionOne = battle(1, 0, 1_000_000)
protectionOne.defender.blazons.protection = 10
const protectionTwo = battle(2, 1_000_000, 500_000)
protectionTwo.attacker.blazons.conquest = 5
protectionTwo.attacker.blazons.attack = 6
protectionTwo.defender.blazons.protection = 0
const protectionResult = simulateWar([protectionOne, protectionTwo]).battles[1]
const expectedProtectedConquest = (1_000_000 * 0.4 + 500_000 * 3) / 1_500_000
assert.ok(Math.abs(protectionResult.attacker.conquestPoints - 4 * expectedProtectedConquest) < 1e-8)

// Élimination et Survie sont comparées au niveau du couple de bataillons.
const localEliminationOne = battle(1, 100_000, 100_000)
localEliminationOne.attacker.blazons.elimination = 3
localEliminationOne.defender.blazons.survival = 2
const localEliminationResult = simulateWar([localEliminationOne]).battles[0]
assert.equal(localEliminationResult.attacker.battalionEffects[0].eliminationDifference, 1)
assert.equal(localEliminationResult.attacker.battalionEffects[0].eliminationRate, 0.35)
assert.equal(localEliminationResult.defender.losses, 35_000)


// Les éliminations d'une cible sont une moyenne pondérée par les effectifs
// des bataillons attaquants, pas la somme de leurs taux respectifs.
const weightedEliminationOne = battle(1, 1_000, 0)
weightedEliminationOne.attacker.blazons.elimination = 3 // 85 % contre Survie 0.
const weightedEliminationTwo = battle(2, 3_000, 10_000)
weightedEliminationTwo.attacker.blazons.elimination = 0 // 20 % contre Survie 0.
const weightedEliminationResult = simulateWar([weightedEliminationOne, weightedEliminationTwo]).battles[1]
assert.equal(weightedEliminationResult.defender.losses, 3_625) // 25 % × 85 % + 75 % × 20 % = 36,25 %.

// Chaque bataillon cible est évalué séparément : sa propre Survie modifie
// le taux moyen reçu des bataillons attaquants.
const targetSpecificOne = battle(1, 1_000, 0)
targetSpecificOne.attacker.blazons.elimination = 3
targetSpecificOne.attacker.blazons.survival = 0
const targetSpecificTwo = battle(2, 1_000, 10_000)
targetSpecificTwo.attacker.blazons.elimination = 0
targetSpecificTwo.attacker.blazons.survival = 0
const targetSpecificThree = battle(3, 0, 10_000)
targetSpecificThree.defender.blazons.survival = 2
const targetSpecificResult = simulateWar([targetSpecificOne, targetSpecificTwo, targetSpecificThree]).battles[2]
const targetOneLosses = targetSpecificResult.defender.battalionEffects.find((item) => item.battleNumber === 2)?.lossesReceived ?? 0
const targetThreeLosses = targetSpecificResult.defender.battalionEffects.find((item) => item.battleNumber === 3)?.lossesReceived ?? 0
assert.ok(Math.abs(targetOneLosses - 2_493.75) < 1e-8) // (85 % + 20 %) / 2 × 4 750.
assert.ok(Math.abs(targetThreeLosses - 2_000) < 1e-8) // (35 % + 5 %) / 2 × 10 000.
assert.ok(Math.abs(targetSpecificResult.defender.losses - (targetOneLosses + targetThreeLosses)) < 1e-8)

// Deux bataillons avec 85 % d'élimination ne cumulent pas leurs taux à 170 %.
const nonStackingEliminationOne = battle(1, 10_000, 0)
nonStackingEliminationOne.attacker.blazons.elimination = 3
const nonStackingEliminationTwo = battle(2, 10_000, 100_000)
nonStackingEliminationTwo.attacker.blazons.elimination = 3
const nonStackingEliminationResult = simulateWar([nonStackingEliminationOne, nonStackingEliminationTwo]).battles[1]
assert.equal(nonStackingEliminationResult.defender.losses, 85_000)
assert.ok(nonStackingEliminationResult.defender.losses < 100_000)

// Chaque bataillon ne peut infliger au maximum que 10 fois son propre effectif.
const cappedOne = battle(1, 100_000, 5_000_000)
cappedOne.attacker.blazons.elimination = 3
const cappedTwo = battle(2, 100_000, 5_000_000)
cappedTwo.attacker.blazons.elimination = 3
const capResult = simulateWar([cappedOne, cappedTwo]).battles[1]
assert.ok(Math.abs(capResult.defender.losses - 1_800_000) < 1e-6) // 800 k + 1 M, plafonds calculés par bataillon.
assert.ok(Math.abs(capResult.attacker.battalionEffects[0].lossesInflicted - 800_000) < 1e-6)
assert.ok(Math.abs(capResult.attacker.battalionEffects[1].lossesInflicted - 1_000_000) < 1e-6)

// Un tour avec zéro soldat est autorisé ; le bataillon vide n'apporte ni puissance ni pertes.
const zeroSoldiers = battle(1, 0, 1000)
zeroSoldiers.attacker.blazons.attack = 99
zeroSoldiers.attacker.blazons.elimination = 99
const zeroResult = simulateWar([zeroSoldiers]).battles[0]
assert.equal(zeroResult.attacker.power, 0)
assert.equal(zeroResult.attacker.activeBattalions.length, 0)
assert.equal(zeroResult.winnerSide, 'defender')
assert.equal(zeroResult.defender.losses, 0)
assert.equal(zeroResult.attacker.losses, 0)

// Les pertes conservent les fractions prévues par les formules du tableur.
const fractionalLossesBattle = battle(1, 1_000, 1_003)
fractionalLossesBattle.attacker.blazons.elimination = 1
const fractionalLossesResult = simulateWar([fractionalLossesBattle]).battles[0]
assert.ok(Math.abs(fractionalLossesResult.defender.losses - 351.05) < 1e-8)

// En cas d'égalité parfaite de puissance, le défenseur remporte le tour.
const tieResult = simulateWar([battle(1)]).battles[0]
assert.equal(tieResult.winnerSide, 'defender')
assert.equal(tieResult.defenderWonTie, true)
const floatingTie = battle(1, 100, 110)
floatingTie.attacker.blazons.attack = 1
assert.equal(simulateWar([floatingTie]).battles[0].winnerSide, 'defender')
assert.equal(simulateWar([floatingTie]).battles[0].defenderWonTie, true)

// Les bataillons restent actifs quatre résolutions au maximum.
const durationBattles = Array.from({ length: 5 }, (_, index) => index % 2 === 0
  ? battle(index + 1, 20_000, 10_000)
  : battle(index + 1, 10_000, 20_000))
const durationResult = simulateWar(durationBattles)
assert.deepEqual(durationResult.battles[3].attacker.activeBattalions, [1, 2, 3, 4])
assert.deepEqual(durationResult.battles[4].attacker.activeBattalions, [2, 3, 4, 5])
assert.equal(durationResult.battles[3].attacker.survivorsByBattalion[0].expiresAfterBattle, 4)
assert.equal(durationResult.battles[3].attacker.demobilizedSoldiers, durationResult.battles[3].attacker.battalionEffects[0].soldiersAfter)
assert.equal(durationResult.battles[3].attacker.activeSoldiersAfter, durationResult.battles[3].attacker.battalionEffects.slice(1).reduce((sum, item) => sum + item.soldiersAfter, 0))

// Modifier les données d'un tour passé et relancer la simulation change les tours suivants.
const editableBattles = [
  battle(1, 1_000, 900),
  battle(2, 1_000, 1_000),
  battle(3, 1_000, 1_000),
]
const beforeEdit = simulateWar(editableBattles)
assert.equal(beforeEdit.battles[1].winnerSide, 'attacker')
editableBattles[0].attacker.soldiers = 0
const afterEdit = simulateWar(editableBattles)
assert.equal(afterEdit.battles[0].winnerSide, 'defender')
assert.equal(afterEdit.battles[1].winnerSide, 'defender')
assert.notEqual(afterEdit.battles[1].scoreAfter.attacker, beforeEdit.battles[1].scoreAfter.attacker)

// Quatre victoires consécutives terminent automatiquement la guerre.
const winStreakBattles = Array.from({ length: 4 }, (_, index) => {
  const entry = battle(index + 1, 10_000, 1)
  entry.attacker.blazons.attack = 6
  return entry
})
const streakResult = simulateWar(winStreakBattles)
assert.equal(streakResult.status, 'completed')
assert.equal(streakResult.winnerSide, 'attacker')
assert.equal(streakResult.endReason, 'win_streak')
assert.equal(streakResult.battles.length, 4)

console.log('Tests du simulateur de guerre réussis.')
