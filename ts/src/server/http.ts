import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import { attach, guardResponse, sendRefusal, sessionOf, toAuthRequest } from './adapter'
import type { Session } from './adapter'
import type { Disciple } from './disciple'
import { errorText } from './errors'

export type SessionHandler = (req: IncomingMessage, res: ServerResponse, session: Session) => void | Promise<void>

export function withAuth(disciple: Disciple, handler: SessionHandler): RequestListener {
  return (req, res) => {
    void (async () => {
      const result = await disciple.authenticate(toAuthRequest(req))
      if (!result.ok) {
        sendRefusal(res, result)
        return
      }
      attach(req, result)
      guardResponse(res, disciple, result)
      await handler(req, res, sessionOf(req)!)
    })().catch((err) => {
      disciple.db.logger.error(`request: ${errorText(err)}`)
      if (!res.headersSent) {
        res.statusCode = 500
        res.end('Internal Server Error')
      } else {
        res.end()
      }
    })
  }
}
