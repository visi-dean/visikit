// Verifies the bearer token on every MCP request.
//
// In production the token is issued by Supabase Auth acting as the OAuth 2.1
// authorization server for the connector (sign-in with the company's Google
// Workspace / SSO). Claude obtains it when an employee clicks "Connect" on
// the Visibuild Collateral connector, and attaches it to every tool call the
// Artifact makes through the `mcp` capability. The Artifact page never sees it.
import { createRemoteJWKSet, jwtVerify } from 'jose';

export class AuthError extends Error {}

/**
 * @param {object} o
 * @param {string} [o.jwksUrl]   e.g. https://<project>.supabase.co/auth/v1/.well-known/jwks.json
 * @param {string} [o.secret]    HS256 secret (local tests only)
 * @param {string} [o.issuer]    e.g. https://<project>.supabase.co/auth/v1
 * @param {string} [o.audience]  defaults to 'authenticated' (Supabase)
 */
export function createVerifier({ jwksUrl, secret, issuer, audience = 'authenticated' }) {
  if (!jwksUrl && !secret) throw new Error('createVerifier needs jwksUrl or secret');
  const key = jwksUrl ? createRemoteJWKSet(new URL(jwksUrl)) : new TextEncoder().encode(secret);
  return async function verify(token) {
    if (!token) throw new AuthError('missing token');
    let payload;
    try {
      ({ payload } = await jwtVerify(token, key, { issuer, audience }));
    } catch (e) {
      throw new AuthError(`invalid token: ${e.code || e.message}`);
    }
    if (!payload.sub || payload.role !== 'authenticated') throw new AuthError('token is not a signed-in user');
    return {
      token,
      claims: { sub: payload.sub, email: payload.email, role: 'authenticated', aud: payload.aud },
      clientId: String(payload.client_id || payload.azp || 'unknown'),
      scopes: typeof payload.scope === 'string' ? payload.scope.split(' ') : [],
      expiresAt: payload.exp,
    };
  };
}

export function bearerToken(request) {
  const h = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : null;
}
