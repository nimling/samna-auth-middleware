import { OBJECT_TYPE_CLAIM, OBJECT_TYPE_CLAIM_OBJECT, OBJECT_TYPE_USER_CLAIM } from './constants.js'
import type { AccessClaim } from './access.js'
import { type CallMeta, type ProphetClient, newMeta } from './client.js'
import { applyReplayed, cachesOf } from './code.js'
import type { Ctx, Db, Row } from './db.js'
import { SamnaError, isKind } from './errors.js'

export interface ClaimInput {
  name: string
  description?: string | null
  access: number
  owner_id?: string
  inherits?: boolean
  level?: number
  type?: string
}

export interface ClaimPatch {
  name?: string
  description?: string | null
  access?: number
  inherits?: boolean
  level?: number
  type?: string
}

export interface BindingInput {
  object_id?: string | null
  object_type?: string | null
  access?: number | null
  inherits?: boolean
  reason?: string | null
  ref_id?: string | null
  scope?: unknown
  owner_id?: string
}

export interface BindingPatch {
  reason?: string | null
  inherits?: boolean
  access?: number | null
  scope?: unknown
}

export interface GrantInput {
  user_id: string
  owner_id?: string
  reason?: string | null
  starts_at?: string | null
  ends_at?: string | null
  options?: unknown
}

export interface GrantPatch {
  reason?: string | null
  starts_at?: string | null
  ends_at?: string | null
  options?: unknown
}

function routedError(err: unknown): unknown {
  if (isKind(err, 'forbidden')) return new SamnaError('no_access', undefined, { cause: err })
  return err
}

export class ClaimWriter {
  constructor(
    readonly db: Db,
    readonly client: ProphetClient
  ) {}

  private actor(ac: AccessClaim | null | undefined): AccessClaim {
    if (!ac) throw new SamnaError('no_access')
    return ac
  }

  private async routed(
    ac: AccessClaim,
    method: 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body: unknown,
    eventType: string,
    ctx?: Ctx
  ): Promise<{ row: Row; created: boolean; seq: CallMeta['seq'] }> {
    const meta = newMeta()
    let raw: Row
    try {
      raw = await this.client.call<Row>(method, path, {
        body,
        forward: { userId: ac.user_id },
        meta,
        requestSeq: ctx?.seq,
        signal: ctx?.signal
      })
    } catch (err) {
      throw routedError(err)
    }
    if (raw) await applyReplayed(this.db, [{ eventType, raw }])
    return { row: raw, created: meta.status === 201, seq: meta.seq }
  }

  async insertClaim(ac: AccessClaim | null, input: ClaimInput, ctx?: Ctx): Promise<Row> {
    const actor = this.actor(ac)
    const body = {
      name: input.name,
      description: input.description ?? null,
      access: input.access,
      owner_id: input.owner_id ?? actor.owner_id,
      root_id: actor.root_id,
      created_by: actor.user_claim_id,
      inherits: input.inherits ?? true,
      level: input.level ?? 0,
      type: input.type ?? 'user'
    }
    if (this.db.routeToProphet) return (await this.routed(actor, 'POST', 'claim', body, OBJECT_TYPE_CLAIM, ctx)).row
    const row = await this.db.one<Row>(
      `SELECT (claimius.insert_claim($1, $2, $3::int, $4::uuid, $5::uuid, $6::uuid, $7::boolean, $8::claimius.claim_type, $9::int) -> 'claim') AS written`,
      [body.name, body.description, body.access, body.owner_id, body.root_id, body.created_by, body.inherits, body.type, body.level],
      ctx
    )
    cachesOf(this.db).clearClaims()
    return row?.written
  }

  async updateClaim(ac: AccessClaim | null, claimId: string, patch: ClaimPatch, ctx?: Ctx): Promise<Row> {
    const actor = this.actor(ac)
    if (this.db.routeToProphet) return (await this.routed(actor, 'PATCH', `claim/${claimId}`, patch, OBJECT_TYPE_CLAIM, ctx)).row
    const row = await this.db.one<Row>(
      `SELECT (claimius.update_claim($1::uuid, $2, $3, $4::int, $5::boolean, $6::int, $7::claimius.claim_type, $8::uuid) -> 'claim') AS written`,
      [claimId, patch.name ?? null, patch.description ?? null, patch.access ?? null, patch.inherits ?? null, patch.level ?? null, patch.type ?? null, actor.user_claim_id],
      ctx
    )
    cachesOf(this.db).clearClaims()
    return row?.written
  }

  async deleteClaim(ac: AccessClaim | null, claimId: string, ctx?: Ctx): Promise<Row | undefined> {
    const actor = this.actor(ac)
    if (this.db.routeToProphet) return (await this.routed(actor, 'DELETE', `claim/${claimId}`, undefined, OBJECT_TYPE_CLAIM, ctx)).row
    const row = await this.db.one<Row>('SELECT * FROM claimius.delete_claim($1::uuid, $2::uuid)', [claimId, actor.user_claim_id], ctx)
    cachesOf(this.db).clearClaims()
    return row
  }

  async insertBinding(ac: AccessClaim | null, claimId: string, input: BindingInput, ctx?: Ctx): Promise<Row> {
    const actor = this.actor(ac)
    const body = {
      claim_id: claimId,
      owner_id: input.owner_id ?? actor.owner_id,
      root_id: actor.root_id,
      created_by: actor.user_claim_id,
      object_id: input.object_id ?? null,
      object_type: input.object_type ?? null,
      access: input.access ?? null,
      inherits: input.inherits ?? true,
      reason: input.reason ?? null,
      ref_id: input.ref_id ?? null,
      scope: input.scope ?? null
    }
    if (this.db.routeToProphet) {
      return (await this.routed(actor, 'POST', `claim/${claimId}/object`, body, OBJECT_TYPE_CLAIM_OBJECT, ctx)).row
    }
    const row = await this.db.one<Row>(
      `SELECT (claimius.insert_claim_object($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7::int, $8::boolean, $9, $10::uuid, $11::jsonb) -> 'claim_object') AS written`,
      [claimId, body.owner_id, body.root_id, body.created_by, body.object_id, body.object_type, body.access, body.inherits, body.reason, body.ref_id, body.scope === null ? null : JSON.stringify(body.scope)],
      ctx
    )
    cachesOf(this.db).clearClaims()
    return row?.written
  }

  async updateBinding(ac: AccessClaim | null, claimId: string, bindingId: string, patch: BindingPatch, ctx?: Ctx): Promise<Row> {
    const actor = this.actor(ac)
    if (this.db.routeToProphet) {
      return (await this.routed(actor, 'PATCH', `claim/${claimId}/object/${bindingId}`, patch, OBJECT_TYPE_CLAIM_OBJECT, ctx)).row
    }
    const row = await this.db.one<Row>(
      `SELECT (claimius.update_claim_object($1::uuid, $2, $3::boolean, $4::int, $5::jsonb) -> 'claim_object') AS written`,
      [bindingId, patch.reason ?? null, patch.inherits ?? null, patch.access ?? null, patch.scope === undefined || patch.scope === null ? null : JSON.stringify(patch.scope)],
      ctx
    )
    cachesOf(this.db).clearClaims()
    return row?.written
  }

  async deleteBinding(ac: AccessClaim | null, claimId: string, bindingId: string, ctx?: Ctx): Promise<Row | undefined> {
    const actor = this.actor(ac)
    if (this.db.routeToProphet) {
      return (await this.routed(actor, 'DELETE', `claim/${claimId}/object/${bindingId}`, undefined, OBJECT_TYPE_CLAIM_OBJECT, ctx)).row
    }
    const row = await this.db.one<Row>('SELECT * FROM claimius.delete_claim_object($1::uuid, $2::uuid)', [bindingId, actor.user_claim_id], ctx)
    cachesOf(this.db).clearClaims()
    return row
  }

  async insertGrant(ac: AccessClaim | null, claimId: string, input: GrantInput, ctx?: Ctx): Promise<Row> {
    const actor = this.actor(ac)
    const body = {
      claim_id: claimId,
      user_id: input.user_id,
      owner_id: input.owner_id ?? actor.owner_id,
      created_by: actor.user_claim_id,
      reason: input.reason ?? null,
      starts_at: input.starts_at ?? null,
      ends_at: input.ends_at ?? null,
      options: input.options ?? null
    }
    if (this.db.routeToProphet) {
      return (await this.routed(actor, 'POST', `claim/${claimId}/user`, body, OBJECT_TYPE_USER_CLAIM, ctx)).row
    }
    const row = await this.db.one<Row>(
      `SELECT (claimius.insert_user_claim($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::timestamptz, $7::timestamptz, $8::jsonb) -> 'user_claim') AS written`,
      [claimId, body.user_id, body.owner_id, body.created_by, body.reason, body.starts_at, body.ends_at, body.options === null ? null : JSON.stringify(body.options)],
      ctx
    )
    cachesOf(this.db).clearClaims()
    return row?.written
  }

  async updateGrant(ac: AccessClaim | null, claimId: string, grantId: string, patch: GrantPatch, ctx?: Ctx): Promise<Row> {
    const actor = this.actor(ac)
    if (this.db.routeToProphet) {
      return (await this.routed(actor, 'PATCH', `claim/${claimId}/user/${grantId}`, patch, OBJECT_TYPE_USER_CLAIM, ctx)).row
    }
    const row = await this.db.one<Row>(
      `SELECT (claimius.update_user_claim($1::uuid, $2, $3::timestamptz, $4::timestamptz, $5::jsonb) -> 'user_claim') AS written`,
      [grantId, patch.reason ?? null, patch.starts_at ?? null, patch.ends_at ?? null, patch.options === undefined || patch.options === null ? null : JSON.stringify(patch.options)],
      ctx
    )
    cachesOf(this.db).clearClaims()
    return row?.written
  }

  async deleteGrant(ac: AccessClaim | null, claimId: string, grantId: string, ctx?: Ctx): Promise<Row | undefined> {
    const actor = this.actor(ac)
    if (this.db.routeToProphet) {
      return (await this.routed(actor, 'DELETE', `claim/${claimId}/user/${grantId}`, undefined, OBJECT_TYPE_USER_CLAIM, ctx)).row
    }
    const row = await this.db.one<Row>('SELECT * FROM claimius.delete_user_claim($1::uuid, $2::uuid)', [grantId, actor.user_claim_id], ctx)
    cachesOf(this.db).clearClaims()
    return row
  }
}
