import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractFilePathFromHookPayload,
  formatDiagnosticsSummary,
  parseDiagnosticsArgs,
} from './cli-diagnostics.js';
import type { LSPClient } from './lsp-client.js';
import { RustAnalyzerAdapter } from './lsp/adapters/rust-analyzer.js';
import { TypeScriptAdapter } from './lsp/adapters/typescript.js';
import { DiagnosticsCache } from './lsp/diagnostics.js';
import { DocumentManager } from './lsp/document-manager.js';
import type { JsonRpcTransport } from './lsp/json-rpc.js';
import { ProgressTracker } from './lsp/progress.js';
import { detectProjectRoot } from './lsp/project-root.js';
import { ServerManager } from './lsp/server-manager.js';
import { navigationTools } from './tools/navigation.js';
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
});
