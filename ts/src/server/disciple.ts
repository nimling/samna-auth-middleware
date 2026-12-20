import type { Logger } from './config.js'
import { consoleLogger, debugMode, loadConfig } from './config.js'
import type { Env } from './config.js'
import {
  type AccessClaim,
  type AccessUser,
  type ObjectListing,
  getAccess,
  getDirectAccess,
  getObjects,
  hasAccess,
  mutationAccess,
  scopeAccess,
  userAccess
} from './access.js'
import { type AuthOptions, type AuthRequest, type AuthResult, Authenticator } from './auth.js'
import { ProphetClient } from './client.js'
import { getPublicClaims } from './code.js'
import { type Ctx, Db, type RetentionSource } from './db.js'
import { isKind } from './errors.js'
import { resolveOidc } from './oidc.js'
import { type SyncHandle, startSync } from './sam.js'
import { ClaimWriter } from './writes.js'

export interface DiscipleOptions {
  env?: Env
  logger?: Logger
  db?: Db
  fetch?: typeof fetch
  auth?: AuthOptions
  retention?: RetentionSource
}

export interface AccessCheck {
  objectId: string
  objectType: string
  requiredAccess?: number
}

export interface Guarded {
  auth: AuthResult
  access: AccessClaim | null
}

export class Disciple {
  private handle: SyncHandle | null = null

  private constructor(
    readonly db: Db,
    readonly client: ProphetClient,
    readonly auth: Authenticator,
    readonly writes: ClaimWriter
  ) {}

  static async create(options: DiscipleOptions = {}): Promise<Disciple> {
    const env = options.env ?? process.env
    const logger = options.logger ?? consoleLogger
    const config = loadConfig(env)
    const db = options.db ?? (await Db.connect({ env, logger, retention: options.retention }))
    await getPublicClaims(db)
    const client = new ProphetClient(config, options.fetch)
    const auth = new Authenticator(db, client, config, options.auth)
    if (debugMode(config) === 'none') auth.setOidc(await resolveOidc(config, logger, options.fetch))
    return new Disciple(db, client, auth, new ClaimWriter(db, client))
  }

  async start(options: { signal?: AbortSignal } = {}): Promise<SyncHandle> {
    this.handle = await startSync(this.db, this.client, options)
    return this.handle
  }

  async close(): Promise<void> {
    await this.handle?.stop()
    this.handle = null
    await this.db.close()
  }

  authenticate(req: AuthRequest): Promise<AuthResult> {
    return this.auth.authenticate(req)
  }

  async guard(req: AuthRequest, check?: AccessCheck): Promise<Guarded> {
    const auth = await this.authenticate(req)
    if (!auth.ok || !check) return { auth, access: null }
    try {
      const access = await getAccess(this.db, auth.userId, check.objectId, check.objectType, check.requiredAccess ?? 0, auth.ctx)
      return { auth, access }
    } catch (err) {
      if (isKind(err, 'no_access')) return { auth, access: null }
      throw err
    }
  }

  getAccess(userId: string, objectId: string, objectType: string, requiredAccess = 0, ctx?: Ctx): Promise<AccessClaim> {
    return getAccess(this.db, userId, objectId, objectType, requiredAccess, ctx)
  }

  hasAccess(userId: string, objectId: string, objectType: string, requiredAccess = 0, ctx?: Ctx): Promise<boolean> {
    return hasAccess(this.db, userId, objectId, objectType, requiredAccess, ctx)
  }

  getDirectAccess(userId: string, objectId: string, objectType: string, ctx?: Ctx): Promise<AccessClaim> {
    return getDirectAccess(this.db, userId, objectId, objectType, ctx)
  }

  mutationAccess(userId: string, objectId: string, objectType: string, requiredAccess: number, ctx?: Ctx): Promise<AccessClaim> {
    return mutationAccess(this.db, userId, objectId, objectType, requiredAccess, ctx)
  }

  getObjects(
    userId: string,
    objectType: string,
    requiredAccess = 0,
    options: { after?: string | null; limit?: number | null } = {},
    ctx?: Ctx
  ): Promise<ObjectListing[]> {
    return getObjects(this.db, userId, objectType, requiredAccess, options, ctx)
  }

  scopeAccess(userId: string, scopePath: string, requiredAccess = 0, ctx?: Ctx): Promise<AccessClaim[]> {
    return scopeAccess(this.db, userId, scopePath, requiredAccess, ctx)
  }

  userAccess(actorId: string, target: string, requiredAccess = 0, ctx?: Ctx): Promise<AccessUser> {
    return userAccess(this.db, actorId, target, requiredAccess, ctx)
  }
}
