import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Location } from '../lsp/types.js';
import { uriToPath } from '../utils.js';
import type { ToolResult } from './registry.js';

export function resolvePath(filePath: string): string {
  const resolved = resolve(filePath);
  if (
    process.env.CCLSP_DAEMON_MODE === '1' &&
    !isAbsolute(filePath) &&
    !existsSync(resolved)
  ) {
    throw new Error(
      `Relative file_path "${filePath}" could not be found in shared cclsp daemon (cwd: "${process.cwd()}"). Please pass an absolute file_path instead.`
    );
  }
  return resolved;
}

export function formatLocations(locations: Location[]): string {
  return locations
    .map((loc) => {
      const filePath = uriToPath(loc.uri);
      const { start } = loc.range;
      return `${filePath}:${start.line + 1}:${start.character + 1}`;
    })
    .join('\n');
}

export function textResult(text: string): ToolResult {
  return {
    content: [{ type: 'text', text }],
  };
}

export function withWarning(warning: string | undefined, text: string): string {
  return warning ? `${warning}\n\n${text}` : text;
}
