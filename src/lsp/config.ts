import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../logger.js';
import type { ClaudeLSPServerEntry, Config, LSPServerConfig } from './types.js';

function isClaudeLspEntry(value: unknown): value is ClaudeLSPServerEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.command === 'string' &&
    obj.extensionToLanguage !== null &&
    typeof obj.extensionToLanguage === 'object' &&
    !Array.isArray(obj.extensionToLanguage)
  );
}

/**
 * Convert a Claude Code `.lsp.json` / `lspServers` map into cclsp LSPServerConfig[].
 */
export function convertClaudeLspServers(
  entries: Record<string, ClaudeLSPServerEntry>
): LSPServerConfig[] {
  const servers: LSPServerConfig[] = [];

  for (const [name, entry] of Object.entries(entries)) {
    if (!isClaudeLspEntry(entry)) continue;
    if (entry.transport && entry.transport !== 'stdio') {
      logger.warn(
        `Skipping Claude LSP server "${name}": unsupported transport "${entry.transport}"\n`
      );
      continue;
    }

    const extensions = Object.keys(entry.extensionToLanguage)
      .map((ext) => ext.replace(/^\./, ''))
      .filter(Boolean);

    if (extensions.length === 0) continue;

    const server: LSPServerConfig = {
      extensions,
      command: [entry.command, ...(entry.args ?? [])],
      extensionToLanguage: entry.extensionToLanguage,
    };

    if (entry.workspaceFolder) {
      server.rootDir = entry.workspaceFolder;
      server.workspaceFolder = entry.workspaceFolder;
    }
    if (entry.env) server.env = entry.env;
    if (entry.initializationOptions !== undefined) {
      server.initializationOptions = entry.initializationOptions;
    }
    if (entry.settings !== undefined) server.settings = entry.settings;
    if (entry.startupTimeout !== undefined) server.startupTimeout = entry.startupTimeout;
    if (entry.restartOnCrash !== undefined) server.restartOnCrash = entry.restartOnCrash;
    if (entry.maxRestarts !== undefined) server.maxRestarts = entry.maxRestarts;

    servers.push(server);
  }

  return servers;
}

/**
 * Parse raw JSON supporting:
 * 1. Standard cclsp.json (`{ servers: [...] }`)
 * 2. Claude Code plugin manifest (`{ lspServers: { ... } }`)
 * 3. Claude Code `.lsp.json` (`{ "<name>": { command, extensionToLanguage, ... } }`)
 */
export function parseConfigObject(raw: unknown): Config {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Config must be a JSON object');
  }

  const obj = raw as Record<string, unknown>;

  if (Array.isArray(obj.servers)) {
    const servers = (obj.servers as LSPServerConfig[]).map((s) => ({
      ...s,
      extensions: s.extensions.map((ext) => ext.replace(/^\./, '')),
      rootDir: s.rootDir ?? s.workspaceFolder,
    }));
    return {
      servers,
      claudePlugins: obj.claudePlugins === true,
    };
  }

  if (obj.lspServers && typeof obj.lspServers === 'object' && !Array.isArray(obj.lspServers)) {
    return {
      servers: convertClaudeLspServers(obj.lspServers as Record<string, ClaudeLSPServerEntry>),
    };
  }

  // Check if top-level entries follow Claude Code `.lsp.json` schema
  const claudeEntries: Record<string, ClaudeLSPServerEntry> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (isClaudeLspEntry(v)) {
      claudeEntries[k] = v;
    }
  }
  if (Object.keys(claudeEntries).length > 0) {
    return {
      servers: convertClaudeLspServers(claudeEntries),
    };
  }

  throw new Error('Config must contain "servers" array, "lspServers" object, or Claude .lsp.json entries');
}

/**
 * Discover enabled LSP plugins from a Claude Code config directory (default `~/.claude`).
 * Reads `settings.json` (`enabledPlugins`), resolves `.lsp.json` in installed plugin paths
 * or `lspServers` from marketplace manifests.
 */
export function loadClaudePluginLspServers(claudeDir = join(homedir(), '.claude')): LSPServerConfig[] {
  const settingsPath = join(claudeDir, 'settings.json');
  if (!existsSync(settingsPath)) return [];

  try {
    const settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) as {
      enabledPlugins?: Record<string, boolean>;
    };
    const enabled = Object.entries(settings.enabledPlugins ?? {})
      .filter(([, on]) => on === true)
      .map(([id]) => id);

    if (enabled.length === 0) return [];

    // Load installed plugin paths if available
    const installedPath = join(claudeDir, 'plugins', 'installed_plugins.json');
    let installedMap: Record<string, Array<{ installPath?: string }>> = {};
    if (existsSync(installedPath)) {
      const installedRaw = JSON.parse(readFileSync(installedPath, 'utf-8')) as {
        plugins?: Record<string, Array<{ installPath?: string }>>;
      };
      installedMap = installedRaw.plugins ?? (installedRaw as unknown as typeof installedMap);
    }

    // Cache marketplace manifests
    const marketplaceCache = new Map<
      string,
      Array<{ name?: string; lspServers?: Record<string, ClaudeLSPServerEntry> }>
    >();

    const discovered: LSPServerConfig[] = [];

    for (const pluginKey of enabled) {
      const [pluginName, marketplaceName] = pluginKey.split('@');
      if (!pluginName) continue;

      let loadedFromPlugin = false;

      // 1. Check `.lsp.json` inside installed plugin directory
      const installs = installedMap[pluginKey];
      if (Array.isArray(installs)) {
        for (const inst of installs) {
          if (!inst?.installPath) continue;
          const lspJsonPath = join(inst.installPath, '.lsp.json');
          if (existsSync(lspJsonPath)) {
            try {
              const parsed = parseConfigObject(JSON.parse(readFileSync(lspJsonPath, 'utf-8')));
              discovered.push(...parsed.servers);
              loadedFromPlugin = true;
              break;
            } catch {
              // ignore malformed plugin .lsp.json
            }
          }
        }
      }

      if (loadedFromPlugin || !marketplaceName) continue;

      // 2. Fallback to marketplace.json `lspServers` declaration
      if (!marketplaceCache.has(marketplaceName)) {
        const mpPath = join(
          claudeDir,
          'plugins',
          'marketplaces',
          marketplaceName,
          '.claude-plugin',
          'marketplace.json'
        );
        if (existsSync(mpPath)) {
          try {
            const mp = JSON.parse(readFileSync(mpPath, 'utf-8')) as {
              plugins?: Array<{ name?: string; lspServers?: Record<string, ClaudeLSPServerEntry> }>;
            };
            marketplaceCache.set(marketplaceName, mp.plugins ?? []);
          } catch {
            marketplaceCache.set(marketplaceName, []);
          }
        } else {
          marketplaceCache.set(marketplaceName, []);
        }
      }

      const mpEntry = marketplaceCache
        .get(marketplaceName)
        ?.find((p) => p.name === pluginName && p.lspServers);
      if (mpEntry?.lspServers) {
        discovered.push(...convertClaudeLspServers(mpEntry.lspServers));
      }
    }

    return discovered;
  } catch (error) {
    logger.debug(`[loadClaudePluginLspServers] Failed to load Claude plugins: ${error}\n`);
    return [];
  }
}

function mergeWithClaudePlugins(base: Config): Config {
  const claudeServers = loadClaudePluginLspServers();
  if (claudeServers.length === 0) return base;

  const coveredExtensions = new Set(base.servers.flatMap((s) => s.extensions));
  const extraServers: LSPServerConfig[] = [];

  for (const server of claudeServers) {
    const uncovered = server.extensions.filter((ext) => !coveredExtensions.has(ext));
    if (uncovered.length > 0) {
      extraServers.push({ ...server, extensions: uncovered });
      for (const ext of uncovered) coveredExtensions.add(ext);
    }
  }

  return {
    ...base,
    servers: [...base.servers, ...extraServers],
  };
}

/**
 * Load configuration from CCLSP_CONFIG_PATH env var, the given configPath,
 * or Claude Code enabled LSP plugins (when CCLSP_USE_CLAUDE_PLUGINS=1).
 * Throws on all error conditions instead of calling process.exit.
 */
export function loadConfig(configPath?: string): Config {
  const useClaudePluginsEnv = process.env.CCLSP_USE_CLAUDE_PLUGINS === '1';

  // First try to load from environment variable (MCP config)
  if (process.env.CCLSP_CONFIG_PATH) {
    logger.info(`Loading config from CCLSP_CONFIG_PATH: ${process.env.CCLSP_CONFIG_PATH}\n`);

    if (!existsSync(process.env.CCLSP_CONFIG_PATH)) {
      throw new Error(
        `Config file specified in CCLSP_CONFIG_PATH does not exist: ${process.env.CCLSP_CONFIG_PATH}`
      );
    }

    try {
      const configData = readFileSync(process.env.CCLSP_CONFIG_PATH, 'utf-8');
      const parsed = parseConfigObject(JSON.parse(configData));
      const config =
        useClaudePluginsEnv || parsed.claudePlugins ? mergeWithClaudePlugins(parsed) : parsed;
      logger.info(`Loaded ${config.servers.length} server configurations from env\n`);
      return config;
    } catch (error) {
      throw new Error(`Failed to load config from CCLSP_CONFIG_PATH: ${error}`);
    }
  }

  // If no explicit configPath, allow pure Claude Code plugin auto-discovery when opted in
  if (!configPath) {
    if (useClaudePluginsEnv) {
      const servers = loadClaudePluginLspServers();
      logger.info(`Loaded ${servers.length} server configurations from Claude Code plugins\n`);
      return { servers, claudePlugins: true };
    }
    throw new Error(
      'configPath is required when CCLSP_CONFIG_PATH environment variable is not set'
    );
  }

  // Try to load from config file
  try {
    logger.info(`Loading config from file: ${configPath}\n`);
    const configData = readFileSync(configPath, 'utf-8');
    const parsed = parseConfigObject(JSON.parse(configData));
    const config =
      useClaudePluginsEnv || parsed.claudePlugins ? mergeWithClaudePlugins(parsed) : parsed;
    logger.info(`Loaded ${config.servers.length} server configurations\n`);
    return config;
  } catch (error) {
    throw new Error(`Failed to load config from ${configPath}: ${error}`);
  }
}
