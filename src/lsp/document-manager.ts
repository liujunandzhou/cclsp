import { readFileSync, statSync } from 'node:fs';
import { logger } from '../logger.js';
import { pathToUri } from '../utils.js';
import type { JsonRpcTransport } from './json-rpc.js';

export interface DocumentManagerOptions {
  extensionToLanguage?: Record<string, string>;
  onFileChanged?: (uri: string) => void;
  onAnyFileChanged?: (changedUris: string[]) => void;
}

/**
 * Manages document lifecycle for a single LSP server.
 *
 * Handles:
 * - Opening files (textDocument/didOpen) with version tracking
 * - Automatic single-file and cross-file disk-change detection & syncing
 *   (textDocument/didChange + didSave + didClose + workspace/didChangeWatchedFiles)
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
   * Scan all currently open files on disk and sync any modified or deleted ones.
   * Uses fast statSync checks so unchanged files cost near-zero overhead.
   * Returns list of URIs that changed or were deleted.
   */
  syncAllOpenFiles(): string[] {
    const watchedEvents: Array<{ uri: string; type: number }> = [];
    const changedUris: string[] = [];

    for (const openPath of [...this.openFiles]) {
      const prevStat = this.fileStats.get(openPath);
      const currStat = this.readFileStat(openPath);

      // File deleted from disk
      if (!currStat && prevStat) {
        const uri = pathToUri(openPath);
        logger.debug(`[DEBUG syncAllOpenFiles] File deleted on disk, closing: ${openPath}\n`);
        this.transport.sendNotification('textDocument/didClose', {
          textDocument: { uri },
        });
        this.openFiles.delete(openPath);
        this.fileVersions.delete(openPath);
        this.fileContents.delete(openPath);
        this.fileStats.delete(openPath);
        watchedEvents.push({ uri, type: 3 }); // FileChangeType.Deleted
        changedUris.push(uri);
        this.options.onFileChanged?.(uri);
        continue;
      }

      if (
        prevStat &&
        currStat &&
        prevStat.mtimeMs === currStat.mtimeMs &&
        prevStat.size === currStat.size
      ) {
        continue;
      }

      try {
        const diskContent = readFileSync(openPath, 'utf-8');
        const prevContent = this.fileContents.get(openPath);
        if (currStat) {
          this.fileStats.set(openPath, currStat);
        }
        if (diskContent === prevContent) {
          continue;
        }

        const uri = pathToUri(openPath);
        logger.debug(`[DEBUG syncAllOpenFiles] File changed on disk, syncing: ${openPath}\n`);
        this.sendChange(openPath, diskContent);
        this.transport.sendNotification('textDocument/didSave', {
          textDocument: { uri },
          text: diskContent,
        });
        watchedEvents.push({ uri, type: 2 }); // FileChangeType.Changed
        changedUris.push(uri);
        this.options.onFileChanged?.(uri);
      } catch (error) {
        logger.debug(`[DEBUG syncAllOpenFiles] Failed checking ${openPath}: ${error}\n`);
      }
    }

    if (watchedEvents.length > 0) {
      this.transport.sendNotification('workspace/didChangeWatchedFiles', {
        changes: watchedEvents,
      });
      this.options.onAnyFileChanged?.(changedUris);
    }

    return changedUris;
  }

  /**
   * Ensure a file is open in the LSP server and all open files are up to date with disk.
   * - First syncs any open files that were modified or deleted on disk.
   * - If `filePath` is not open: reads the file, sends textDocument/didOpen, and returns true.
   * - If `filePath` is already open: returns true iff any open file changed on disk, else false.
   */
  async ensureOpen(filePath: string): Promise<boolean> {
    const changedUris = this.syncAllOpenFiles();

    if (this.openFiles.has(filePath)) {
      if (changedUris.length > 0) {
        logger.debug(
          `[DEBUG ensureOpen] Synced ${changedUris.length} changed open file(s) before accessing ${filePath}\n`
        );
        return true;
      }
      logger.debug(`[DEBUG ensureOpen] File already open and unchanged: ${filePath}\n`);
      return false;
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
