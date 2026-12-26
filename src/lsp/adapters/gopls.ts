import type { LSPServerConfig } from '../../types.js';
import type { ServerAdapter } from '../types.js';

/**
 * Built-in adapter for `gopls`.
 * Provides extended 60s timeouts for cold-start `packages.Load` on large Go
 * repositories and monorepos (e.g. multi-thousand-file internal services).
 */
export class GoplsAdapter implements ServerAdapter {
  readonly name = 'gopls';

  matches(config: LSPServerConfig): boolean {
    return config.command.some((cmd) => cmd === 'gopls' || cmd.endsWith('/gopls') || cmd.endsWith('\\gopls.exe'));
  }

  getTimeout(method: string): number | undefined {
    switch (method) {
      case 'textDocument/documentSymbol':
      case 'textDocument/definition':
      case 'textDocument/references':
      case 'textDocument/implementation':
      case 'textDocument/rename':
      case 'textDocument/prepareCallHierarchy':
      case 'workspace/symbol':
        return 60000;
      default:
        return undefined;
    }
  }
}
