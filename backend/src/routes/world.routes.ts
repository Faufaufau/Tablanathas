import { Router } from 'express'
import { requireAuth } from '../middleware/require-auth.js'
import { getWorldAnalytics } from '../repositories/world.repository.js'

export const worldRouter = Router()
worldRouter.use(requireAuth)

worldRouter.get('/', async (req, res, next) => {
  try {
    const scenarioId = typeof req.query.scenario_id === 'string' && /^\d{1,20}$/.test(req.query.scenario_id)
      ? req.query.scenario_id : undefined
    const requestedTurn = typeof req.query.turn === 'string' && /^\d{1,10}$/.test(req.query.turn)
      ? Number(req.query.turn) : undefined
    res.setHeader('Cache-Control', 'no-store')
    return res.json(await getWorldAnalytics(String(req.session.userId), scenarioId, requestedTurn))
  } catch (error) {
    next(error)
  }
})
