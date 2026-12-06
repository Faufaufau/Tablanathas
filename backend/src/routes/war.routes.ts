import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/require-auth.js'
import { addWarBattle, createWar, deleteWar, deleteWarBattle, getWarCountries, getWarDetail, getWars, updateWarBattle } from '../repositories/war.repository.js'

export const warRouter = Router()
warRouter.use(requireAuth)

const positiveId = z.string().regex(/^\d{1,20}$/).refine((value) => !/^0+$/.test(value), 'Identifiant invalide.')
const blazonsSchema = z.object({
  attack: z.coerce.number().int().min(0).max(2_147_483_647),
  defense: z.coerce.number().int().min(0).max(2_147_483_647),
  conquest: z.coerce.number().int().min(0).max(2_147_483_647),
  protection: z.coerce.number().int().min(0).max(2_147_483_647),
  elimination: z.coerce.number().int().min(0).max(2_147_483_647),
  survival: z.coerce.number().int().min(0).max(2_147_483_647),
})
const battalionSchema = z.object({
  soldiers: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  blazons: blazonsSchema,
})

warRouter.get('/countries', async (req, res, next) => {
  try {
    const scenarioId = positiveId.parse(req.query.scenario_id)
    res.setHeader('Cache-Control', 'no-store')
    return res.json(await getWarCountries(String(req.session.userId), scenarioId))
  } catch (error) {
    next(error)
  }
})

warRouter.get('/', async (req, res, next) => {
  try {
    const scenarioId = positiveId.parse(req.query.scenario_id)
    res.setHeader('Cache-Control', 'no-store')
    return res.json(await getWars(String(req.session.userId), scenarioId))
  } catch (error) {
    next(error)
  }
})

warRouter.post('/', async (req, res, next) => {
  try {
    const input = z.object({
      scenario_id: positiveId,
      war_name: z.string().trim().min(1).max(100),
      attacker_player_id: positiveId,
      defender_player_id: positiveId,
    }).parse(req.body)
    return res.status(201).json(await createWar(String(req.session.userId), {
      scenarioId: input.scenario_id,
      warName: input.war_name,
      attackerPlayerId: input.attacker_player_id,
      defenderPlayerId: input.defender_player_id,
    }))
  } catch (error) {
    next(error)
  }
})

warRouter.get('/:warId', async (req, res, next) => {
  try {
    const warId = positiveId.parse(req.params.warId)
    return res.json(await getWarDetail(String(req.session.userId), warId))
  } catch (error) {
    next(error)
  }
})

warRouter.post('/:warId/battles', async (req, res, next) => {
  try {
    const warId = positiveId.parse(req.params.warId)
    const input = z.object({
      attacker: battalionSchema,
      defender: battalionSchema,
    }).parse(req.body)
    return res.status(201).json(await addWarBattle(String(req.session.userId), warId, input))
  } catch (error) {
    next(error)
  }
})

warRouter.put('/:warId/battles/:battleNumber', async (req, res, next) => {
  try {
    const warId = positiveId.parse(req.params.warId)
    const battleNumber = z.coerce.number().int().min(1).max(8).parse(req.params.battleNumber)
    const input = z.object({
      attacker: battalionSchema,
      defender: battalionSchema,
    }).parse(req.body)
    return res.json(await updateWarBattle(String(req.session.userId), warId, battleNumber, input))
  } catch (error) {
    next(error)
  }
})

warRouter.delete('/:warId/battles/:battleNumber', async (req, res, next) => {
  try {
    const warId = positiveId.parse(req.params.warId)
    const battleNumber = z.coerce.number().int().min(1).max(8).parse(req.params.battleNumber)
    return res.json(await deleteWarBattle(String(req.session.userId), warId, battleNumber))
  } catch (error) {
    next(error)
  }
})

warRouter.delete('/:warId', async (req, res, next) => {
  try {
    const warId = positiveId.parse(req.params.warId)
    return res.json(await deleteWar(String(req.session.userId), warId))
  } catch (error) {
    next(error)
  }
})
