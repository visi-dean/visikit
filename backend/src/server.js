// HTTP entry point for the Collateral Studio MCP connector, written against
// Web-standard Request/Response so the same code runs on Supabase Edge
// Functions (Deno), Cloudflare Workers or Node.
//
//   GET  /.well-known/oauth-protected-resource   OAuth discovery (RFC 9728)
//   POST /mcp                                    MCP Streamable HTTP (stateless)
//
// Every /mcp request must carry a valid bearer token; the verified identity is
// handed to the tools, which call the database as that user.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { AuthError, bearerToken } from './auth.js';
import { registerTools } from './tools.js';

export const SERVER_INFO = { name: 'visibuild-collateral-studio', version: '0.1.0' };

/**
 * @param {object} o
 * @param {(token: string) => Promise<object>} o.verify
 * @param {Function} o.rpc
 * @param {string} o.publicUrl              this server's public base URL
 * @param {string[]} o.authorizationServers  e.g. ['https://<project>.supabase.co/auth/v1']
 */
export function createHandler({ verify, rpc, publicUrl, authorizationServers }) {
  const metadataUrl = `${publicUrl}/.well-known/oauth-protected-resource`;

  function unauthorized(reason) {
    return new Response(JSON.stringify({ error: 'unauthorized', error_description: reason }), {
      status: 401,
      headers: {
        'content-type': 'application/json',
        'www-authenticate': `Bearer resource_metadata="${metadataUrl}"`,
      },
    });
  }

  return async function handle(request) {
    const url = new URL(request.url);

    if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return Response.json({
        resource: `${publicUrl}/mcp`,
        authorization_servers: authorizationServers,
        bearer_methods_supported: ['header'],
        resource_name: 'Visibuild Collateral Studio',
      });
    }

    if (url.pathname !== '/mcp') return new Response('Not found', { status: 404 });

    let auth;
    try {
      auth = await verify(bearerToken(request));
    } catch (e) {
      if (e instanceof AuthError) return unauthorized(e.message);
      throw e;
    }

    // Stateless: a fresh server + transport per request, bound to this user.
    const server = new McpServer(SERVER_INFO, { capabilities: { tools: {} } });
    registerTools(server, { rpc, auth });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request, {
        authInfo: { token: auth.token, clientId: auth.clientId, scopes: auth.scopes, expiresAt: auth.expiresAt, extra: { sub: auth.claims.sub } },
      });
    } finally {
      // Response is fully buffered (enableJsonResponse), so closing is safe.
      await server.close().catch(() => {});
    }
  };
}
