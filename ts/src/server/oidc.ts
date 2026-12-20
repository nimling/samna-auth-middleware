import { getOpenIDConfiguration } from '../client'
import { ErrNotFound } from '../types'
import type { Config, Logger } from './config'
import { debugMode } from './config'
import { errorText } from './errors'

export interface Oidc {
  issuer: string
  tokenUrl: string
  jwksUri: string
}

export async function resolveOidc(config: Config, logger: Logger): Promise<Oidc | null> {
  if (debugMode(config) !== 'none') return null
  if (config.endpoint === '' || config.appSlug === '') {
    logger.warn('oidc resolution skipped: endpoint or app slug missing')
    return null
  }
  const configURL = `${config.endpoint}/api/app/${config.appSlug}/.well-known/openid-configuration`
  try {
    const oidc = await getOpenIDConfiguration(configURL)
    new URL(oidc.token_endpoint)
    new URL(oidc.jwks_uri)
    logger.info(`oidc issuer=${oidc.issuer} token=${oidc.token_endpoint} jwks=${oidc.jwks_uri}`)
    return { issuer: oidc.issuer, tokenUrl: oidc.token_endpoint, jwksUri: oidc.jwks_uri }
  } catch (err) {
    if (err === ErrNotFound) logger.warn(`oidc unavailable for slug "${config.appSlug}"; auth disabled`)
    else logger.warn(`oidc resolution failed: ${errorText(err)}`)
    return null
  }
}
