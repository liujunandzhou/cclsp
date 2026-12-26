import { readFileSync, statSync } from 'node:fs';
import { logger } from '../logger.js';
import { pathToUri } from '../utils.js';
import type { JsonRpcTransport } from './json-rpc.js';

export interface DocumentManagerOptions {
  extensionToLanguage?: Record<string, string>;
  onFileChanged?: (uri: string) => void;
}

/**
 * Manages document lifecycle for a single LSP server.
 *
 * Handles:
 * - Opening files (textDocument/didOpen) with version tracking
 * - Automatic disk-change detection and syncing (textDocument/didChange + didSave)
 * - Syncing file changes (textDocument/didChange) with version increment
 * - Language ID mapping from file extensions (with custom overrides)
 * - Tracking which files are open and their current versions
 */
export class DocumentManager {
  private readonly openFiles = new Set<string>();
  private readonly fileVersions = new Map<string, number>();
  private readonly fileContents = new Map<string, string>();
  private readonly fileStats = new Map<string, { mtimeMs: number; size: number }>();

  constructor(
    private readonly transport: JsonRpcTransport,
    private readonly options: DocumentManagerOptions = {}
  ) {}

  private readFileStat(filePath: string): { mtimeMs: number; size: number } | null {
    try {
      const st = statSync(filePath);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  }

  /**
   * Ensure a file is open in the LSP server and up to date with disk.
   * - If not open: reads the file, sends textDocument/didOpen, and returns true.
   * - If already open and unchanged on disk: returns false.
   * - If already open and modified on disk: sends textDocument/didChange + didSave,
   *   notifies onFileChanged (e.g. to invalidate stale diagnostics), and returns true.
   */
  async ensureOpen(filePath: string): Promise<boolean> {
    if (this.openFiles.has(filePath)) {
      const prevStat = this.fileStats.get(filePath);
      const currStat = this.readFileStat(filePath);

      if (
        prevStat &&
        currStat &&
        prevStat.mtimeMs === currStat.mtimeMs &&
        prevStat.size === currStat.size
      ) {
        logger.debug(`[DEBUG ensureOpen] File already open and unchanged: ${filePath}\n`);
        return false;
      }

      // Stat changed (or unavailable) — read disk content to confirm whether content changed
      try {
        const diskContent = readFileSync(filePath, 'utf-8');
        const prevContent = this.fileContents.get(filePath);
        if (currStat) {
          this.fileStats.set(filePath, currStat);
        }
        if (diskContent === prevContent) {
          logger.debug(`[DEBUG ensureOpen] File already open (content identical): ${filePath}\n`);
          return false;
        }

        logger.debug(`[DEBUG ensureOpen] File changed on disk, syncing: ${filePath}\n`);
        this.sendChange(filePath, diskContent);
        const uri = pathToUri(filePath);
        this.transport.sendNotification('textDocument/didSave', {
          textDocument: { uri },
          text: diskContent,
        });
        this.options.onFileChanged?.(uri);
        return true;
      } catch (error) {
        logger.debug(`[DEBUG ensureOpen] Failed to check disk changes for ${filePath}: ${error}\n`);
        return false;
      }
    }

    logger.debug(`[DEBUG ensureOpen] Opening file: ${filePath}\n`);

    try {
      const fileContent = readFileSync(filePath, 'utf-8');
      const currStat = this.readFileStat(filePath);
      const uri = pathToUri(filePath);
      const languageId = getLanguageId(filePath, this.options.extensionToLanguage);

      logger.debug(
        `[DEBUG ensureOpen] File content length: ${fileContent.length}, languageId: ${languageId}\n`
      );

      this.transport.sendNotification('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId,
          version: 1,
          text: fileContent,
        },
      });

      this.openFiles.add(filePath);
      this.fileVersions.set(filePath, 1);
      this.fileContents.set(filePath, fileContent);
      if (currStat) {
        this.fileStats.set(filePath, currStat);
      }
      logger.debug(`[DEBUG ensureOpen] File opened successfully: ${filePath}\n`);
      return true;
    } catch (error) {
      logger.debug(`[DEBUG ensureOpen] Failed to open file ${filePath}: ${error}\n`);
      throw error;
    }
  }

  /**
   * Send a textDocument/didChange notification with version increment.
   * The file must already be open (call ensureOpen first).
   */
  sendChange(filePath: string, text: string): void {
    const uri = pathToUri(filePath);
    const version = (this.fileVersions.get(filePath) || 1) + 1;
    this.fileVersions.set(filePath, version);
    this.fileContents.set(filePath, text);
    const currStat = this.readFileStat(filePath);
    if (currStat) {
      this.fileStats.set(filePath, currStat);
    }

    this.transport.sendNotification('textDocument/didChange', {
      textDocument: {
        uri,
        version,
      },
      contentChanges: [{ text }],
    });
  }

  /**
   * Check if a file is currently open in the LSP server.
   */
  isOpen(filePath: string): boolean {
    return this.openFiles.has(filePath);
  }

  /**
   * Get the current version number for a file.
   */
  getVersion(filePath: string): number {
    return this.fileVersions.get(filePath) || 0;
  }
}

/**
 * Map file extension to LSP language identifier.
 */
export function getLanguageId(
  filePath: string,
  extensionToLanguage?: Record<string, string>
): string {
  const extension = filePath.split('.').pop()?.toLowerCase();
  if (extension && extensionToLanguage) {
    const custom =
      extensionToLanguage[`.${extension}`] ??
      extensionToLanguage[extension] ??
      extensionToLanguage[`.${filePath.split('.').pop() || ''}`];
    if (custom) {
      return custom;
    }
  }
  const languageMap: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescriptreact',
    js: 'javascript',
    jsx: 'javascriptreact',
    mts: 'typescript',
    cts: 'typescript',
    mjs: 'javascript',
    cjs: 'javascript',
    py: 'python',
    pyi: 'python',
    go: 'go',
    rs: 'rust',
    c: 'c',
    cpp: 'cpp',
    cc: 'cpp',
    cxx: 'cpp',
    h: 'c',
    hpp: 'cpp',
    hxx: 'cpp',
    java: 'java',
    jar: 'java',
    class: 'java',
    cs: 'csharp',
    php: 'php',
    rb: 'ruby',
    swift: 'swift',
    kt: 'kotlin',
    kts: 'kotlin',
    scala: 'scala',
    dart: 'dart',
    lua: 'lua',
    sh: 'shellscript',
    bash: 'shellscript',
    json: 'json',
    yaml: 'yaml',
    yml: 'yaml',
    xml: 'xml',
    html: 'html',
    css: 'css',
    scss: 'scss',
    vue: 'vue',
    svelte: 'svelte',
    tf: 'terraform',
    sql: 'sql',
    graphql: 'graphql',
    gql: 'graphql',
    md: 'markdown',
    tex: 'latex',
    elm: 'elm',
    hs: 'haskell',
    ml: 'ocaml',
    clj: 'clojure',
    fs: 'fsharp',
    r: 'r',
    toml: 'toml',
    zig: 'zig',
  };

  return languageMap[extension || ''] || 'plaintext';
}
