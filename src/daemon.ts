import { randomUUID } from 'node:crypto';
import { type IncomingMessage, type Server as HttpServer, type ServerResponse, createServer } from 'node:http';
import { resolve } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { logger } from './logger.js';
import { LSPClient } from './lsp-client.js';
import { diagnosticsTools } from './tools/diagnostics.js';
import { hoverTools } from './tools/hover.js';
import { navigationTools } from './tools/navigation.js';
import { refactoringTools } from './tools/refactoring.js';
import { type ToolDefinition, registerTools } from './tools/registry.js';
import { serverTools } from './tools/server.js';
import { symbolTools } from './tools/symbols.js';
import { createUnifiedLspTool } from './tools/unified.js';
import { VERSION } from './version.js';

export const DEFAULT_DAEMON_HOST = '127.0.0.1';
export const DEFAULT_DAEMON_PORT = 37800;

export interface DaemonOptions {
  host?: string;
  port?: number;
  configPath?: string;
}

export function parseDaemonArgs(argv: string[]): DaemonOptions {
  const opts: DaemonOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg === '--port' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i] || '', 10);
      if (Number.isFinite(parsed) && parsed > 0) opts.port = parsed;
    } else if (arg === '--config' && argv[i + 1]) {
      opts.configPath = argv[++i];
    }
  }
  return opts;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        resolveBody(undefined);
        return;
      }
      try {
        resolveBody(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function createMcpServerInstance(tools: ToolDefinition[], lspClient: LSPClient): Server {
  const server = new Server(
    { name: 'cclsp', version: VERSION },
    { capabilities: { tools: {} } }
  );
  registerTools(server, tools, lspClient);
  return server;
}

/**
 * Create the local HTTP daemon server exposing:
 * - `/mcp`         Streamable HTTP MCP endpoint (multi-session, sharing one LSPClient pool)
 * - `/diagnostics` Fast REST endpoint for `cclsp diagnostics --hook` (reuses warm LSPs)
 * - `/healthz`     Health & active LSP server status
 */
export function createDaemonHttpServer(
  lspClient: LSPClient,
  tools: ToolDefinition[]
): { httpServer: HttpServer; closeAllSessions: () => Promise<void> } {
  const startedAt = Date.now();
  const SESSION_IDLE_MS = 30 * 60 * 1000;
  const sessions = new Map<
    string,
    { server: Server; transport: StreamableHTTPServerTransport; lastUsedAt: number }
  >();

  const pruneIdleSessions = () => {
    const now = Date.now();
    for (const [id, entry] of [...sessions.entries()]) {
      if (now - entry.lastUsedAt > SESSION_IDLE_MS) {
        sessions.delete(id);
        entry.transport.close().catch(() => {});
        entry.server.close().catch(() => {});
      }
    }
  };
  const sessionPruneTimer = setInterval(pruneIdleSessions, 5 * 60 * 1000);
  sessionPruneTimer.unref();

  const httpServer = createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    try {
      // 1. Health endpoint
      if (urlPath === '/healthz' && req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          name: 'cclsp-daemon',
          version: VERSION,
          uptime_s: Math.floor((Date.now() - startedAt) / 1000),
          mcp_sessions: sessions.size,
          unified_tool: tools.length === 1 && tools[0]?.name === 'lsp',
          running_lsp_servers: lspClient.getStatus(),
        });
        return;
      }

      // 2. Fast diagnostics REST endpoint for CLI/Hook clients
      if (urlPath === '/diagnostics' && req.method === 'POST') {
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        const filePath = (body as { file_path?: string } | undefined)?.file_path;
        if (!filePath || typeof filePath !== 'string') {
          sendJson(res, 400, { error: 'Missing required "file_path"' });
          return;
        }
        const absPath = resolve(filePath);
        try {
          const diagnostics = await lspClient.getDiagnostics(absPath);
          const errors = diagnostics.filter((d) => d.severity === 1).length;
          const warnings = diagnostics.filter((d) => d.severity === 2).length;
          sendJson(res, 200, {
            file: absPath,
            count: diagnostics.length,
            errors,
            warnings,
            diagnostics,
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          sendJson(res, msg.includes('No LSP server configured') ? 404 : 500, { error: msg });
        }
        return;
      }

      // 3. Streamable HTTP MCP endpoint (`/mcp`)
      if (urlPath === '/mcp') {
        const sessionIdHeader = req.headers['mcp-session-id'];
        const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;

        if (req.method === 'POST') {
          let body: unknown;
          try {
            body = await readJsonBody(req);
          } catch {
            sendJson(res, 400, {
              jsonrpc: '2.0',
              error: { code: -32700, message: 'Parse error: Invalid JSON' },
              id: null,
            });
            return;
          }

          if (sessionId && sessions.has(sessionId)) {
            const existing = sessions.get(sessionId);
            if (existing) {
              existing.lastUsedAt = Date.now();
              await existing.transport.handleRequest(req, res, body);
              return;
            }
          }

          if (sessionId && !sessions.has(sessionId)) {
            sendJson(res, 404, {
              jsonrpc: '2.0',
              error: { code: -32000, message: 'Session not found' },
              id: null,
            });
            return;
          }

          // New stateful session on initialize request
          if (isInitializeRequest(body)) {
            const transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => randomUUID(),
              enableJsonResponse: true,
              onsessioninitialized: (newSessionId) => {
                sessions.set(newSessionId, { server, transport, lastUsedAt: Date.now() });
                logger.info(`[daemon] MCP session initialized: ${newSessionId}\n`);
              },
            });
            const server = createMcpServerInstance(tools, lspClient);
            transport.onclose = () => {
              if (transport.sessionId) {
                sessions.delete(transport.sessionId);
                logger.info(`[daemon] MCP session closed: ${transport.sessionId}\n`);
              }
            };
            await server.connect(transport);
            await transport.handleRequest(req, res, body);
            return;
          }

          // Stateless one-shot fallback for clients that do not track Mcp-Session-Id
          const statelessTransport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
          });
          const statelessServer = createMcpServerInstance(tools, lspClient);
          res.on('close', () => {
            statelessTransport.close().catch(() => {});
            statelessServer.close().catch(() => {});
          });
          await statelessServer.connect(statelessTransport);
          await statelessTransport.handleRequest(req, res, body);
          return;
        }

        if (req.method === 'GET' || req.method === 'DELETE') {
          if (!sessionId || !sessions.has(sessionId)) {
            sendJson(res, sessionId ? 404 : 400, {
              jsonrpc: '2.0',
              error: { code: -32000, message: sessionId ? 'Session not found' : 'Missing Mcp-Session-Id' },
              id: null,
            });
            return;
          }
          const existing = sessions.get(sessionId);
          if (existing) {
            await existing.transport.handleRequest(req, res);
            if (req.method === 'DELETE') {
              sessions.delete(sessionId);
            }
            return;
          }
        }

        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (error) {
      logger.error(`[daemon] Request error (${req.method} ${urlPath}): ${error}\n`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  });

  const closeAllSessions = async () => {
    clearInterval(sessionPruneTimer);
    for (const { server, transport } of sessions.values()) {
      await transport.close().catch(() => {});
      await server.close().catch(() => {});
    }
    sessions.clear();
  };

  return { httpServer, closeAllSessions };
}

export async function runDaemonCli(argv: string[]): Promise<void> {
  process.env.CCLSP_DAEMON_MODE = '1';
  const opts = parseDaemonArgs(argv);
  const host = opts.host || process.env.CCLSP_DAEMON_HOST || DEFAULT_DAEMON_HOST;
  const envPort = process.env.CCLSP_DAEMON_PORT
    ? Number.parseInt(process.env.CCLSP_DAEMON_PORT, 10)
    : Number.NaN;
  const port = opts.port ?? (Number.isFinite(envPort) ? envPort : DEFAULT_DAEMON_PORT);

  const lspClient = new LSPClient(opts.configPath);

  const allTools: ToolDefinition[] = [
    ...navigationTools,
    ...refactoringTools,
    ...diagnosticsTools,
    ...hoverTools,
    ...symbolTools,
    ...serverTools,
  ];
  const activeTools =
    process.env.CCLSP_UNIFIED_TOOL === '1' ? [createUnifiedLspTool(allTools)] : allTools;

  const { httpServer, closeAllSessions } = createDaemonHttpServer(lspClient, activeTools);

  const shutdown = () => {
    logger.info('[daemon] Shutting down cclsp daemon...\n');
    closeAllSessions()
      .catch(() => {})
      .finally(() => {
        httpServer.close(() => {
          lspClient.dispose();
          process.exit(0);
        });
        setTimeout(() => {
          lspClient.dispose();
          process.exit(0);
        }, 3000).unref();
      });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen);
    httpServer.listen(port, host, () => resolveListen());
  });

  logger.info(
    `[daemon] cclsp daemon v${VERSION} listening on http://${host}:${port}/mcp (health: http://${host}:${port}/healthz, unified_tool=${process.env.CCLSP_UNIFIED_TOOL === '1'})\n`
  );
}
