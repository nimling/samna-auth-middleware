import type { Config, Logger } from './config.js'
import { debugMode } from './config.js'
import { errorText } from './errors.js'

export interface Oidc {
  issuer: string
  tokenUrl: string
  jwksUri: string
}

interface OpenIDConfiguration {
  issuer: string
  token_endpoint: string
  jwks_uri: string
}

class DiscoveryNotFound extends Error {}

async function getOpenIDConfiguration(configURL: string, fetchImpl: typeof fetch): Promise<OpenIDConfiguration> {
  const res = await fetchImpl(configURL, { signal: AbortSignal.timeout(3000) })
  if (res.status === 404) throw new DiscoveryNotFound()
  if (!res.ok) {
    throw new Error(`openid configuration request to ${configURL} returned status ${res.status}, check that the client slug exists`)
  }
  const contentType = res.headers.get('Content-Type') ?? ''
  if (!contentType.includes('application/json')) {
    throw new Error(`openid configuration at ${configURL} returned ${contentType} instead of JSON: ${(await res.text()).slice(0, 200)}`)
  }
  return (await res.json()) as OpenIDConfiguration
}

export async function resolveOidc(config: Config, logger: Logger, fetchImpl: typeof fetch = fetch): Promise<Oidc | null> {
  if (debugMode(config) !== 'none') return null
  if (config.endpoint === '' || config.appSlug === '') {
    logger.warn('oidc resolution skipped: endpoint or app slug missing')
    return null
  }
  const configURL = `${config.endpoint}/api/app/${config.appSlug}/.well-known/openid-configuration`
  try {
    const oidc = await getOpenIDConfiguration(configURL, fetchImpl)
    new URL(oidc.token_endpoint)
    new URL(oidc.jwks_uri)
    logger.info(`oidc issuer=${oidc.issuer} token=${oidc.token_endpoint} jwks=${oidc.jwks_uri}`)
    return { issuer: oidc.issuer, tokenUrl: oidc.token_endpoint, jwksUri: oidc.jwks_uri }
  } catch (err) {
    if (err instanceof DiscoveryNotFound) logger.warn(`oidc unavailable for slug "${config.appSlug}"; auth disabled`)
    else logger.warn(`oidc resolution failed: ${errorText(err)}`)
    return null
  }
}
