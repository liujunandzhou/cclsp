import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { logger } from '../logger.js';
import { pathToUri } from '../utils.js';
import { VERSION } from '../version.js';
import { adapterRegistry } from './adapters/registry.js';
import { DiagnosticsCache } from './diagnostics.js';
import { DocumentManager } from './document-manager.js';
import { JsonRpcTransport } from './json-rpc.js';
import { type ProgressParams, ProgressTracker } from './progress.js';
import type {
  Diagnostic,
  InitializeParams,
  LSPMessage,
  LSPServerConfig,
  ServerState,
} from './types.js';

/**
 * Manages LSP server process lifecycles.
 *
 * Handles:
 * - Spawning server processes with stdio communication
 * - LSP initialization handshake
 * - Adapter auto-detection and integration
 * - Restart timers and manual restart
 * - Concurrency protection (prevents duplicate server starts)
 * - Process cleanup on dispose
 */
export interface ServerManagerOptions {
  /** Maximum concurrent LSP server instances kept alive (LRU evicted; 0 = unlimited). Default: 3 or CCLSP_MAX_SERVERS. */
  maxServers?: number;
  /** Idle timeout in ms before automatically stopping unused servers (0 = disabled). Default: 15m or CCLSP_IDLE_TIMEOUT_MS. */
  idleTimeoutMs?: number;
}

export class ServerManager {
  private readonly servers: Map<string, ServerState> = new Map();
  private readonly serversStarting: Map<string, Promise<ServerState>> = new Map();
  private readonly crashTracker: Map<string, { count: number; lastCrashAt: number }> = new Map();
  private readonly crashRestartTimers: Map<string, NodeJS.Timeout> = new Map();
  private readonly maxServers: number;
  private readonly idleTimeoutMs: number;

  constructor(options: ServerManagerOptions = {}) {
    const envMax = process.env.CCLSP_MAX_SERVERS;
    const parsedMax = envMax !== undefined ? Number.parseInt(envMax, 10) : Number.NaN;
    this.maxServers =
      options.maxServers ?? (Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : 3);

    const envIdle = process.env.CCLSP_IDLE_TIMEOUT_MS;
    const parsedIdle = envIdle !== undefined ? Number.parseInt(envIdle, 10) : Number.NaN;
    this.idleTimeoutMs =
      options.idleTimeoutMs ??
      (Number.isFinite(parsedIdle) && parsedIdle >= 0 ? parsedIdle : 15 * 60 * 1000);
  }

  private terminateServer(key: string, serverState: ServerState, reason: string): void {
    logger.info(
      `[ServerManager] Stopping LSP server (${reason}): ${serverState.config.command.join(' ')} (root: ${serverState.workspaceRoot || '.'})\n`
    );
    if (serverState.restartTimer) {
      clearTimeout(serverState.restartTimer);
      serverState.restartTimer = undefined;
    }
    const crashTimer = this.crashRestartTimers.get(key);
    if (crashTimer) {
      clearTimeout(crashTimer);
      this.crashRestartTimers.delete(key);
    }
    serverState.progressTracker?.reset();
    // Delete BEFORE killing so exit handler recognizes this as an intentional shutdown
    this.servers.delete(key);
    serverState.process.kill();
  }

  /**
   * Remove servers whose workspace/worktree directory was deleted on disk,
   * or that have exceeded `idleTimeoutMs`.
   */
  pruneStaleServers(activeKey?: string): string[] {
    const removed: string[] = [];
    const now = Date.now();

    for (const [key, state] of [...this.servers.entries()]) {
      if (state.workspaceRoot && !existsSync(state.workspaceRoot)) {
        this.terminateServer(key, state, 'workspace/worktree removed');
        removed.push(key);
        continue;
      }

      if (
        key !== activeKey &&
        this.idleTimeoutMs > 0 &&
        state.lastUsedAt !== undefined &&
        now - state.lastUsedAt > this.idleTimeoutMs
      ) {
        this.terminateServer(key, state, `idle > ${this.idleTimeoutMs}ms`);
        removed.push(key);
      }
    }

    return removed;
  }

  /**
   * Enforce `maxServers` using LRU eviction (least recently used server is stopped first).
   */
  private evictIfAtCapacity(incomingKey: string): void {
    if (this.maxServers <= 0) return;
    while (this.servers.size >= this.maxServers) {
      let oldestKey: string | null = null;
      let oldestTime = Number.POSITIVE_INFINITY;
      for (const [key, state] of this.servers.entries()) {
        if (key === incomingKey) continue;
        const usedAt = state.lastUsedAt ?? state.startTime;
        if (usedAt < oldestTime) {
          oldestTime = usedAt;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      const victim = this.servers.get(oldestKey);
      if (!victim) break;
      this.terminateServer(oldestKey, victim, `LRU eviction (maxServers=${this.maxServers})`);
    }
  }

  /**
   * Get or start a server for the given config.
   * Handles concurrency: if a server is already starting, waits for that instead of starting a duplicate.
   */
  async getServer(serverConfig: LSPServerConfig): Promise<ServerState> {
    const key = JSON.stringify(serverConfig);

    // Clean up deleted worktrees or idle servers first
    this.pruneStaleServers(key);

    // Check if server already exists
    if (this.servers.has(key)) {
      logger.debug('[DEBUG getServer] Using existing server instance\n');
      const server = this.servers.get(key);
      if (!server) {
        throw new Error('Server exists in map but is undefined');
      }
      server.lastUsedAt = Date.now();
      return server;
    }

    // Check if server is currently starting
    if (this.serversStarting.has(key)) {
      logger.debug('[DEBUG getServer] Waiting for server startup in progress\n');
      const startPromise = this.serversStarting.get(key);
      if (!startPromise) {
        throw new Error('Server start promise exists in map but is undefined');
      }
      const started = await startPromise;
      started.lastUsedAt = Date.now();
      return started;
    }

    // Enforce LRU capacity before spawning a new LSP process
    this.evictIfAtCapacity(key);

    // Start new server with concurrency protection
    logger.debug('[DEBUG getServer] Starting new server instance\n');
    const startPromise = this.startServer(serverConfig);
    this.serversStarting.set(key, startPromise);

    try {
      const serverState = await startPromise;
      serverState.lastUsedAt = Date.now();
      this.servers.set(key, serverState);
      this.serversStarting.delete(key);
      logger.debug('[DEBUG getServer] Server started and cached\n');
      return serverState;
    } catch (error) {
      this.serversStarting.delete(key);
      throw error;
    }
  }

  /**
   * Get all currently running servers.
   */
  getRunningServers(): Map<string, ServerState> {
    return this.servers;
  }

  /**
   * Terminate all running servers and clean up resources.
   */
  dispose(): void {
    for (const timer of this.crashRestartTimers.values()) {
      clearTimeout(timer);
    }
    this.crashRestartTimers.clear();
    for (const serverState of this.servers.values()) {
      if (serverState.restartTimer) {
        clearTimeout(serverState.restartTimer);
      }
      serverState.progressTracker?.reset();
      serverState.process.kill();
    }
    this.servers.clear();
  }

  private isPylspServer(serverConfig: LSPServerConfig): boolean {
    return serverConfig.command.some((cmd) => cmd.includes('pylsp'));
  }

  private async startServer(serverConfig: LSPServerConfig): Promise<ServerState> {
    const [command, ...args] = serverConfig.command;
    if (!command) {
      throw new Error('No command specified in server config');
    }
    const workspaceRoot = serverConfig.rootDir || serverConfig.workspaceFolder || process.cwd();
    const childProcess = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: workspaceRoot,
      env: serverConfig.env ? { ...process.env, ...serverConfig.env } : process.env,
    });

    let initializationResolve: (() => void) | undefined;
    const initializationPromise = new Promise<void>((resolve) => {
      initializationResolve = resolve;
    });

    // Auto-detect adapter for this server
    const adapter = adapterRegistry.getAdapter(serverConfig);
    if (adapter) {
      logger.info(
        `Using adapter "${adapter.name}" for server: ${serverConfig.command.join(' ')}\n`
      );
    }

    // Create transport with message handler for non-response messages
    const transport = new JsonRpcTransport(childProcess, (message: LSPMessage) => {
      this.handleMessage(message, serverState);
    });

    const diagnosticsCache = new DiagnosticsCache();
    const progressTracker = new ProgressTracker();
    const documentManager = new DocumentManager(transport, {
      extensionToLanguage: serverConfig.extensionToLanguage,
      workspaceRoot,
      extensions: serverConfig.extensions,
      onFileChanged: (uri) => diagnosticsCache.invalidate(uri),
      onAnyFileChanged: () => diagnosticsCache.invalidateAll(),
    });

    const serverState: ServerState = {
      process: childProcess,
      transport,
      documentManager,
      initialized: false,
      initializationPromise,
      startTime: Date.now(),
      lastUsedAt: Date.now(),
      workspaceRoot,
      config: serverConfig,
      restartTimer: undefined,
      diagnosticsCache,
      progressTracker,
      adapter,
    };

    // Store the resolve function to call when initialized notification is received
    serverState.initializationResolve = initializationResolve;

    childProcess.stderr?.on('data', (data: Buffer) => {
      // Forward LSP server stderr directly to MCP stderr
      process.stderr.write(data);
    });

    // Handle server process exit (intentional restarts already remove from servers map)
    childProcess.on('exit', (code, signal) => {
      const key = JSON.stringify(serverConfig);
      const desc = serverConfig.command.join(' ');
      const wasIntentional = !this.servers.has(key);

      if (!wasIntentional) {
        logger.warn(`LSP server exited unexpectedly: ${desc} (code: ${code}, signal: ${signal})\n`);
      } else {
        logger.debug(`LSP server exited: ${desc} (code: ${code}, signal: ${signal})\n`);
      }

      // Reject any pending requests so callers get errors instead of hanging
      transport.rejectAllPending(`LSP server process exited (code: ${code}, signal: ${signal})`);
      progressTracker.reset();

      // Clean up state so next request triggers a fresh server start
      // (no-op for intentional restarts since restartServer already deleted the key)
      if (serverState.restartTimer) {
        clearTimeout(serverState.restartTimer);
        serverState.restartTimer = undefined;
      }
      this.servers.delete(key);

      // Optional crash auto-restart with circuit breaker (Claude Code `.lsp.json` parity)
      if (!wasIntentional && serverConfig.restartOnCrash) {
        this.scheduleCrashRestart(key, serverConfig, serverState.startTime);
      }
    });

    childProcess.on('error', (error: NodeJS.ErrnoException) => {
      const key = JSON.stringify(serverConfig);
      const desc = serverConfig.command.join(' ');
      const message =
        error.code === 'ENOENT'
          ? `LSP server binary "${command}" not found in PATH. Install it or update your LSP config.`
          : `LSP server process error: ${error.message}`;
      logger.error(`${desc}: ${message}\n`);

      // Reject pending requests and clean up so next request starts fresh
      transport.rejectAllPending(message);
      progressTracker.reset();
      this.servers.delete(key);
    });

    // Initialize the server
    const initializeParams: InitializeParams = {
      processId: childProcess.pid || null,
      clientInfo: { name: 'cclsp', version: VERSION },
      capabilities: {
        textDocument: {
          synchronization: {
            didOpen: true,
            didChange: true,
            didSave: true,
            didClose: true,
          },
          definition: { linkSupport: false },
          implementation: { linkSupport: false },
          references: {
            includeDeclaration: true,
            dynamicRegistration: false,
          },
          rename: { prepareSupport: false },
          callHierarchy: { dynamicRegistration: false },
          documentSymbol: {
            symbolKind: {
              valueSet: [
                1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
                24, 25, 26,
              ],
            },
            hierarchicalDocumentSymbolSupport: true,
          },
          completion: {
            completionItem: {
              snippetSupport: true,
            },
          },
          hover: {},
          signatureHelp: {},
          diagnostic: {
            dynamicRegistration: false,
            relatedDocumentSupport: false,
          },
        },
        workspace: {
          workspaceEdit: {
            documentChanges: true,
          },
          workspaceFolders: true,
          configuration: true,
          didChangeWatchedFiles: { dynamicRegistration: false },
          symbol: {},
        },
        window: {
          workDoneProgress: true,
        },
      },
      rootUri: pathToUri(workspaceRoot),
      workspaceFolders: [
        {
          uri: pathToUri(workspaceRoot),
          name: 'workspace',
        },
      ],
    };

    // Handle initializationOptions with backwards compatibility for pylsp
    if (serverConfig.initializationOptions !== undefined) {
      initializeParams.initializationOptions = serverConfig.initializationOptions;
    } else if (this.isPylspServer(serverConfig)) {
      // Backwards compatibility: provide default pylsp settings when none are specified
      initializeParams.initializationOptions = {
        settings: {
          pylsp: {
            plugins: {
              jedi_completion: { enabled: true },
              jedi_definition: { enabled: true },
              jedi_hover: { enabled: true },
              jedi_references: { enabled: true },
              jedi_signature_help: { enabled: true },
              jedi_symbols: { enabled: true },
              pylint: { enabled: false },
              pycodestyle: { enabled: false },
              pyflakes: { enabled: false },
              yapf: { enabled: false },
              rope_completion: { enabled: false },
            },
          },
        },
      };
    }

    // Allow adapter to customize initialization parameters
    const finalParams = adapter?.customizeInitializeParams
      ? adapter.customizeInitializeParams(initializeParams)
      : initializeParams;

    const initTimeout = serverConfig.startupTimeout ?? 30000;
    await transport.sendRequest('initialize', finalParams, initTimeout);

    // Send the initialized notification after receiving the initialize response.
    // Per LSP spec, servers do not send an `initialized` notification back, so the
    // server is ready as soon as initialize completes and `initialized` is sent.
    transport.sendNotification('initialized', {});

    // Push workspace settings if provided (Claude Code `.lsp.json` `settings` field)
    if (serverConfig.settings !== undefined) {
      transport.sendNotification('workspace/didChangeConfiguration', {
        settings: serverConfig.settings,
      });
    }

    serverState.initialized = true;
    if (serverState.initializationResolve) {
      serverState.initializationResolve();
      serverState.initializationResolve = undefined;
    }

    // Set up auto-restart timer if configured
    this.setupRestartTimer(serverState);

    return serverState;
  }

  private resolveConfigurationSection(settings: unknown, section?: string): unknown {
    if (settings === undefined || settings === null) return {};
    if (!section) return settings;
    const parts = section.split('.');
    let current: unknown = settings;
    for (const part of parts) {
      if (current && typeof current === 'object' && part in (current as Record<string, unknown>)) {
        current = (current as Record<string, unknown>)[part];
      } else {
        return {};
      }
    }
    return current ?? {};
  }

  private handleServerRequest(message: LSPMessage, serverState: ServerState): void {
    if (message.id === undefined || !message.method) return;

    if (message.method === 'workspace/configuration') {
      const params = message.params as { items?: Array<{ section?: string }> } | undefined;
      const items = params?.items ?? [];
      const result = items.map((item) =>
        this.resolveConfigurationSection(serverState.config.settings, item.section)
      );
      serverState.transport.sendMessage({
        jsonrpc: '2.0',
        id: message.id,
        result,
      });
      return;
    }

    if (message.method === 'workspace/workspaceFolders') {
      const workspaceRoot =
        serverState.config.rootDir || serverState.config.workspaceFolder || process.cwd();
      serverState.transport.sendMessage({
        jsonrpc: '2.0',
        id: message.id,
        result: [{ uri: pathToUri(workspaceRoot), name: 'workspace' }],
      });
      return;
    }

    if (message.method === 'window/workDoneProgress/create') {
      const params = message.params as { token?: string | number } | undefined;
      if (params?.token !== undefined) {
        serverState.progressTracker?.registerToken(params.token);
      }
      serverState.transport.sendMessage({
        jsonrpc: '2.0',
        id: message.id,
        result: null,
      });
      return;
    }

    // Acknowledge standard server-initiated requests (client/registerCapability,
    // client/unregisterCapability, etc.) so LSP servers never deadlock waiting for a response.
    serverState.transport.sendMessage({
      jsonrpc: '2.0',
      id: message.id,
      result: null,
    });
  }

  private handleMessage(message: LSPMessage, serverState?: ServerState) {
    // Handle notifications and requests from server
    // (Response correlation is handled by JsonRpcTransport)
    if (message.method && serverState) {
      const { adapter } = serverState;

      // Try adapter-specific handlers first for custom requests
      if (message.id !== undefined && adapter?.handleRequest) {
        adapter
          .handleRequest(message.method, message.params, serverState)
          .then((result) => {
            serverState.transport.sendMessage({
              jsonrpc: '2.0',
              id: message.id,
              result,
            });
          })
          .catch((error) => {
            logger.debug(
              `[DEBUG handleMessage] Adapter did not handle request: ${message.method} - ${error}\n`
            );
            this.handleServerRequest(message, serverState);
          });
        return;
      }

      // Handle server-to-client requests so servers never hang waiting for a reply
      if (message.id !== undefined) {
        this.handleServerRequest(message, serverState);
        return;
      }

      // Try adapter-specific notification handlers
      if (adapter?.handleNotification) {
        const handled = adapter.handleNotification(message.method, message.params, serverState);
        if (handled) {
          return;
        }
      }

      // Standard LSP message handling
      if (message.method === 'initialized') {
        logger.debug('[DEBUG handleMessage] Received initialized notification from server\n');
        serverState.initialized = true;
        // Resolve the initialization promise
        const resolve = serverState.initializationResolve;
        if (resolve) {
          resolve();
          serverState.initializationResolve = undefined;
        }
      } else if (message.method === '$/progress') {
        const params = message.params as ProgressParams;
        serverState.progressTracker?.handleProgress(params);
      } else if (message.method === 'textDocument/publishDiagnostics') {
        // Handle diagnostic notifications from the server
        const params = message.params as {
          uri: string;
          diagnostics: Diagnostic[];
          version?: number;
        };
        if (params?.uri) {
          logger.debug(
            `[DEBUG handleMessage] Received publishDiagnostics for ${params.uri} with ${params.diagnostics?.length || 0} diagnostics${params.version !== undefined ? ` (version: ${params.version})` : ''}\n`
          );
          serverState.diagnosticsCache.update(params.uri, params.diagnostics || [], params.version);
        }
      }
    }
  }

  private scheduleCrashRestart(
    key: string,
    serverConfig: LSPServerConfig,
    lastStartTime: number
  ): void {
    const maxRestarts = serverConfig.maxRestarts ?? 3;
    const now = Date.now();
    const healthyDurationMs = now - lastStartTime;
    const existing = this.crashTracker.get(key);

    // Reset crash counter if server stayed healthy for at least 60 seconds
    const nextCount = healthyDurationMs >= 60_000 ? 1 : (existing?.count ?? 0) + 1;
    this.crashTracker.set(key, { count: nextCount, lastCrashAt: now });

    if (nextCount > maxRestarts) {
      logger.error(
        `LSP server ${serverConfig.command.join(' ')} exceeded maxRestarts (${maxRestarts}); stopping automatic restarts.\n`
      );
      return;
    }

    const backoffMs = Math.min(1000 * 2 ** (nextCount - 1), 15_000);
    logger.warn(
      `Scheduling crash restart #${nextCount}/${maxRestarts} for ${serverConfig.command.join(' ')} in ${backoffMs}ms\n`
    );

    const prevTimer = this.crashRestartTimers.get(key);
    if (prevTimer) clearTimeout(prevTimer);

    const timer = setTimeout(() => {
      this.crashRestartTimers.delete(key);
      this.getServer(serverConfig).catch((error) => {
        logger.error(
          `Automatic crash restart failed for ${serverConfig.command.join(' ')}: ${error}\n`
        );
      });
    }, backoffMs);
    this.crashRestartTimers.set(key, timer);
  }

  private setupRestartTimer(serverState: ServerState): void {
    if (serverState.config.restartInterval && serverState.config.restartInterval > 0) {
      // Minimum interval is 0.1 minutes (6 seconds) for testing, practical minimum is 1 minute
      const minInterval = 0.1;
      const actualInterval = Math.max(serverState.config.restartInterval, minInterval);
      const intervalMs = actualInterval * 60 * 1000; // Convert minutes to milliseconds

      logger.debug(
        `[DEBUG setupRestartTimer] Setting up restart timer for ${actualInterval} minutes\n`
      );

      serverState.restartTimer = setTimeout(() => {
        this.restartServer(serverState);
      }, intervalMs);
    }
  }

  private async restartServer(serverState: ServerState): Promise<void> {
    const key = JSON.stringify(serverState.config);
    logger.info(
      `[DEBUG restartServer] Restarting LSP server for ${serverState.config.command.join(' ')}\n`
    );

    // Clear existing timer
    if (serverState.restartTimer) {
      clearTimeout(serverState.restartTimer);
      serverState.restartTimer = undefined;
    }

    // Terminate old server
    serverState.process.kill();

    // Remove from servers map
    this.servers.delete(key);

    try {
      // Start new server
      const newServerState = await this.startServer(serverState.config);
      this.servers.set(key, newServerState);

      logger.info(
        `[DEBUG restartServer] Successfully restarted LSP server for ${serverState.config.command.join(' ')}\n`
      );
    } catch (error) {
      logger.error(`[DEBUG restartServer] Failed to restart LSP server: ${error}\n`);
    }
  }
}
