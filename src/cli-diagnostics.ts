import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { LSPClient } from './lsp-client.js';
import type { Diagnostic } from './lsp/types.js';

export interface DiagnosticsCliOptions {
  filePath?: string;
  configPath?: string;
  daemonUrl?: string;
  noDaemon?: boolean;
  json?: boolean;
  hook?: boolean;
}

/**
 * Extract an edited file path from Claude Code (`PostToolUse`) or Antigravity (`AfterTool`)
 * hook JSON stdin payloads.
 */
export function extractFilePathFromHookPayload(rawJson: string): string | null {
  const trimmed = rawJson.trim();
  if (!trimmed) return null;

  try {
    const payload = JSON.parse(trimmed) as Record<string, unknown>;
    const toolInput =
      (payload.tool_input as Record<string, unknown> | undefined) ??
      (payload.toolInput as Record<string, unknown> | undefined) ??
      (payload.input as Record<string, unknown> | undefined) ??
      payload;

    const candidates = [
      toolInput.file_path,
      toolInput.filePath,
      toolInput.Path,
      toolInput.path,
      toolInput.target_file,
    ];

    for (const c of candidates) {
      if (typeof c === 'string' && c.trim().length > 0) {
        return c.trim();
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function formatDiagnosticsSummary(filePath: string, diagnostics: Diagnostic[]): string {
  const severityMap: Record<number, string> = {
    1: 'Error',
    2: 'Warning',
    3: 'Info',
    4: 'Hint',
  };

  const lines = diagnostics.map((diag) => {
    const sev = diag.severity ? severityMap[diag.severity] || 'Unknown' : 'Unknown';
    const code = diag.code ? ` [${diag.code}]` : '';
    const source = diag.source ? ` (${diag.source})` : '';
    const { start } = diag.range;
    return `- [${sev}]${code}${source} ${filePath}:${start.line + 1}:${start.character + 1}: ${diag.message}`;
  });

  return `LSP diagnostics for ${filePath} (${diagnostics.length}):\n${lines.join('\n')}`;
}

export function parseDiagnosticsArgs(argv: string[]): DiagnosticsCliOptions {
  const opts: DiagnosticsCliOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--hook') {
      opts.hook = true;
    } else if (arg === '--no-daemon') {
      opts.noDaemon = true;
    } else if (arg === '--daemon-url' && argv[i + 1]) {
      opts.daemonUrl = argv[++i];
    } else if (arg === '--config' && argv[i + 1]) {
      opts.configPath = argv[++i];
    } else if (arg && !arg.startsWith('-') && !opts.filePath) {
      opts.filePath = arg;
    }
  }
  return opts;
}

async function tryDaemonDiagnostics(
  absolutePath: string,
  daemonUrl: string
): Promise<{ status: number; diagnostics?: Diagnostic[]; error?: string } | null> {
  const endpoint = daemonUrl.replace(/\/+$/, '').endsWith('/diagnostics')
    ? daemonUrl.replace(/\/+$/, '')
    : `${daemonUrl.replace(/\/+$/, '')}/diagnostics`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 65000);
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file_path: absolutePath }),
        signal: controller.signal,
      });
      const data = (await resp.json()) as { diagnostics?: Diagnostic[]; error?: string };
      return { status: resp.status, diagnostics: data.diagnostics, error: data.error };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

/**
 * Run one-shot LSP diagnostics on a file (CLI or PostToolUse/AfterTool hook).
 * In `--hook` mode: stays silent and returns exitCode 0 when clean or when no LSP matches.
 */
export async function runDiagnosticsCli(argv: string[]): Promise<number> {
  const opts = parseDiagnosticsArgs(argv);

  let targetFile = opts.filePath;
  if (!targetFile && opts.hook) {
    try {
      const stdinText = readFileSync(0, 'utf-8');
      targetFile = extractFilePathFromHookPayload(stdinText) ?? undefined;
    } catch {
      targetFile = undefined;
    }
  }

  if (!targetFile) {
    if (opts.hook) return 0;
    console.error(
      'Usage: cclsp diagnostics <file_path> [--config <path>] [--json] [--hook]'
    );
    return 1;
  }

  const absolutePath = resolve(targetFile);
  if (!existsSync(absolutePath)) {
    if (opts.hook) return 0;
    console.error(`File not found: ${absolutePath}`);
    return 1;
  }

  const emitDiagnostics = (diagnostics: Diagnostic[]): number => {
    const errors = diagnostics.filter((d) => d.severity === 1);
    const warnings = diagnostics.filter((d) => d.severity === 2);

    if (opts.hook) {
      const actionable = diagnostics.filter((d) => !d.severity || d.severity <= 2);
      if (actionable.length > 0) {
        const summary = formatDiagnosticsSummary(targetFile, actionable);
        if (opts.json) {
          console.log(
            JSON.stringify({
              hookSpecificOutput: {
                additionalContext: summary,
              },
            })
          );
        } else {
          console.log(summary);
        }
      }
      return 0;
    }

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            file: absolutePath,
            count: diagnostics.length,
            errors: errors.length,
            warnings: warnings.length,
            diagnostics,
          },
          null,
          2
        )
      );
    } else if (diagnostics.length === 0) {
      console.log(`No diagnostics found for ${targetFile}.`);
    } else {
      console.log(formatDiagnosticsSummary(targetFile, diagnostics));
    }

    return errors.length > 0 ? 1 : 0;
  };

  // Prefer shared local cclsp daemon if running (instant warm diagnostics, no cold start)
  if (!opts.noDaemon) {
    const daemonUrl =
      opts.daemonUrl || process.env.CCLSP_DAEMON_URL || 'http://127.0.0.1:37800';
    const daemonRes = await tryDaemonDiagnostics(absolutePath, daemonUrl);
    if (daemonRes) {
      if (daemonRes.status === 200 && Array.isArray(daemonRes.diagnostics)) {
        return emitDiagnostics(daemonRes.diagnostics);
      }
      if (daemonRes.status === 404 && opts.hook) {
        return 0;
      }
      if (!opts.hook) {
        console.error(`Diagnostics error: ${daemonRes.error || `HTTP ${daemonRes.status}`}`);
        return 1;
      }
      return 0;
    }
  }

  let client: LSPClient;
  try {
    client = new LSPClient(opts.configPath);
  } catch (error) {
    if (opts.hook) return 0;
    console.error(`Failed to initialize cclsp: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  try {
    const diagnostics = await client.getDiagnostics(absolutePath);
    return emitDiagnostics(diagnostics);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (opts.hook && msg.includes('No LSP server configured')) {
      return 0;
    }
    if (!opts.hook) {
      console.error(`Diagnostics error: ${msg}`);
    }
    return opts.hook ? 0 : 1;
  } finally {
    client.dispose();
  }
}
