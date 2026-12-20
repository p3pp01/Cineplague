/**
 * Rate-limit rules for Better Auth's credential endpoints.
 *
 * Better Auth ships a built-in rule for every path starting with `/sign-in`,
 * `/sign-up`, `/change-password` or `/change-email`: 3 requests per 10 seconds.
 * That rule overrides the global `rateLimit.window`/`max`, so without these
 * custom rules a single IP could try about 26,000 passwords a day. Custom
 * rules are applied last and win over both.
 *
 * Login gets 10 attempts per 15 minutes rather than 5: with a reverse proxy
 * that is not listed in TRUSTED_PROXY_ADDRESSES every client shares the
 * proxy's address, and a household signing in on several devices must not
 * lock itself out. Plugin sign-ins (Plex, Jellyfin, Emby, OIDC) keep the rules
 * their plugins declare.
 *
 * Keys use Better Auth's wildcard syntax: `**` also matches nested segments
 * (`/sign-in/social/...`), `*` would stop at one segment.
 */
const FIFTEEN_MINUTES = 15 * 60;

export const SIGN_IN_RATE_LIMIT = { window: FIFTEEN_MINUTES, max: 10 } as const;
export const ACCOUNT_CHANGE_RATE_LIMIT = { window: FIFTEEN_MINUTES, max: 5 } as const;

export const AUTH_RATE_LIMIT_CUSTOM_RULES = {
	'/sign-in/**': SIGN_IN_RATE_LIMIT,
	'/sign-up/**': ACCOUNT_CHANGE_RATE_LIMIT,
	'/change-password': ACCOUNT_CHANGE_RATE_LIMIT,
	'/change-email': ACCOUNT_CHANGE_RATE_LIMIT,
	// Sign-out is not a credential-guessing target - rate-limiting it like a
	// login attempt only risks locking someone out of logging out (e.g.
	// several tabs/devices signing out in quick succession).
	'/sign-out': false
} as const;
