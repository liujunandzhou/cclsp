import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, parse, resolve } from 'node:path';
import { logger } from '../logger.js';

const EXTENSION_ROOT_MARKERS: Record<string, string[]> = {
  go: ['go.work', 'go.mod'],
  rs: ['Cargo.toml'],
  ts: ['tsconfig.json', 'jsconfig.json', 'package.json'],
  tsx: ['tsconfig.json', 'jsconfig.json', 'package.json'],
  mts: ['tsconfig.json', 'jsconfig.json', 'package.json'],
  cts: ['tsconfig.json', 'jsconfig.json', 'package.json'],
  js: ['jsconfig.json', 'tsconfig.json', 'package.json'],
  jsx: ['jsconfig.json', 'tsconfig.json', 'package.json'],
  mjs: ['jsconfig.json', 'tsconfig.json', 'package.json'],
  cjs: ['jsconfig.json', 'tsconfig.json', 'package.json'],
  vue: ['tsconfig.json', 'vite.config.ts', 'package.json'],
  svelte: ['svelte.config.js', 'tsconfig.json', 'package.json'],
  py: ['pyproject.toml', 'pyrightconfig.json', 'setup.py', 'setup.cfg', 'requirements.txt'],
  pyi: ['pyproject.toml', 'pyrightconfig.json', 'setup.py', 'setup.cfg'],
  java: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
  kt: ['settings.gradle.kts', 'settings.gradle', 'build.gradle.kts', 'build.gradle', 'pom.xml'],
  kts: ['settings.gradle.kts', 'settings.gradle', 'build.gradle.kts', 'build.gradle'],
  c: ['compile_commands.json', 'CMakeLists.txt', 'Makefile'],
  cpp: ['compile_commands.json', 'CMakeLists.txt', 'Makefile'],
  cc: ['compile_commands.json', 'CMakeLists.txt', 'Makefile'],
  cxx: ['compile_commands.json', 'CMakeLists.txt', 'Makefile'],
  h: ['compile_commands.json', 'CMakeLists.txt', 'Makefile'],
  hpp: ['compile_commands.json', 'CMakeLists.txt', 'Makefile'],
  hxx: ['compile_commands.json', 'CMakeLists.txt', 'Makefile'],
  cs: ['.sln', '.csproj'],
  rb: ['Gemfile'],
  php: ['composer.json'],
  swift: ['Package.swift'],
  dart: ['pubspec.yaml'],
  ex: ['mix.exs'],
  exs: ['mix.exs'],
  hs: ['stack.yaml', 'cabal.project'],
  zig: ['build.zig'],
};

function directoryHasMarker(dir: string, marker: string): boolean {
  if (marker.startsWith('.')) {
    // Handle exact hidden entries like `.git` first, then suffix matches like `.sln` / `.csproj`
    if (existsSync(resolve(dir, marker))) {
      return true;
    }
    try {
      const entries = readdirSync(dir);
      return entries.some((entry) => entry.endsWith(marker));
    } catch {
      return false;
    }
  }
  return existsSync(resolve(dir, marker));
}

function isCargoWorkspaceRoot(dir: string): boolean {
  const cargoPath = resolve(dir, 'Cargo.toml');
  if (!existsSync(cargoPath)) return false;
  try {
    const content = readFileSync(cargoPath, 'utf-8');
    return /^\s*\[workspace\]/m.test(content);
  } catch {
    return false;
  }
}

/**
 * Walk upward from `filePath` to find the nearest language-specific project root.
 *
 * Special cases:
 * - Rust: prefers an enclosing `[workspace]` Cargo.toml over a member crate's Cargo.toml.
 * - Go: prefers an enclosing `go.work` over a module `go.mod`.
 * - Falls back to nearest `.git` directory if no language marker is found.
 */
export function detectProjectRoot(filePath: string, customMarkers?: string[]): string | null {
  const absFile = resolve(filePath);
  const ext = absFile.split('.').pop()?.toLowerCase() ?? '';
  const markers =
    customMarkers && customMarkers.length > 0 ? customMarkers : (EXTENSION_ROOT_MARKERS[ext] ?? []);

  const root = parse(absFile).root;
  let current = dirname(absFile);

  let nearestLanguageRoot: string | null = null;
  let nearestGitRoot: string | null = null;

  // Walk upward up to filesystem root (bounded to prevent pathological symlink loops)
  for (let depth = 0; depth < 64; depth++) {
    // Rust workspace root check (highest priority for .rs)
    if (ext === 'rs' && isCargoWorkspaceRoot(current)) {
      logger.debug(`[detectProjectRoot] Found Rust workspace root for ${filePath}: ${current}\n`);
      return current;
    }

    // Go workspace root check (highest priority for .go)
    if (ext === 'go' && existsSync(resolve(current, 'go.work'))) {
      logger.debug(`[detectProjectRoot] Found Go workspace root for ${filePath}: ${current}\n`);
      return current;
    }

    if (!nearestLanguageRoot) {
      for (const marker of markers) {
        if (directoryHasMarker(current, marker)) {
          nearestLanguageRoot = current;
          break;
        }
      }
    }

    if (!nearestGitRoot && existsSync(resolve(current, '.git'))) {
      nearestGitRoot = current;
      // Do not walk above the git repository boundary when searching for workspaces
      if (nearestLanguageRoot) break;
    }

    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const resolved = nearestLanguageRoot ?? nearestGitRoot;
  if (resolved) {
    logger.debug(`[detectProjectRoot] Resolved project root for ${filePath}: ${resolved}\n`);
  }
  return resolved;
}

/**
 * Check whether `dir` itself is a project root for any of the given extensions
 * (has a language-specific marker file or `.git` file/directory directly inside `dir`).
 * Used to avoid preloading a useless root LSP in multi-repo parent directories (e.g. `aidoc/`).
 */
export function hasProjectRootMarker(
  dir: string,
  extensions: string[],
  customMarkers?: string[]
): boolean {
  const absDir = resolve(dir);
  if (!existsSync(absDir)) return false;
  if (existsSync(resolve(absDir, '.git'))) return true;

  const markers = new Set<string>(customMarkers ?? []);
  if (markers.size === 0) {
    for (const rawExt of extensions) {
      const ext = rawExt.replace(/^\./, '').toLowerCase();
      for (const m of EXTENSION_ROOT_MARKERS[ext] ?? []) {
        markers.add(m);
      }
    }
  }

  for (const marker of markers) {
    if (directoryHasMarker(absDir, marker)) {
      return true;
    }
  }

  return false;
}
