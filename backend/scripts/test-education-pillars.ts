import assert from "node:assert/strict";
import { educationPillarCapacity, fitDefaultPillarBonuses } from "../src/utils/education-pillars.js";

const industryBonuses = [
  { key: "industry_i", cost: 1, count: 1 },
  { key: "industry_ii", cost: 2, count: 1 },
  { key: "industry_iii", cost: 3, count: 1 },
];

// Un bonus distinct ne peut être retenu qu'une seule fois. Avec 3 piliers,
// Industrie I + Industrie II sont cumulables ; Industrie III ne tient plus.
assert.deepEqual(fitDefaultPillarBonuses(3, industryBonuses), {
  industry_i: 1, industry_ii: 1, industry_iii: 0,
});

// Avec 7 piliers secondaires, les trois bonus différents sont cumulables.
assert.deepEqual(fitDefaultPillarBonuses(7, industryBonuses), {
  industry_i: 1, industry_ii: 1, industry_iii: 1,
});

// Une ancienne valeur supérieure à 1 est normalisée à une seule sélection.
assert.deepEqual(fitDefaultPillarBonuses(7, [
  { key: "industry_i", cost: 1, count: 4 },
]), { industry_i: 1 });

// Le coût reste pris en compte pour sélectionner les bonus par défaut.
assert.deepEqual(fitDefaultPillarBonuses(1, [
  { key: "commerce_i", cost: 1, count: 1 },
  { key: "commerce_ii", cost: 2, count: 1 },
]), { commerce_i: 1, commerce_ii: 0 });

// Si aucun bonus ne tient, il n'est pas appliqué.
assert.deepEqual(fitDefaultPillarBonuses(1, [
  { key: "commerce_ii", cost: 2, count: 1 },
]), { commerce_ii: 0 });

// Les valeurs nulles/inconnues n'attribuent aucun bonus.
assert.deepEqual(fitDefaultPillarBonuses(null, industryBonuses), {
  industry_i: 0, industry_ii: 0, industry_iii: 0,
});

// Les proportions API sont converties en nombres entiers de piliers.
assert.equal(educationPillarCapacity(0.33, null, 3), 1);
assert.equal(educationPillarCapacity(0.33, null, 7), 2);
assert.equal(educationPillarCapacity(null, 40, 9), 4);
assert.equal(educationPillarCapacity(null, null, 7), null);
assert.equal(educationPillarCapacity(1.2, null, 9), 9);

console.log("Piliers d'éducation validés : sélection unique de chaque bonus, cumul des bonus distincts, adaptation à la capacité et conversion des proportions API.");
