export const ACCESS_NONE = 0
export const ACCESS_OWNER = 1 << 0
export const ACCESS_WRITE = 1 << 1
export const ACCESS_READ = 1 << 2
export const ACCESS_EXECUTE = 1 << 3
export const ACCESS_DENY = 1 << 4
export const ACCESS_MEMBER = 1 << 5
export const ACCESS_ALL = ACCESS_OWNER | ACCESS_WRITE | ACCESS_READ | ACCESS_EXECUTE

export const OBJECT_TYPE_USER = 'claimius.samna_user'
export const OBJECT_TYPE_ORGANIZATION = 'claimius.organization'
export const OBJECT_TYPE_LOCATION = 'claimius.location'
export const OBJECT_TYPE_CLAIM = 'claimius.claim'
export const OBJECT_TYPE_USER_CLAIM = 'claimius.user_claim'
export const OBJECT_TYPE_CLAIM_OBJECT = 'claimius.claim_object'
export const OBJECT_TYPE_CODE = 'claimius.code'

export const ACCESS_TOKEN_COOKIE = 'sauth_access_token'
export const REFRESH_TOKEN_COOKIE = 'sauth_refresh_token'
export const CSRF_TOKEN_COOKIE = 'sauth_csrf_token'
export const CSRF_TOKEN_HEADER = 'SAuth-CSRF-Token'

export const USER_TOKEN_HEADER = 'SAuth-User-Token'
export const USER_EXTERNAL_HEADER = 'SAuth-User-ID'
export const CODE_PARAM = 'samk'
export const CODE_HEADER = 'SAuth-Code'
export const CODE_COOKIE = '__Host-sauth_samk'
