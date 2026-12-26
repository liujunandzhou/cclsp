import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { logger } from '../../logger.js';
import type { LSPServerConfig } from '../../types.js';
import { uriToPath } from '../../utils.js';
import type { InitializeParams, ServerAdapter } from '../types.js';

/**
 * Resolve a valid `tsserver.js` path for typescript-language-server.
 * Checks workspace node_modules first, then cclsp's own installation / Node resolution.
 */
export function resolveTsServerPath(workspaceRoot?: string): string | undefined {
  const candidates: string[] = [];

  if (workspaceRoot) {
    candidates.push(join(workspaceRoot, 'node_modules', 'typescript', 'lib', 'tsserver.js'));
  }

  // Walk up from current script location (works both in src/ and bundled dist/)
  try {
    const req = createRequire(import.meta.url);
    candidates.push(req.resolve('typescript/lib/tsserver.js'));
  } catch {
    // ignore if typescript is not resolvable via module loader
  }

  // Common global npm paths
  if (process.env.NODE_PATH) {
    for (const base of process.env.NODE_PATH.split(':')) {
      if (base) candidates.push(join(base, 'typescript', 'lib', 'tsserver.js'));
    }
  }

  // Check sibling/parent node_modules from cwd
  let dir = process.cwd();
  for (let i = 0; i < 4; i++) {
    candidates.push(join(dir, 'node_modules', 'typescript', 'lib', 'tsserver.js'));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  for (const candidate of candidates) {
    const abs = resolve(candidate);
    if (existsSync(abs)) {
      return abs;
    }
  }

  return undefined;
}

/**
 * Built-in adapter for `typescript-language-server`.
 * Auto-discovers `tsserver.js` when the workspace lacks a local `node_modules/typescript`
 * installation so TypeScript/JavaScript repositories work out of the box.
 */
export class TypeScriptAdapter implements ServerAdapter {
  readonly name = 'typescript';

  matches(config: LSPServerConfig): boolean {
    return config.command.some((cmd) => cmd.includes('typescript-language-server'));
  }

  customizeInitializeParams(params: InitializeParams): InitializeParams {
    const existingOpts =
      (params.initializationOptions as Record<string, unknown> | undefined) ?? {};
    const existingTsServer = existingOpts.tsserver as { path?: string } | undefined;

    if (existingTsServer?.path) {
      return params;
    }

    const workspaceRoot = params.rootUri ? uriToPath(params.rootUri) : undefined;
    const tsServerPath = resolveTsServerPath(workspaceRoot);

    if (!tsServerPath) {
      return params;
    }

    logger.debug(`[TypeScriptAdapter] Auto-detected tsserver.js at: ${tsServerPath}\n`);

    return {
      ...params,
      initializationOptions: {
        ...existingOpts,
        tsserver: {
          ...existingTsServer,
          path: tsServerPath,
        },
      },
    };
  }
}
