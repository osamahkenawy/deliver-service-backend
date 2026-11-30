/**
 * Traseallo MCP (docs/mcp-2026-11-27/PLAN.md). index.js loads this file on its own (a dynamic import), like Traseallo AI:
 *  - publicRouter: mounted at the root before the company routes; answers only on MCP_PUBLIC_URL's host with MCP_ENABLED=1
 *    (/mcp, /oauth/*, /.well-known/oauth-*)
 *  - connectRouter: mounted at /api/mcp-connect for the dashboard (the Allow screen, Connected AI apps)
 */
export { default as publicRouter } from './oauth.js';
export { default as connectRouter } from './connect.js';
export { revokeUserGrants } from './store.js';
