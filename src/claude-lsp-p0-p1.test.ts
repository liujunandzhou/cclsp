import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractFilePathFromHookPayload,
  formatDiagnosticsSummary,
  parseDiagnosticsArgs,
} from './cli-diagnostics.js';
import { createDaemonHttpServer, parseDaemonArgs } from './daemon.js';
import type { LSPClient } from './lsp-client.js';
import { GoplsAdapter } from './lsp/adapters/gopls.js';
import { RustAnalyzerAdapter } from './lsp/adapters/rust-analyzer.js';
import { TypeScriptAdapter } from './lsp/adapters/typescript.js';
import { DiagnosticsCache } from './lsp/diagnostics.js';
import { DocumentManager } from './lsp/document-manager.js';
import type { JsonRpcTransport } from './lsp/json-rpc.js';
import { ProgressTracker } from './lsp/progress.js';
import { detectProjectRoot, hasProjectRootMarker } from './lsp/project-root.js';
import { ServerManager } from './lsp/server-manager.js';
import type { ServerState } from './lsp/types.js';
import { navigationTools } from './tools/navigation.js';
import { resolvePath } from './tools/helpers.js';
import { symbolTools } from './tools/symbols.js';
import { createUnifiedLspTool } from './tools/unified.js';
import { pathToUri } from './utils.js';

async function writeFile(path: string, content: string): Promise<void> {
  await Bun.write(path, content);
}

describe('P0/P1 Claude LSP parity enhancements', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'cclsp-p0p1-'));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  describe('detectProjectRoot (multi-repo isolation)', () => {
    it('detects Go module root and prefers enclosing go.work', async () => {
      const repo = join(testDir, 'monorepo');
      const mod = join(repo, 'services', 'api');
      const pkg = join(mod, 'internal', 'handler');
      mkdirSync(pkg, { recursive: true });
      await writeFile(join(mod, 'go.mod'), 'module example.com/api\n');
      const goFile = join(pkg, 'main.go');
      await writeFile(goFile, 'package handler\n');

      expect(detectProjectRoot(goFile)).toBe(mod);

      // Adding go.work at monorepo root elevates detection to workspace root
      await writeFile(join(repo, 'go.work'), 'go 1.22\nuse ./services/api\n');
      expect(detectProjectRoot(goFile)).toBe(repo);
    });

    it('prefers Rust [workspace] Cargo.toml over member crate Cargo.toml', async () => {
      const ws = join(testDir, 'tunnelto');
      const memberSrc = join(ws, 'tunnelto', 'src');
      mkdirSync(memberSrc, { recursive: true });
      await writeFile(join(ws, 'Cargo.toml'), '[workspace]\nmembers = ["tunnelto"]\n');
      await writeFile(join(ws, 'tunnelto', 'Cargo.toml'), '[package]\nname = "tunnelto"\n');
      const rsFile = join(memberSrc, 'main.rs');
      await writeFile(rsFile, 'fn main() {}\n');

      expect(detectProjectRoot(rsFile)).toBe(ws);
    });

    it('detects TypeScript tsconfig.json and falls back to .git', async () => {
      const tsRepo = join(testDir, 'web');
      mkdirSync(join(tsRepo, 'src', 'hooks'), { recursive: true });
      await writeFile(join(tsRepo, 'tsconfig.json'), '{}');
      const tsFile = join(tsRepo, 'src', 'hooks', 'useDemo.ts');
      await writeFile(tsFile, 'export const x = 1;\n');
      expect(detectProjectRoot(tsFile)).toBe(tsRepo);

      const gitOnly = join(testDir, 'git-only');
      mkdirSync(join(gitOnly, '.git'), { recursive: true });
      mkdirSync(join(gitOnly, 'nested'), { recursive: true });
      const unknownFile = join(gitOnly, 'nested', 'script.lua');
      await writeFile(unknownFile, 'print("hi")\n');
      expect(detectProjectRoot(unknownFile)).toBe(gitOnly);
    });
  });

  describe('DocumentManager cross-file disk sync & deletion handling', () => {
    it('syncs modified file A when querying file B and sends didChangeWatchedFiles', async () => {
      const transport = {
        sendRequest: jest.fn(),
        sendMessage: jest.fn(),
        sendNotification: jest.fn(),
        rejectAllPending: jest.fn(),
      } as unknown as JsonRpcTransport & { sendNotification: ReturnType<typeof jest.fn> };

      const cache = new DiagnosticsCache();
      const mgr = new DocumentManager(transport, {
        onFileChanged: (uri) => cache.invalidate(uri),
        onAnyFileChanged: () => cache.invalidateAll(),
      });

      const fileA = join(testDir, 'types.ts');
      const fileB = join(testDir, 'main.ts');
      await writeFile(fileA, 'export interface User { id: number; }\n');
      await writeFile(fileB, 'import { User } from "./types";\nexport const u: User = { id: 1 };\n');

      await mgr.ensureOpen(fileA);
      await mgr.ensureOpen(fileB);
      cache.update(pathToUri(fileB), []);

      // Externally modify file A, then query file B
      await writeFile(fileA, 'export interface User { id: string; }\n');
      const future = new Date(Date.now() + 2000);
      utimesSync(fileA, future, future);

      const changed = await mgr.ensureOpen(fileB);
      expect(changed).toBe(true);
      expect(cache.get(pathToUri(fileB))).toBeUndefined();
      expect(transport.sendNotification).toHaveBeenCalledWith('workspace/didChangeWatchedFiles', {
        changes: [{ uri: pathToUri(fileA), type: 2 }],
      });

      // Delete file A on disk -> closes it in LSP and sends Deleted event
      unlinkSync(fileA);
      const deletedChanged = await mgr.ensureOpen(fileB);
      expect(deletedChanged).toBe(true);
      expect(mgr.isOpen(fileA)).toBe(false);
      expect(transport.sendNotification).toHaveBeenCalledWith('textDocument/didClose', {
        textDocument: { uri: pathToUri(fileA) },
      });
      expect(transport.sendNotification).toHaveBeenCalledWith('workspace/didChangeWatchedFiles', {
        changes: [{ uri: pathToUri(fileA), type: 3 }],
      });
    });
  });

  describe('ProgressTracker ($/progress indexing awareness)', () => {
    it('tracks begin/end phases and waits across chained phases', async () => {
      const tracker = new ProgressTracker(40);
      expect(tracker.isBusy()).toBe(false);

      tracker.registerToken('rustAnalyzer/Indexing');
      tracker.handleProgress({
        token: 'rustAnalyzer/Indexing',
        value: { kind: 'begin', title: 'Indexing' },
      });
      expect(tracker.isBusy()).toBe(true);
      expect(tracker.getActiveTitles()).toEqual(['Indexing']);

      const waitPromise = tracker.waitUntilIdle(2000);

      // End phase 1, immediately start phase 2 before settle window expires
      tracker.handleProgress({ token: 'rustAnalyzer/Indexing', value: { kind: 'end' } });
      tracker.handleProgress({
        token: 'rustAnalyzer/Building',
        value: { kind: 'begin', title: 'Building' },
      });
      expect(tracker.isBusy()).toBe(true);

      setTimeout(() => {
        tracker.handleProgress({ token: 'rustAnalyzer/Building', value: { kind: 'end' } });
      }, 60);

      const settled = await waitPromise;
      expect(settled).toBe(true);
      expect(tracker.isBusy()).toBe(false);
    });
  });

  describe('TypeScriptAdapter', () => {
    it('injects tsserver.js path automatically when workspace lacks node_modules/typescript', () => {
      const adapter = new TypeScriptAdapter();
      expect(
        adapter.matches({ extensions: ['ts'], command: ['typescript-language-server', '--stdio'] })
      ).toBe(true);
      expect(adapter.matches({ extensions: ['go'], command: ['gopls'] })).toBe(false);

      const params = adapter.customizeInitializeParams({
        processId: 1,
        clientInfo: { name: 'cclsp', version: '0.7.0' },
        capabilities: {},
        rootUri: pathToUri(testDir),
        workspaceFolders: [{ uri: pathToUri(testDir), name: 'workspace' }],
      });

      const initOpts = params.initializationOptions as { tsserver?: { path?: string } } | undefined;
      expect(initOpts?.tsserver?.path).toContain('tsserver.js');
    });

    it('preserves user-configured tsserver.path', () => {
      const adapter = new TypeScriptAdapter();
      const params = adapter.customizeInitializeParams({
        processId: 1,
        clientInfo: { name: 'cclsp', version: '0.7.0' },
        capabilities: {},
        rootUri: pathToUri(testDir),
        workspaceFolders: [],
        initializationOptions: { tsserver: { path: '/custom/tsserver.js' } },
      });
      const initOpts = params.initializationOptions as { tsserver?: { path?: string } };
      expect(initOpts.tsserver?.path).toBe('/custom/tsserver.js');
    });
  });

  describe('Unified LSP tool (CCLSP_UNIFIED_TOOL=1)', () => {
    it('dispatches operations to underlying tools and handles unknown operations', async () => {
      const unified = createUnifiedLspTool([...navigationTools, ...symbolTools]);
      const mockClient = {
        workspaceSymbol: jest.fn(async () => [
          {
            name: 'MyFunc',
            kind: 12,
            location: {
              uri: pathToUri('/repo/a.go'),
              range: { start: { line: 9, character: 5 }, end: { line: 9, character: 11 } },
            },
          },
        ]),
        symbolKindToString: () => 'function',
      } as unknown as LSPClient;

      const okRes = await unified.handler(
        { operation: 'find_workspace_symbols', query: 'MyFunc' },
        mockClient
      );
      expect(okRes.content[0]?.text).toContain('MyFunc (function) at /repo/a.go:10:6');

      const badRes = await unified.handler({ operation: 'nonexistent_op' }, mockClient);
      expect(badRes.content[0]?.text).toContain('Unknown LSP operation');

      // In daemon mode, a missing relative path should return an actionable absolute-path error
      const prevDaemon = process.env.CCLSP_DAEMON_MODE;
      process.env.CCLSP_DAEMON_MODE = '1';
      try {
        expect(() => resolvePath('relative/missing/file.go')).toThrow(
          'Please pass an absolute file_path instead'
        );
        expect(resolvePath('/abs/path/file.go')).toBe('/abs/path/file.go');
      } finally {
        if (prevDaemon !== undefined) process.env.CCLSP_DAEMON_MODE = prevDaemon;
        else delete process.env.CCLSP_DAEMON_MODE;
      }
    });
  });

  describe('RustAnalyzerAdapter & Diagnostics CLI / Hook helpers', () => {
    it('configures rust-analyzer defaults and extended 60s timeouts', () => {
      const adapter = new RustAnalyzerAdapter();
      expect(adapter.matches({ extensions: ['rs'], command: ['rust-analyzer'] })).toBe(true);
      expect(adapter.matches({ extensions: ['go'], command: ['gopls'] })).toBe(false);
      expect(adapter.getTimeout('textDocument/definition')).toBe(60000);
      expect(adapter.getTimeout('textDocument/references')).toBe(60000);
      expect(adapter.getTimeout('textDocument/hover')).toBeUndefined();

      const customized = adapter.customizeInitializeParams({
        processId: 1,
        clientInfo: { name: 'cclsp', version: '0.7.0' },
        capabilities: {},
        rootUri: pathToUri(testDir),
        workspaceFolders: [],
      });
      expect(customized.initializationOptions).toEqual({
        checkOnSave: true,
        cargo: { buildScripts: { enable: true } },
      });
    });

    it('extracts file paths from Claude Code and Antigravity hook payloads', () => {
      expect(
        extractFilePathFromHookPayload(
          JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/repo/a.go' } })
        )
      ).toBe('/repo/a.go');

      expect(
        extractFilePathFromHookPayload(
          JSON.stringify({ tool_name: 'edit_file', tool_input: { Path: '/repo/b.ts' } })
        )
      ).toBe('/repo/b.ts');

      expect(extractFilePathFromHookPayload('not json')).toBeNull();
      expect(extractFilePathFromHookPayload('{}')).toBeNull();

      expect(parseDiagnosticsArgs(['src/a.ts', '--json', '--hook', '--config', 'c.json'])).toEqual({
        filePath: 'src/a.ts',
        json: true,
        hook: true,
        configPath: 'c.json',
      });

      const formatted = formatDiagnosticsSummary('src/a.ts', [
        {
          severity: 1,
          code: 'TS2322',
          source: 'ts',
          message: "Type 'string' is not assignable to type 'number'",
          range: { start: { line: 4, character: 2 }, end: { line: 4, character: 5 } },
        },
      ]);
      expect(formatted).toContain('[Error] [TS2322] (ts) src/a.ts:5:3');
    });

    it('reports actionable ENOENT error when LSP binary is missing', async () => {
      const manager = new ServerManager();
      await expect(
        manager.getServer({
          extensions: ['fake'],
          command: ['definitely-nonexistent-lsp-binary-xyz-12345'],
          rootDir: testDir,
        })
      ).rejects.toThrow('not found in PATH');
      manager.dispose();
    });
  });

  describe('Multi-repo parent & worktree lifecycle (aidoc optimizations)', () => {
    it('distinguishes multi-repo parent dir from sub-repo / git worktree via hasProjectRootMarker', async () => {
      const parent = join(testDir, 'aidoc');
      const subRepo = join(parent, 'admin_server');
      const worktree = join(parent, 'mino_server_wt');
      mkdirSync(subRepo, { recursive: true });
      mkdirSync(worktree, { recursive: true });
      await writeFile(join(subRepo, 'go.mod'), 'module admin\n');
      await writeFile(join(worktree, '.git'), 'gitdir: ../mino_server/.git/worktrees/mino_server_wt\n');

      expect(hasProjectRootMarker(parent, ['go'])).toBe(false);
      expect(hasProjectRootMarker(subRepo, ['go'])).toBe(true);
      expect(hasProjectRootMarker(worktree, ['go'])).toBe(true);
    });

    it('detects newly created, modified unopened, and deleted files via throttled git status', async () => {
      const repo = join(testDir, 'git-sync-repo');
      mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: repo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });

      const mainGo = join(repo, 'main.go');
      const typesGo = join(repo, 'types.go');
      await writeFile(mainGo, 'package main\n');
      await writeFile(typesGo, 'package main\ntype A int\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

      const transport = {
        sendRequest: jest.fn(),
        sendMessage: jest.fn(),
        sendNotification: jest.fn(),
        rejectAllPending: jest.fn(),
      } as unknown as JsonRpcTransport & { sendNotification: ReturnType<typeof jest.fn> };

      const mgr = new DocumentManager(transport, {
        workspaceRoot: repo,
        extensions: ['go'],
        gitSyncThrottleMs: 1000,
      });

      // Open only main.go (types.go stays unopened) -> baseline git scan emits nothing
      await mgr.ensureOpen(mainGo);
      expect(transport.sendNotification).toHaveBeenCalledTimes(1); // didOpen only

      // Create brand new untracked helper.go AND modify unopened types.go
      const helperGo = join(repo, 'helper.go');
      await writeFile(helperGo, 'package main\nfunc Helper() {}\n');
      await writeFile(typesGo, 'package main\ntype A string\n');

      // Force git sync -> emits Created(1) for helper.go and Changed(2) for types.go
      const events1 = mgr.syncWorkspaceGitChanges(true);
      expect(events1).toContainEqual({ uri: pathToUri(helperGo), type: 1 });
      expect(events1).toContainEqual({ uri: pathToUri(typesGo), type: 2 });

      // Within throttle window, non-forced scan returns [] immediately
      expect(mgr.syncWorkspaceGitChanges(false)).toEqual([]);

      // Delete helper.go -> emits Deleted(3)
      unlinkSync(helperGo);
      const events2 = mgr.syncWorkspaceGitChanges(true);
      expect(events2).toContainEqual({ uri: pathToUri(helperGo), type: 3 });
    });

    it('prunes deleted worktrees and idle servers in ServerManager', () => {
      const wtDir = join(testDir, 'temp-worktree');
      const liveDir = join(testDir, 'live-repo');
      mkdirSync(wtDir, { recursive: true });
      mkdirSync(liveDir, { recursive: true });

      const manager = new ServerManager({ maxServers: 2, idleTimeoutMs: 5000 });
      const killWt = jest.fn();
      const killIdle = jest.fn();
      const killActive = jest.fn();

      const makeState = (root: string, lastUsedAt: number, killFn: ReturnType<typeof jest.fn>): ServerState =>
        ({
          process: { kill: killFn },
          transport: {},
          documentManager: {},
          initialized: true,
          initializationPromise: Promise.resolve(),
          startTime: lastUsedAt,
          lastUsedAt,
          workspaceRoot: root,
          config: { extensions: ['go'], command: ['gopls'], rootDir: root },
          diagnosticsCache: {},
        }) as unknown as ServerState;

      const map = manager.getRunningServers();
      map.set('wt', makeState(wtDir, Date.now(), killWt));
      map.set('idle', makeState(liveDir, Date.now() - 10_000, killIdle));
      map.set('active', makeState(liveDir, Date.now(), killActive));

      // Remove worktree dir from disk
      rmSync(wtDir, { recursive: true, force: true });

      const removed = manager.pruneStaleServers('active');
      expect(removed).toContain('wt');
      expect(removed).toContain('idle');
      expect(removed).not.toContain('active');
      expect(killWt).toHaveBeenCalledTimes(1);
      expect(killIdle).toHaveBeenCalledTimes(1);
      expect(killActive).not.toHaveBeenCalled();
      expect(map.size).toBe(1);

      manager.dispose();
    });
  });

  describe('GoplsAdapter & Shared HTTP Daemon', () => {
    it('gives gopls 60s timeout for heavy cold-start LSP operations', () => {
      const adapter = new GoplsAdapter();
      expect(adapter.matches({ extensions: ['go'], command: ['/usr/local/bin/gopls'] })).toBe(true);
      expect(adapter.matches({ extensions: ['rs'], command: ['rust-analyzer'] })).toBe(false);
      expect(adapter.getTimeout('textDocument/documentSymbol')).toBe(60000);
      expect(adapter.getTimeout('textDocument/definition')).toBe(60000);
      expect(adapter.getTimeout('textDocument/references')).toBe(60000);
      expect(adapter.getTimeout('textDocument/hover')).toBeUndefined();
    });

    it('serves /healthz, /diagnostics, and multi-session Streamable HTTP /mcp', async () => {
      expect(parseDaemonArgs(['--host', '127.0.0.1', '--port', '37800', '--config', 'a.json'])).toEqual({
        host: '127.0.0.1',
        port: 37800,
        configPath: 'a.json',
      });

      const mockClient = {
        getStatus: () => [
          {
            command: ['gopls'],
            extensions: ['go'],
            workspaceRoot: '/repo/a',
            initialized: true,
            lastUsedAt: Date.now(),
          },
        ],
        getDiagnostics: jest.fn(async () => [
          {
            severity: 1,
            message: 'type mismatch',
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
          },
        ]),
        workspaceSymbol: jest.fn(async () => [
          {
            name: 'SharedSym',
            kind: 12,
            location: {
              uri: pathToUri('/repo/a/main.go'),
              range: { start: { line: 2, character: 5 }, end: { line: 2, character: 14 } },
            },
          },
        ]),
        symbolKindToString: () => 'function',
      } as unknown as LSPClient;

      const unified = createUnifiedLspTool([...navigationTools, ...symbolTools]);
      const { httpServer, closeAllSessions } = createDaemonHttpServer(mockClient, [unified]);

      await new Promise<void>((resolveListen) => httpServer.listen(0, '127.0.0.1', resolveListen));
      const addr = httpServer.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}`;

      try {
        // 1. /healthz
        const hzResp = await fetch(`${base}/healthz`);
        expect(hzResp.status).toBe(200);
        const hz = (await hzResp.json()) as { ok: boolean; unified_tool: boolean; running_lsp_servers: unknown[] };
        expect(hz.ok).toBe(true);
        expect(hz.unified_tool).toBe(true);
        expect(hz.running_lsp_servers).toHaveLength(1);

        // 2. /diagnostics
        const diagResp = await fetch(`${base}/diagnostics`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file_path: '/repo/a/main.go' }),
        });
        expect(diagResp.status).toBe(200);
        const diag = (await diagResp.json()) as { errors: number; count: number };
        expect(diag.errors).toBe(1);
        expect(diag.count).toBe(1);

        // 3. /mcp stateful session initialize -> tools/list -> tools/call
        const initResp = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2024-11-05',
              capabilities: {},
              clientInfo: { name: 'test-client', version: '1.0' },
            },
          }),
        });
        expect(initResp.status).toBe(200);
        const sessionId = initResp.headers.get('mcp-session-id');
        expect(sessionId).toBeTruthy();

        const callResp = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'mcp-session-id': sessionId || '',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'lsp',
              arguments: { operation: 'find_workspace_symbols', query: 'SharedSym' },
            },
          }),
        });
        expect(callResp.status).toBe(200);
        const callJson = (await callResp.json()) as {
          result: { content: Array<{ text: string }> };
        };
        expect(callJson.result.content[0]?.text).toContain('SharedSym (function)');
      } finally {
        await closeAllSessions();
        await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
      }
    });
  });
});
