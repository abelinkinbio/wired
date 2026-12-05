import { createRemoteJWKSet, jwtVerify } from 'jose';
export interface Caller { who: string; kind: 'service' | 'human' }

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Verifies Cf-Access-Jwt-Assertion against the team's JWKS for one Access application (aud).
 * Access already blocks anonymous traffic at the edge. The Worker repeats the check so a
 * request that reached it another way (workers.dev, a service binding) still fails closed.
 * Service tokens carry `common_name` (the client id) and no email.
 */
export async function verifyAccess(
  request: Request, env: Env, aud: string, allowedClientId: string,
): Promise<Caller | null> {
  const token = request.headers.get('cf-access-jwt-assertion');
  const team = env.ACCESS_TEAM_DOMAIN;
  if (!token || !aud || aud.startsWith('PLACEHOLDER')) return null;
  if (!team || team.includes('YOUR-TEAM')) return null;
  let jwks = jwksCache.get(team);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`));
    jwksCache.set(team, jwks);
  }
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer: team, audience: aud });
    const cn = typeof payload.common_name === 'string' ? payload.common_name : null;
    if (cn) return cn === allowedClientId ? { who: cn, kind: 'service' } : null;
    return typeof payload.email === 'string' ? { who: payload.email, kind: 'human' } : null;
  } catch {
    return null;
  }
}

/**
 * Local `wrangler dev` has no Access proxy, so it cannot inject a JWT.
 * The bypass is off when DEV_BRIDGE_TOKEN is empty (the deployed value) and
 * it ignores the header unless the request host is the local dev server.
 */
export async function allowDevBridge(request: Request, env: Env): Promise<Caller | null> {
  const expected = env.DEV_BRIDGE_TOKEN;
  if (!expected) return null;
  const host = new URL(request.url).hostname;
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]') return null;
  const provided = request.headers.get('x-dev-bridge-token') ?? '';
  if (!provided || !(await tokensEqual(provided, expected))) return null;
  return { who: 'local-dev-bridge', kind: 'service' };
}

async function tokensEqual(provided: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}
