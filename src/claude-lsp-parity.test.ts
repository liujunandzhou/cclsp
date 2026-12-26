import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LSPClient } from './lsp-client.js';
import {
  convertClaudeLspServers,
  loadClaudePluginLspServers,
  loadConfig,
  parseConfigObject,
} from './lsp/config.js';
import { DiagnosticsCache } from './lsp/diagnostics.js';
import { DocumentManager, getLanguageId } from './lsp/document-manager.js';
import { JsonRpcTransport } from './lsp/json-rpc.js';
import { findIdentifierPositionsInFile } from './lsp/operations.js';
import { SymbolKind } from './lsp/types.js';
import { findDefinitionTool, findReferencesTool } from './tools/navigation.js';
import { getDocumentSymbolsTool } from './tools/symbols.js';

async function writeFile(path: string, content: string): Promise<void> {
  await Bun.write(path, content);
}

describe('Claude Code LSP parity features', () => {
  let testDir: string;
  let savedConfigEnv: string | undefined;
  let savedClaudePluginsEnv: string | undefined;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'cclsp-claude-parity-'));
    savedConfigEnv = process.env.CCLSP_CONFIG_PATH;
    savedClaudePluginsEnv = process.env.CCLSP_USE_CLAUDE_PLUGINS;
    process.env.CCLSP_CONFIG_PATH = '';
    process.env.CCLSP_USE_CLAUDE_PLUGINS = '';
  });

  afterEach(() => {
    if (savedConfigEnv !== undefined) {
      process.env.CCLSP_CONFIG_PATH = savedConfigEnv;
    } else {
      delete process.env.CCLSP_CONFIG_PATH;
    }
    if (savedClaudePluginsEnv !== undefined) {
      process.env.CCLSP_USE_CLAUDE_PLUGINS = savedClaudePluginsEnv;
    } else {
      delete process.env.CCLSP_USE_CLAUDE_PLUGINS;
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  describe('Claude Code .lsp.json & plugin config support', () => {
    it('converts Claude .lsp.json entries with args, env, settings, and startupTimeout', () => {
      const servers = convertClaudeLspServers({
        gopls: {
          command: 'gopls',
          args: ['serve'],
          extensionToLanguage: { '.go': 'go' },
          env: { GOFLAGS: '-mod=readonly' },
          settings: { gopls: { staticcheck: true } },
          startupTimeout: 15000,
          workspaceFolder: '/repo',
        },
        skippedSocket: {
          command: 'foo',
          transport: 'socket',
          extensionToLanguage: { '.foo': 'foo' },
        },
      });

      expect(servers).toHaveLength(1);
      expect(servers[0]).toEqual({
        extensions: ['go'],
        command: ['gopls', 'serve'],
        extensionToLanguage: { '.go': 'go' },
        rootDir: '/repo',
        workspaceFolder: '/repo',
        env: { GOFLAGS: '-mod=readonly' },
        settings: { gopls: { staticcheck: true } },
        startupTimeout: 15000,
      });
    });

    it('parses Claude .lsp.json and lspServers manifest formats via loadConfig', async () => {
      const lspJsonPath = join(testDir, '.lsp.json');
      await writeFile(
        lspJsonPath,
        JSON.stringify({
          typescript: {
            command: 'typescript-language-server',
            args: ['--stdio'],
            extensionToLanguage: { '.ts': 'typescript', '.tsx': 'typescriptreact' },
          },
        })
      );

      const loaded = loadConfig(lspJsonPath);
      expect(loaded.servers).toHaveLength(1);
      expect(loaded.servers[0]?.command).toEqual(['typescript-language-server', '--stdio']);
      expect(loaded.servers[0]?.extensions).toEqual(['ts', 'tsx']);

      const wrapped = parseConfigObject({
        lspServers: {
          pyright: {
            command: 'pyright-langserver',
            args: ['--stdio'],
            extensionToLanguage: { '.py': 'python' },
          },
        },
      });
      expect(wrapped.servers).toHaveLength(1);
      expect(wrapped.servers[0]?.extensions).toEqual(['py']);
    });

    it('discovers enabled LSP plugins from a Claude directory (.lsp.json + marketplace.json)', async () => {
      const claudeDir = join(testDir, '.claude');
      const pluginInstallDir = join(claudeDir, 'plugins', 'cache', 'mp', 'custom-lsp', '1.0.0');
      const mpDir = join(claudeDir, 'plugins', 'marketplaces', 'official', '.claude-plugin');
      mkdirSync(pluginInstallDir, { recursive: true });
      mkdirSync(mpDir, { recursive: true });

      await writeFile(
        join(claudeDir, 'settings.json'),
        JSON.stringify({
          enabledPlugins: {
            'custom-lsp@mp': true,
            'gopls-lsp@official': true,
            'disabled-lsp@official': false,
          },
        })
      );

      await writeFile(
        join(claudeDir, 'plugins', 'installed_plugins.json'),
        JSON.stringify({
          plugins: {
            'custom-lsp@mp': [{ installPath: pluginInstallDir }],
          },
        })
      );

      await writeFile(
        join(pluginInstallDir, '.lsp.json'),
        JSON.stringify({
          custom: {
            command: 'custom-ls',
            args: ['--stdio'],
            extensionToLanguage: { '.cst': 'custom' },
          },
        })
      );

      await writeFile(
        join(mpDir, 'marketplace.json'),
        JSON.stringify({
          plugins: [
            {
              name: 'gopls-lsp',
              lspServers: {
                gopls: {
                  command: 'gopls',
                  extensionToLanguage: { '.go': 'go' },
                },
              },
            },
            {
              name: 'disabled-lsp',
              lspServers: {
                py: {
                  command: 'pyright-langserver',
                  extensionToLanguage: { '.py': 'python' },
                },
              },
            },
          ],
        })
      );

      const servers = loadClaudePluginLspServers(claudeDir);
      expect(servers).toHaveLength(2);
      expect(servers.map((s) => s.command)).toEqual([['custom-ls', '--stdio'], ['gopls']]);
    });
  });

  describe('DocumentManager automatic disk-change sync', () => {
    it('syncs disk modifications automatically via didChange + didSave and invalidates diagnostics', async () => {
      const transport = {
        sendRequest: jest.fn(),
        sendMessage: jest.fn(),
        sendNotification: jest.fn(),
        rejectAllPending: jest.fn(),
      } as unknown as JsonRpcTransport & { sendNotification: ReturnType<typeof jest.fn> };

      const cache = new DiagnosticsCache();
      const changedUris: string[] = [];
      const mgr = new DocumentManager(transport, {
        extensionToLanguage: { '.custom': 'mylang' },
        onFileChanged: (uri) => {
          changedUris.push(uri);
          cache.invalidate(uri);
        },
      });

      const filePath = join(testDir, 'sample.custom');
      await writeFile(filePath, 'const a = 1;');

      expect(getLanguageId(filePath, { '.custom': 'mylang' })).toBe('mylang');
      expect(await mgr.ensureOpen(filePath)).toBe(true);
      expect(mgr.getVersion(filePath)).toBe(1);

      // Unchanged file returns false with no extra notifications
      expect(await mgr.ensureOpen(filePath)).toBe(false);
      expect(transport.sendNotification).toHaveBeenCalledTimes(1);

      // Simulate external edit on disk (bump mtime to avoid same-ms FS resolution)
      const uri = `file://${filePath}`;
      cache.update(uri, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'old error' }]);
      await writeFile(filePath, 'const a = 2; // edited');
      const future = new Date(Date.now() + 2000);
      utimesSync(filePath, future, future);

      expect(await mgr.ensureOpen(filePath)).toBe(true);
      expect(mgr.getVersion(filePath)).toBe(2);
      expect(transport.sendNotification).toHaveBeenCalledWith(
        'textDocument/didChange',
        expect.objectContaining({
          textDocument: expect.objectContaining({ version: 2 }),
          contentChanges: [{ text: 'const a = 2; // edited' }],
        })
      );
      expect(transport.sendNotification).toHaveBeenCalledWith(
        'textDocument/didSave',
        expect.objectContaining({ text: 'const a = 2; // edited' })
      );
      expect(changedUris).toHaveLength(1);
      expect(cache.get(uri)).toBeUndefined();
    });
  });

  describe('Call-site navigation, position mode, and get_document_symbols', () => {
    it('finds identifier call-site positions in file while skipping full-line comments', async () => {
      const filePath = join(testDir, 'main.go');
      await writeFile(
        filePath,
        [
          'package main',
          '// Load is mentioned in a comment',
          'func main() {',
          '  s, err := state.Load(home, env)',
          '  _ = LoadMore()',
          '}',
        ].join('\n')
      );

      const positions = findIdentifierPositionsInFile(filePath, 'Load');
      expect(positions).toEqual([{ line: 3, character: 18 }]);

      const lineScoped = findIdentifierPositionsInFile(filePath, 'Load', 4);
      expect(lineScoped).toEqual([{ line: 3, character: 18 }]);
    });

    it('supports position mode and call-site fallback in find_definition & find_references', async () => {
      const filePath = join(testDir, 'caller.ts');
      await writeFile(filePath, 'import { helper } from "./lib";\nhelper();\n');

      const mockClient = {
        findSymbolsByName: jest.fn(async () => ({ matches: [] })),
        findDefinition: jest.fn(async () => [
          {
            uri: `file://${join(testDir, 'lib.ts')}`,
            range: { start: { line: 4, character: 0 }, end: { line: 4, character: 6 } },
          },
        ]),
        findReferences: jest.fn(async () => [
          {
            uri: `file://${filePath}`,
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 6 } },
          },
        ]),
        symbolKindToString: jest.fn(() => 'function'),
      } as unknown as LSPClient;

      // Exact position mode
      const posRes = await findDefinitionTool.handler(
        { file_path: filePath, line: 2, character: 1 },
        mockClient
      );
      expect(posRes.content[0]?.text).toContain('lib.ts:5:1');
      expect(mockClient.findDefinition).toHaveBeenCalledWith(filePath, { line: 1, character: 0 });

      // Call-site symbol_name fallback
      const symRes = await findDefinitionTool.handler(
        { file_path: filePath, symbol_name: 'helper', line: 2 },
        mockClient
      );
      expect(symRes.content[0]?.text).toContain('lib.ts:5:1');

      // find_references exact position mode
      const refRes = await findReferencesTool.handler(
        { file_path: filePath, line: 2, character: 1 },
        mockClient
      );
      expect(refRes.content[0]?.text).toContain('caller.ts:2:1');
    });

    it('formats hierarchical document symbols via get_document_symbols', async () => {
      const filePath = join(testDir, 'mod.ts');
      const mockClient = {
        getDocumentSymbols: jest.fn(async () => [
          {
            name: 'Service',
            kind: SymbolKind.Class,
            range: { start: { line: 0, character: 0 }, end: { line: 10, character: 1 } },
            selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 13 } },
            children: [
              {
                name: 'run',
                kind: SymbolKind.Method,
                detail: '() => Promise<void>',
                range: { start: { line: 2, character: 2 }, end: { line: 5, character: 3 } },
                selectionRange: {
                  start: { line: 2, character: 8 },
                  end: { line: 2, character: 11 },
                },
              },
            ],
          },
        ]),
        symbolKindToString: jest.fn((kind: SymbolKind) =>
          kind === SymbolKind.Class ? 'class' : 'method'
        ),
      } as unknown as LSPClient;

      const res = await getDocumentSymbolsTool.handler({ file_path: filePath }, mockClient);
      const text = res.content[0]?.text ?? '';
      expect(text).toContain('• Service (class) at line 1:7');
      expect(text).toContain('  • run (method) at line 3:9 — () => Promise<void>');
    });
  });

  describe('JsonRpcTransport UTF-8 framing & server-request ID isolation', () => {
    it('handles multi-byte UTF-8 payloads and does not confuse server requests with client responses', async () => {
      const stdout = new EventEmitter();
      const stdinWrites: string[] = [];
      const mockProc = {
        stdout,
        stdin: { write: (chunk: string) => stdinWrites.push(chunk) },
      } as unknown as import('node:child_process').ChildProcess;

      const serverMessages: Array<{ id?: number | string; method?: string }> = [];
      const transport = new JsonRpcTransport(mockProc, (msg) => serverMessages.push(msg));

      const frame = (obj: unknown) => {
        const json = JSON.stringify(obj);
        return Buffer.from(`Content-Length: ${Buffer.byteLength(json, 'utf-8')}\r\n\r\n${json}`, 'utf-8');
      };

      // Client sends request id=1
      const pending = transport.sendRequest('textDocument/prepareCallHierarchy', {});

      // Server sends server-to-client request ALSO with id=1 (must NOT resolve client's pending request!)
      stdout.emit('data', frame({ jsonrpc: '2.0', id: 1, method: 'workspace/configuration', params: { items: [] } }));

      // Server sends multi-byte UTF-8 response for client's request id=1
      stdout.emit('data', frame({ jsonrpc: '2.0', id: 1, result: [{ name: '中文函数\u00a0—\u00a0demo' }] }));

      const resolved = (await pending) as Array<{ name: string }>;
      expect(resolved[0]?.name).toBe('中文函数\u00a0—\u00a0demo');
      expect(serverMessages).toHaveLength(1);
      expect(serverMessages[0]?.method).toBe('workspace/configuration');
    });
  });
});
