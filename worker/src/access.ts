import { createRemoteJWKSet, jwtVerify } from 'jose';
export interface Caller { who: string; kind: 'service' | 'human' }

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Verifies Cf-Access-Jwt-Assertion against the team's JWKS for one Access application (aud).
 * Access already blocks anonymous traffic at the edge. The Worker repeats the check so a
 * request that reached it another way (workers.dev, a service binding) still fails closed.
 * Service tokens carry `common_name` (the client id) and no email.
 */
/**
 * `serviceOnly` is the bridge path: the JWT must be the configured Access service
 * token (common_name equals the client id). Control also accepts Abe's Access login.
 */
export async function verifyAccess(
  request: Request, env: Env, aud: string, allowedClientId: string, serviceOnly = false,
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
    if (serviceOnly) return null;
    return typeof payload.email === 'string' ? { who: payload.email, kind: 'human' } : null;
  } catch {
    return null;
  }
}
