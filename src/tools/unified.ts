import type { ToolDefinition } from './registry.js';
import { textResult } from './helpers.js';

/**
 * Wrap all individual LSP tools into a single Claude-Code-style `lsp` tool
 * (enabled via `CCLSP_UNIFIED_TOOL=1`) to minimize MCP schema token overhead.
 */
export function createUnifiedLspTool(tools: ToolDefinition[]): ToolDefinition {
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const operations = tools.map((t) => t.name);

  return {
    name: 'lsp',
    description:
      'Unified Language Server Protocol (LSP) tool. Choose an operation to navigate definitions/references/implementations, inspect hover/symbols/call hierarchy/diagnostics, rename symbols, or restart servers.',
    inputSchema: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: operations,
          description: 'LSP operation to execute',
        },
        file_path: {
          type: 'string',
          description:
            'Absolute path to the source file (required for file-scoped operations; also recommended for find_workspace_symbols to scope to a specific repo/worktree)',
        },
        symbol_name: {
          type: 'string',
          description: 'Symbol name (for find_definition, find_references, rename_symbol)',
        },
        symbol_kind: {
          type: 'string',
          description: 'Optional symbol kind filter (function, class, method, variable, etc.)',
        },
        line: {
          type: 'number',
          description: '1-indexed line number',
        },
        character: {
          type: 'number',
          description: '1-indexed character column',
        },
        query: {
          type: 'string',
          description: 'Search query (for find_workspace_symbols)',
        },
        new_name: {
          type: 'string',
          description: 'New identifier name (for rename_symbol / rename_symbol_strict)',
        },
        dry_run: {
          type: 'boolean',
          description: 'Preview edits without modifying files (for rename operations)',
        },
        include_declaration: {
          type: 'boolean',
          description: 'Include declaration in find_references (default true)',
        },
        extensions: {
          type: 'array',
          items: { type: 'string' },
          description: 'File extensions to restart (for restart_server; omit to restart all)',
        },
      },
      required: ['operation'],
    },
    handler: async (args, client) => {
      const { operation, ...rest } = args as { operation?: string } & Record<string, unknown>;
      if (!operation) {
        return textResult(`Missing required "operation". Valid operations: ${operations.join(', ')}`);
      }
      const target = toolMap.get(operation);
      if (!target) {
        return textResult(
          `Unknown LSP operation "${operation}". Valid operations: ${operations.join(', ')}`
        );
      }
      return target.handler(rest, client);
    },
  };
}
