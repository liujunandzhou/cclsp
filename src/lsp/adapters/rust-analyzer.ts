import type { LSPServerConfig } from '../../types.js';
import type { InitializeParams, ServerAdapter } from '../types.js';

/**
 * Built-in adapter for `rust-analyzer`.
 * Provides extended timeouts for initial Cargo workspace loading and sensible
 * initialization defaults when none are explicitly configured.
 */
export class RustAnalyzerAdapter implements ServerAdapter {
  readonly name = 'rust-analyzer';

  matches(config: LSPServerConfig): boolean {
    return config.command.some((cmd) => cmd.includes('rust-analyzer'));
  }

  customizeInitializeParams(params: InitializeParams): InitializeParams {
    if (params.initializationOptions !== undefined) {
      return params;
    }

    return {
      ...params,
      initializationOptions: {
        checkOnSave: true,
        cargo: {
          buildScripts: { enable: true },
        },
      },
    };
  }

  getTimeout(method: string): number | undefined {
    switch (method) {
      case 'textDocument/definition':
      case 'textDocument/references':
      case 'textDocument/rename':
      case 'textDocument/documentSymbol':
      case 'textDocument/implementation':
      case 'workspace/symbol':
        return 60000;
      default:
        return undefined;
    }
  }
}
