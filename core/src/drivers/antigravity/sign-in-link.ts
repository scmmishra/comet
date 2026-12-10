const BROWSER_PREFIX = "COMET_ANTIGRAVITY_SIGN_IN "
const MAX_LINK_LENGTH = 16_384
const GOOGLE_SIGN_IN_PAGE = "https://accounts.google.com/o/oauth2/v2/auth"
const LOOPBACK_REDIRECT = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/
const LOWEST_USER_PORT = 1024
const HIGHEST_PORT = 65_535
const MAX_STATE_LENGTH = 512

// BROWSER may list commands split at colons, so this has none. It exits 0 on a closed stderr so agy never opens a browser itself.
export const BROWSER_COMMAND = `'/bin/sh' '-c' 'trap "" PIPE; echo "${BROWSER_PREFIX}$1" >&2; exit 0' 'sh' '%s'`

export function signInLink(line: string): string | undefined {
  const text = line.trimEnd()
  const link = text.startsWith(BROWSER_PREFIX) ? text.slice(BROWSER_PREFIX.length) : undefined
  return link !== undefined && isGoogleSignIn(link) ? link : undefined
}

function isGoogleSignIn(link: string): boolean {
  if (link.length > MAX_LINK_LENGTH || /\s/.test(link) || !URL.canParse(link)) return false
  const url = new URL(link)
  const params = url.searchParams
  const one = (key: string) => (params.getAll(key).length === 1 ? params.get(key)! : undefined)
  const state = one("state")
  const port = LOOPBACK_REDIRECT.exec(one("redirect_uri") ?? "")?.[1]
  return (
    `${url.origin}${url.pathname}` === GOOGLE_SIGN_IN_PAGE &&
    !url.username &&
    !url.password &&
    !url.hash &&
    one("response_type") === "code" &&
    !!state &&
    state.length <= MAX_STATE_LENGTH &&
    port !== undefined &&
    Number(port) >= LOWEST_USER_PORT &&
    Number(port) <= HIGHEST_PORT
  )
}
