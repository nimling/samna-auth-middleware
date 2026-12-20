import type { IncomingMessage, ServerResponse } from 'node:http'
import { attach, guardResponse, sendRefusal, toAuthRequest } from './adapter.js'
import type { Disciple } from './disciple.js'

export type NextFunction = (err?: unknown) => void

export type ConnectMiddleware = (req: IncomingMessage, res: ServerResponse, next: NextFunction) => void

export function connectMiddleware(disciple: Disciple): ConnectMiddleware {
  return (req, res, next) => {
    disciple.authenticate(toAuthRequest(req)).then(
      (result) => {
        if (!result.ok) {
          sendRefusal(res, result)
          return
        }
        attach(req, result)
        guardResponse(res, disciple, result)
        next()
      },
      (err) => next(err)
    )
  }
}
