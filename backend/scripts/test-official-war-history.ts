import assert from 'node:assert/strict'

// Le dépôt importe la configuration du backend. Ces valeurs de test suffisent :
// le parseur est pur et n'ouvre aucune connexion à la base.
process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/tablanathas_test'
process.env.SESSION_SECRET ??= 'test-session-secret-for-official-war-history'
process.env.WEB_ORIGIN ??= 'http://localhost:5173'

const { parseOfficialWarHistory } = await import('../src/repositories/world.repository.js')

const noConquest = parseOfficialWarHistory(`
  <h2>Cycle 93</h2>
  <p>Guerre : Rhodesia c. Empire de Flosnihil Victoire de Empire de Flosnihil contre Rhodesia après 7 cycles.
  Pertes militaires estimées : 28'736'276 soldats. Détails star 1 pays fondé Afficher</p>
`)
assert.equal(noConquest.wars.length, 1, 'Une victoire sans conquête doit rester dans la chronologie')
assert.equal(noConquest.wars[0]?.turn, 93)
assert.equal(noConquest.wars[0]?.outcome, 'victory')
assert.equal(noConquest.wars[0]?.winnerName, 'Empire de Flosnihil')
assert.equal(noConquest.wars[0]?.loserName, 'Rhodesia')
assert.equal(noConquest.wars[0]?.territory, 0, 'Une guerre sans conquête doit avoir un territoire nul')

const withConquest = parseOfficialWarHistory(`
  <h2>Cycle 94</h2>
  <p>Guerre : Rhodesia c. Empire de Flosnihil Victoire de Empire de Flosnihil contre Rhodesia après 7 cycles.
  Territoire conquis : 12'500 km².</p>
`)
assert.equal(withConquest.wars[0]?.territory, 12_500, 'La superficie conquise annoncée doit être conservée')

const explicitZero = parseOfficialWarHistory(`
  <h2>Cycle 95</h2>
  <p>Guerre : Rhodesia c. Empire de Flosnihil Victoire de Empire de Flosnihil contre Rhodesia après 7 cycles.
  Territoire conquis : 0 km².</p>
`)
assert.equal(explicitZero.wars[0]?.territory, 0, 'Une conquête explicitement nulle doit être acceptée')

assert.throws(
  () => parseOfficialWarHistory(`
    <h2>Cycle 96</h2>
    <p>Guerre : Rhodesia c. Empire de Flosnihil Victoire de Empire de Flosnihil contre Rhodesia après 7 cycles.
    Territoire conquis : superficie inconnue.</p>
  `),
  /annonce un territoire conquis, mais sa superficie est illisible/,
  'Une mention de conquête présente mais illisible doit rester signalée',
)

console.log('Chronologie officielle validée : victoire sans conquête, conquête chiffrée, conquête nulle et mention de conquête illisible.')
