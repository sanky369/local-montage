import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import {
  NodeStreamableHTTPServerTransport,
  localhostHostValidation,
  localhostOriginValidation,
} from '@modelcontextprotocol/node';
import { isInitializeRequest } from '@modelcontextprotocol/server';
import { sharedBlenderClient } from '@local-montage/compositor';
import { createMontageMcpServer } from './server.js';

export { createMontageMcpServer };

function parseArgs(argv: string[]) {
  let mode: 'stdio' | 'http' = 'stdio';
  let port = Number.parseInt(process.env.MCP_HTTP_PORT || '4321', 10);
  let host = '127.0.0.1';

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--http') mode = 'http';
    else if (a === '--stdio') mode = 'stdio';
    else if (a === '--port' && argv[i + 1]) port = Number.parseInt(argv[++i], 10);
    else if (a === '--host' && argv[i + 1]) host = argv[++i];
  }
  return { mode, port, host };
}

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;
  return JSON.parse(text);
}

export async function startHttpMcpServer(port = 4321, host = '127.0.0.1') {
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  const sessions = new Map<string, { transport: NodeStreamableHTTPServerTransport; lastSeenAt: number }>();

  const ttlTimer = setInterval(() => {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [sid, entry] of sessions) {
      if (entry.lastSeenAt < cutoff) {
        sessions.delete(sid);
        void entry.transport.close().catch(() => {});
      }
    }
  }, 60_000);

  const httpServer = http.createServer(async (req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    const url = new URL(req.url || '/', `http://${host}:${port}`);

    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'local-montage-mcp', port }));
      return;
    }

    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found. Connect MCP to /mcp' }));
      return;
    }

    let body: any = undefined;
    if (req.method === 'POST') {
      try {
        body = await readJsonBody(req);
      } catch (parseErr: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32700, message: `Parse error: ${parseErr?.message || 'Invalid JSON'}` },
            id: null,
          }),
        );
        return;
      }
    }

    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      if (sessionId) {
        const session = sessions.get(sessionId);
        if (!session) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32001, message: 'Session not found' },
              id: null,
            }),
          );
          return;
        }
        session.lastSeenAt = Date.now();
        await session.transport.handleRequest(req, res, body);
        return;
      }

      if (req.method === 'POST' && isInitializeRequest(body)) {
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, { transport, lastSeenAt: Date.now() });
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };
        const server = createMontageMcpServer();
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: No valid session ID or initialize request' },
          id: null,
        }),
      );
    } catch (err: any) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || String(err) }));
      }
    }
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(port, host, () => resolve());
  });

  console.error(`[local-montage] MCP Streamable HTTP listening at http://${host}:${port}/mcp`);

  return {
    httpServer,
    close: async () => {
      clearInterval(ttlTimer);
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
      }
      sessions.clear();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

async function main() {
  const { mode, port, host } = parseArgs(process.argv.slice(2));

  const cleanup = async () => {
    await sharedBlenderClient.shutdown().catch(() => {});
  };
  process.on('SIGINT', async () => {
    await cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', async () => {
    await cleanup();
    process.exit(0);
  });

  if (mode === 'http') {
    await startHttpMcpServer(port, host);
    return;
  }

  const server = createMontageMcpServer();
  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void cleanup();
  };
  process.stdin.on('end', () => {
    void cleanup();
  });
  await server.connect(transport);
  console.error('[local-montage] MCP stdio server ready');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error('[local-montage] Fatal MCP server error:', err);
    process.exit(1);
  });
}
