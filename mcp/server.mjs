// Ledger MCP server: streamable HTTP, stateless (a fresh MCP server per request).
// Auth: MCP_TOKENS="name:token,name2:token2"; send `Authorization: Bearer <token>` or `?key=<token>`.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { registerTools } from './tools.mjs';

const PORT = Number(process.env.PORT ?? 5000);
const TOKENS = (process.env.MCP_TOKENS ?? '').split(',').map(s => s.trim()).filter(Boolean).map(s => {
  const i = s.indexOf(':');
  return { name: s.slice(0, i), token: Buffer.from(s.slice(i + 1)) };
});
if (!TOKENS.length) throw new Error('MCP_TOKENS is not set');

const INSTRUCTIONS = `Personal ledger (HomeBank-style): accounts, categories (two levels, exp/inc), payees, transactions.
- Amounts are major units in the account's own currency; negative = money out. A transfer is one row: it leaves \`account\` and enters \`transfer_to\` (transfer_amount when the currencies differ).
- Accounts, categories ("Parent › Sub") and payees can be given by name or id.
- Start with \`overview\`, then \`search_transactions\` / \`report\`. Bulk tools and deletes take dry_run: use it first, then show the user what will change.
- A transaction without a payee gets one from its memo via payee match patterns.
- \`run_sql\` runs arbitrary SQL (money columns are integer cents).`;

function who(req) {
  const url = new URL(req.url, 'http://x');
  const got = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || url.searchParams.get('key') || '';
  const b = Buffer.from(got);
  return TOKENS.find(t => t.token.length === b.length && timingSafeEqual(t.token, b))?.name ?? null;
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const s = Buffer.concat(chunks).toString();
  return s ? JSON.parse(s) : undefined;
}

http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path === '/health') return res.writeHead(200).end('ok');
  if (path !== '/mcp') return res.writeHead(404).end('not found');
  const name = who(req);
  if (!name) return res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
  if (req.method !== 'POST') return res.writeHead(405, { allow: 'POST' }).end();
  try {
    const body = await readBody(req);
    const server = new McpServer({ name: 'ledger', version: '0.1.0' }, { instructions: INSTRUCTIONS });
    registerTools(server, name);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(e.message ?? e) }));
  }
}).listen(PORT, () => console.log(`ledger-mcp on :${PORT}, tokens: ${TOKENS.map(t => t.name).join(', ')}`));
