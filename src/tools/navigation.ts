import { logger } from '../logger.js';
import type { LSPClient } from '../lsp-client.js';
import { findIdentifierPositionsInFile } from '../lsp/operations.js';
import type { Location } from '../lsp/types.js';
import { formatLocations, resolvePath, textResult, withWarning } from './helpers.js';
import type { ToolDefinition } from './registry.js';

function deduplicateLocations(locations: Location[]): Location[] {
  const seen = new Set<string>();
  const unique: Location[] = [];
  for (const loc of locations) {
    const key = `${loc.uri}:${loc.range.start.line}:${loc.range.start.character}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(loc);
    }
  }
  return unique;
}

export const findDefinitionTool: ToolDefinition = {
  name: 'find_definition',
  description:
    'Find the definition of a symbol by name (works for both declarations and call sites) or by exact 1-indexed line and character position.',
  inputSchema: {
    type: 'object',
    properties: {
      file_path: {
        type: 'string',
        description: 'The path to the file',
      },
      symbol_name: {
        type: 'string',
        description: 'The name of the symbol (optional when line and character are provided)',
      },
      symbol_kind: {
        type: 'string',
        description: 'The kind of symbol (function, class, variable, method, etc.)',
      },
      line: {
        type: 'number',
        description: 'Optional 1-indexed line number (for exact position lookup or narrowing call-site search)',
      },
      character: {
        type: 'number',
        description: 'Optional 1-indexed character position in the line (use together with line for exact goToDefinition)',
      },
    },
    required: ['file_path'],
  },
  handler: async (args, client) => {
    const { file_path, symbol_name, symbol_kind, line, character } = args as {
      file_path: string;
      symbol_name?: string;
      symbol_kind?: string;
      line?: number;
      character?: number;
    };
    const absolutePath = resolvePath(file_path);

    // Mode 1: Exact position lookup (Claude Code goToDefinition parity)
    if (line !== undefined && character !== undefined) {
      const locations = await client.findDefinition(absolutePath, {
        line: line - 1,
        character: character - 1,
      });
      if (locations.length === 0) {
        return textResult(`No definition found at ${file_path}:${line}:${character}`);
      }
      return textResult(
        `Results at ${file_path}:${line}:${character}:\n${formatLocations(deduplicateLocations(locations))}`
      );
    }

    if (!symbol_name) {
      return textResult('Either "symbol_name" or both "line" and "character" must be provided.');
    }

    // Mode 2: Symbol-name lookup via documentSymbol (declarations)
    const result = await client.findSymbolsByName(absolutePath, symbol_name, symbol_kind);
    const { matches: symbolMatches, warning } = result;

    logger.debug(
      `[find_definition] Found ${symbolMatches.length} symbol matches for "${symbol_name}"\n`
    );

    if (symbolMatches.length > 0) {
      const results = [];
      for (const match of symbolMatches) {
        logger.debug(
          `[find_definition] Processing match: ${match.name} (${client.symbolKindToString(match.kind)}) at ${match.position.line}:${match.position.character}\n`
        );
        try {
          const locations = await client.findDefinition(absolutePath, match.position);
          logger.debug(`[find_definition] findDefinition returned ${locations.length} locations\n`);

          if (locations.length > 0) {
            const locationResults = formatLocations(locations);
            results.push(
              `Results for ${match.name} (${client.symbolKindToString(match.kind)}) at ${file_path}:${match.position.line + 1}:${match.position.character + 1}:\n${locationResults}`
            );
          }
        } catch (error) {
          logger.error(`[find_definition] Error processing match: ${error}\n`);
        }
      }

      if (results.length > 0) {
        return textResult(withWarning(warning, results.join('\n\n')));
      }
    }

    // Mode 3: Call-site text fallback when symbol_name is referenced (not declared) in this file
    const identifierPositions = findIdentifierPositionsInFile(absolutePath, symbol_name, line);
    if (identifierPositions.length > 0) {
      const collected: Location[] = [];
      for (const pos of identifierPositions) {
        try {
          const locations = await client.findDefinition(absolutePath, pos);
          collected.push(...locations);
          if (collected.length > 0 && line !== undefined) break;
        } catch {
          // try next occurrence
        }
      }
      const unique = deduplicateLocations(collected);
      if (unique.length > 0) {
        return textResult(
          withWarning(
            warning,
            `Results for ${symbol_name} referenced in ${file_path}:\n${formatLocations(unique)}`
          )
        );
      }
    }

    if (symbolMatches.length === 0) {
      return textResult(
        `No symbols found with name "${symbol_name}"${symbol_kind ? ` and kind "${symbol_kind}"` : ''} in ${file_path}. Please verify the symbol name and ensure the language server is properly configured.`
      );
    }

    return textResult(
      withWarning(
        warning,
        `Found ${symbolMatches.length} symbol(s) but no definitions could be retrieved. Please ensure the language server is properly configured.`
      )
    );
  },
};

export const findReferencesTool: ToolDefinition = {
  name: 'find_references',
  description:
    'Find all references to a symbol across the entire workspace by symbol name (declarations or call sites) or by exact 1-indexed line and character position.',
  inputSchema: {
    type: 'object',
    properties: {
      file_path: {
        type: 'string',
        description: 'The path to the file containing the symbol or a reference to it',
      },
      symbol_name: {
        type: 'string',
        description: 'The name of the symbol (optional when line and character are provided)',
      },
      symbol_kind: {
        type: 'string',
        description: 'The kind of symbol (function, class, variable, method, etc.)',
      },
      line: {
        type: 'number',
        description: 'Optional 1-indexed line number (for exact position lookup or narrowing call-site search)',
      },
      character: {
        type: 'number',
        description: 'Optional 1-indexed character position in the line (use together with line for exact findReferences)',
      },
      include_declaration: {
        type: 'boolean',
        description: 'Whether to include the declaration',
        default: true,
      },
    },
    required: ['file_path'],
  },
  handler: async (args, client) => {
    const {
      file_path,
      symbol_name,
      symbol_kind,
      line,
      character,
      include_declaration = true,
    } = args as {
      file_path: string;
      symbol_name?: string;
      symbol_kind?: string;
      line?: number;
      character?: number;
      include_declaration?: boolean;
    };
    const absolutePath = resolvePath(file_path);

    // Mode 1: Exact position lookup (Claude Code findReferences parity)
    if (line !== undefined && character !== undefined) {
      const locations = await client.findReferences(
        absolutePath,
        { line: line - 1, character: character - 1 },
        include_declaration
      );
      if (locations.length === 0) {
        return textResult(`No references found at ${file_path}:${line}:${character}`);
      }
      return textResult(
        `Results at ${file_path}:${line}:${character}:\n${formatLocations(deduplicateLocations(locations))}`
      );
    }

    if (!symbol_name) {
      return textResult('Either "symbol_name" or both "line" and "character" must be provided.');
    }

    const result = await client.findSymbolsByName(absolutePath, symbol_name, symbol_kind);
    const { matches: symbolMatches, warning } = result;

    if (symbolMatches.length > 0) {
      const results = [];
      for (const match of symbolMatches) {
        try {
          const locations = await client.findReferences(
            absolutePath,
            match.position,
            include_declaration
          );

          if (locations.length > 0) {
            const locationResults = formatLocations(locations);
            results.push(
              `Results for ${match.name} (${client.symbolKindToString(match.kind)}) at ${file_path}:${match.position.line + 1}:${match.position.character + 1}:\n${locationResults}`
            );
          }
        } catch (_error) {
          // Continue trying other symbols if one fails
        }
      }

      if (results.length > 0) {
        return textResult(withWarning(warning, results.join('\n\n')));
      }
    }

    // Call-site text fallback when symbol_name is referenced (not declared) in this file
    const identifierPositions = findIdentifierPositionsInFile(absolutePath, symbol_name, line);
    if (identifierPositions.length > 0) {
      const collected: Location[] = [];
      for (const pos of identifierPositions) {
        try {
          const locations = await client.findReferences(absolutePath, pos, include_declaration);
          collected.push(...locations);
          if (collected.length > 0) break;
        } catch {
          // try next occurrence
        }
      }
      const unique = deduplicateLocations(collected);
      if (unique.length > 0) {
        return textResult(
          withWarning(
            warning,
            `Results for ${symbol_name} referenced in ${file_path}:\n${formatLocations(unique)}`
          )
        );
      }
    }

    if (symbolMatches.length === 0) {
      return textResult(
        withWarning(
          warning,
          `No symbols found with name "${symbol_name}"${symbol_kind ? ` and kind "${symbol_kind}"` : ''} in ${file_path}. Please verify the symbol name and ensure the language server is properly configured.`
        )
      );
    }

    return textResult(
      withWarning(
        warning,
        `Found ${symbolMatches.length} symbol(s) but no references could be retrieved. Please ensure the language server is properly configured.`
      )
    );
  },
};

export const findImplementationTool: ToolDefinition = {
  name: 'find_implementation',
  description:
    'Find implementations of an interface or abstract method. Returns locations of all implementations.',
  inputSchema: {
    type: 'object',
    properties: {
      file_path: {
        type: 'string',
        description: 'The path to the file',
      },
      line: {
        type: 'number',
        description: 'The line number (1-indexed)',
      },
      character: {
        type: 'number',
        description: 'The character position in the line (1-indexed)',
      },
    },
    required: ['file_path', 'line', 'character'],
  },
  handler: async (args, client) => {
    const { file_path, line, character } = args as {
      file_path: string;
      line: number;
      character: number;
    };
    const absolutePath = resolvePath(file_path);

    try {
      const locations = await client.findImplementation(absolutePath, {
        line: line - 1,
        character: character - 1,
      });

      if (locations.length === 0) {
        return textResult(`No implementations found at ${file_path}:${line}:${character}`);
      }

      const locationList = formatLocations(locations);

      return textResult(`Found ${locations.length} implementation(s):\n\n${locationList}`);
    } catch (error) {
      return textResult(
        `Error finding implementations: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  },
};

export const navigationTools: ToolDefinition[] = [
  findDefinitionTool,
  findReferencesTool,
  findImplementationTool,
];
