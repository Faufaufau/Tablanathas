import assert from "node:assert/strict";

// Le service importe la configuration de l'application ; ces valeurs de test
// permettent d'exécuter ce test sans dépendre d'un fichier .env local.
process.env.NODE_ENV = "test";
process.env.SESSION_SECRET = "tablanathas-ultimate-wonders-test-secret";
process.env.WEB_ORIGIN = "http://localhost:5173";
process.env.DATABASE_URL = "postgresql://tablanathas_test:tablanathas_test@127.0.0.1:5432/tablanathas_test";

const { wonderMultipliers } = await import("../src/services/anathas.service.js");

// An Ultime Merveille inherits both the ordinary and great wonder bonuses.
assert.deepEqual(wonderMultipliers("x#"), {
  gmsMultiplier: "0.6",
  scienceWonderMultiplier: "1.15",
  gmhMultiplier: "1",
  economicWonderMultiplier: "1",
  researchFundingMultiplier: "1",
});
assert.deepEqual(wonderMultipliers("e#"), {
  gmsMultiplier: "1",
  scienceWonderMultiplier: "1",
  gmhMultiplier: "1",
  economicWonderMultiplier: "1.3",
  researchFundingMultiplier: "1",
});
assert.deepEqual(wonderMultipliers("h#"), {
  gmsMultiplier: "1",
  scienceWonderMultiplier: "1",
  gmhMultiplier: "1.5",
  economicWonderMultiplier: "1",
  researchFundingMultiplier: "1",
});

// Other ultimate categories have no additional multiplier in the app.
for (const type of ["c#", "g#", "d#"]) {
  assert.deepEqual(wonderMultipliers(type), {
    gmsMultiplier: "1",
    scienceWonderMultiplier: "1",
    gmhMultiplier: "1",
    economicWonderMultiplier: "1",
    researchFundingMultiplier: "1",
  });
}

// Existing suffixes keep their previous behavior.
assert.equal(wonderMultipliers("x+").scienceWonderMultiplier, "1.15");
assert.equal(wonderMultipliers("x*").gmsMultiplier, "0.6");
assert.equal(wonderMultipliers("e+").economicWonderMultiplier, "1.3");
assert.equal(wonderMultipliers("h*").gmhMultiplier, "1.5");
assert.equal(wonderMultipliers("g").gmsMultiplier, "1");

console.log("Ultimes Merveilles validées : héritage des bonus Merveille/Grande Merveille et neutralité des effets non gérés.");
