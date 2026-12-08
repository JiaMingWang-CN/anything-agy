import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  NormalizedSessionEvent,
  PluginSummary,
  SlashCommandItem,
  WorkspaceContextEntry,
} from '@anything-agy/protocol';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.codegraph',
]);

const MAX_TRAVERSAL_DEPTH = 6;
const MAX_SCANNED_ENTRIES = 4000;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseSkillFrontmatter(
  markdown: string,
  fallbackName: string,
): { name: string; description: string } {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!fmMatch || fmMatch[1] === undefined) {
    return { name: fallbackName.replace(/^\/+/, ''), description: '' };
  }

  const lines = fmMatch[1].split(/\r?\n/);
  let name = '';
  let description = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const keyMatch = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!keyMatch) continue;

    const key = keyMatch[1]?.toLowerCase();
    const rest = (keyMatch[2] ?? '').trim();

    if (key === 'name' && rest.length > 0) {
      name = unquoteYamlValue(rest).replace(/^\/+/, '');
      continue;
    }

    if (key === 'description') {
      if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
        const blockLines: string[] = [];
        for (let j = i + 1; j < lines.length; j += 1) {
          const nextLine = lines[j] ?? '';
          if (/^\s+/.test(nextLine)) {
            blockLines.push(nextLine.trim());
            i = j;
          } else if (nextLine.trim().length === 0) {
            i = j;
          } else {
            break;
          }
        }
        description = blockLines.join(' ').trim();
      } else if (rest.length > 0) {
        const contLines: string[] = [unquoteYamlValue(rest)];
        for (let j = i + 1; j < lines.length; j += 1) {
          const nextLine = lines[j] ?? '';
          if (/^\s+/.test(nextLine) && nextLine.trim().length > 0) {
            contLines.push(nextLine.trim());
            i = j;
          } else {
            break;
          }
        }
        description = contLines.join(' ').trim();
      }
    }
  }

  return {
    name: name || fallbackName.replace(/^\/+/, ''),
    description,
  };
}

async function scanSkillsUnderDir(
  skillsRootDir: string,
  source: SlashCommandItem['source'],
  sourceLabel?: string,
): Promise<SlashCommandItem[]> {
  let entries;
  try {
    entries = await fs.readdir(skillsRootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items: SlashCommandItem[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillMdPath = path.join(skillsRootDir, entry.name, 'SKILL.md');
    try {
      const content = await fs.readFile(skillMdPath, 'utf8');
      const parsed = parseSkillFrontmatter(content, entry.name);
      if (!parsed.name) continue;
      items.push({
        name: parsed.name,
        description: parsed.description,
        source,
        ...(sourceLabel !== undefined ? { sourceLabel } : {}),
      });
    } catch {
      // Skip directories without readable SKILL.md
    }
  }
  return items;
}

/**
 * Extracts the most recent available slash commands reported by ACP `available_commands_update`.
 */
export function extractCommandsFromAcpEvents(
  events: NormalizedSessionEvent[],
): SlashCommandItem[] {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.eventType !== 'available_commands_update' || !isPlainObject(ev.payload)) {
      continue;
    }

    const rawCommands = Array.isArray(ev.payload.availableCommands)
      ? ev.payload.availableCommands
      : Array.isArray(ev.payload.commands)
        ? ev.payload.commands
        : [];

    const result: SlashCommandItem[] = [];
    for (const raw of rawCommands) {
      if (!isPlainObject(raw)) continue;
      const rawName = typeof raw.name === 'string' ? raw.name.trim().replace(/^\/+/, '') : '';
      if (!rawName) continue;
      const description = typeof raw.description === 'string' ? raw.description.trim() : '';
      const inputHint =
        isPlainObject(raw.input) && typeof raw.input.hint === 'string'
          ? raw.input.hint.trim() || undefined
          : undefined;
      result.push({
        name: rawName,
        description,
        source: 'acp',
        sourceLabel: 'ACP',
        ...(inputHint !== undefined ? { inputHint } : {}),
      });
    }
    return result;
  }

  return [];
}

/**
 * Performs bounded BFS traversal over the session workspace and additional directories
 * to return matching files and subdirectories for `@` mentions and Add Context pickers.
 */
export async function searchWorkspaceEntries(opts: {
  workspacePath: string;
  additionalDirs?: string[];
  query?: string;
  kind?: 'all' | 'file' | 'directory';
  limit?: number;
}): Promise<WorkspaceContextEntry[]> {
  const kind = opts.kind ?? 'all';
  const queryLower = (opts.query ?? '').trim().toLowerCase();
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 100);

  const roots: Array<{ dirPath: string; rootLabel?: string }> = [];
  const seenRoots = new Set<string>();

  const addRoot = (rawDir: string, withLabel: boolean) => {
    if (!rawDir) return;
    const resolved = path.resolve(rawDir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenRoots.has(key)) return;
    seenRoots.add(key);
    roots.push({
      dirPath: resolved,
      ...(withLabel ? { rootLabel: path.basename(resolved) || resolved } : {}),
    });
  };

  addRoot(opts.workspacePath, false);
  for (const extra of opts.additionalDirs ?? []) {
    addRoot(extra, true);
  }

  const collected: WorkspaceContextEntry[] = [];
  let scannedCount = 0;

  for (const root of roots) {
    if (scannedCount >= MAX_SCANNED_ENTRIES) break;

    const queue: Array<{ dirPath: string; relPrefix: string; depth: number }> = [
      { dirPath: root.dirPath, relPrefix: '', depth: 0 },
    ];

    while (queue.length > 0 && scannedCount < MAX_SCANNED_ENTRIES) {
      const current = queue.shift()!;
      let dirEntries;
      try {
        dirEntries = await fs.readdir(current.dirPath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of dirEntries) {
        if (scannedCount >= MAX_SCANNED_ENTRIES) break;
        if (entry.isSymbolicLink()) continue;

        const isDir = entry.isDirectory();
        const isFile = entry.isFile();
        if (!isDir && !isFile) continue;

        if (isDir && IGNORED_DIRS.has(entry.name)) {
          continue;
        }

        scannedCount += 1;
        const relativePath = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
        const fullPath = path.join(current.dirPath, entry.name);

        if (isDir) {
          if (kind === 'all' || kind === 'directory') {
            collected.push({
              path: fullPath,
              relativePath,
              name: entry.name,
              kind: 'directory',
              ...(root.rootLabel !== undefined ? { rootLabel: root.rootLabel } : {}),
            });
          }
          if (current.depth + 1 < MAX_TRAVERSAL_DEPTH) {
            queue.push({
              dirPath: fullPath,
              relPrefix: relativePath,
              depth: current.depth + 1,
            });
          }
        } else if (kind === 'all' || kind === 'file') {
          collected.push({
            path: fullPath,
            relativePath,
            name: entry.name,
            kind: 'file',
            ...(root.rootLabel !== undefined ? { rootLabel: root.rootLabel } : {}),
          });
        }
      }
    }
  }

  const filtered = queryLower
    ? collected.filter((item) => {
        const nameLower = item.name.toLowerCase();
        const relLower = item.relativePath.toLowerCase();
        const rootLower = item.rootLabel?.toLowerCase() ?? '';
        return (
          nameLower.includes(queryLower) ||
          relLower.includes(queryLower) ||
          (rootLower.length > 0 && `${rootLower}/${relLower}`.includes(queryLower))
        );
      })
    : collected;

  const scoreItem = (item: WorkspaceContextEntry): number => {
    if (!queryLower) return 0;
    const nameLower = item.name.toLowerCase();
    const relLower = item.relativePath.toLowerCase();
    if (nameLower === queryLower) return 0;
    if (nameLower.startsWith(queryLower)) return 1;
    if (nameLower.includes(queryLower)) return 2;
    if (relLower.startsWith(queryLower)) return 3;
    return 4;
  };

  filtered.sort((a, b) => {
    const scoreDiff = scoreItem(a) - scoreItem(b);
    if (scoreDiff !== 0) return scoreDiff;
    const lenDiff = a.relativePath.length - b.relativePath.length;
    if (lenDiff !== 0) return lenDiff;
    return a.relativePath.localeCompare(b.relativePath);
  });

  return filtered.slice(0, limit);
}

/**
 * Discovers slash commands and skills across workspace, isolated profile, enabled plugins,
 * ACP runtime updates, and (when enabled) read-only host built-in skills.
 */
export async function discoverSessionCommands(opts: {
  workspacePath: string;
  additionalDirs?: string[];
  profileDir: string;
  enabledPlugins: PluginSummary[];
  includeDefaultCustomizations: boolean;
  hostGeminiDir?: string;
  acpEvents?: NormalizedSessionEvent[];
}): Promise<SlashCommandItem[]> {
  const candidates: SlashCommandItem[] = [];

  // 1. Workspace & additionalDirs skills (highest priority)
  const workspaceRoots = [opts.workspacePath, ...(opts.additionalDirs ?? [])];
  const seenWs = new Set<string>();
  for (const wsRoot of workspaceRoots) {
    if (!wsRoot) continue;
    const resolved = path.resolve(wsRoot);
    if (seenWs.has(resolved)) continue;
    seenWs.add(resolved);

    for (const relSkillDir of [
      path.join('.agents', 'skills'),
      path.join('.gemini', 'skills'),
      path.join('.agent', 'skills'),
    ]) {
      candidates.push(
        ...(await scanSkillsUnderDir(path.join(resolved, relSkillDir), 'workspace', 'Workspace')),
      );
    }
  }

  // 2. Profile isolated skills
  for (const relSkillDir of [
    'skills',
    path.join('config', 'skills'),
    path.join('antigravity', 'skills'),
  ]) {
    candidates.push(
      ...(await scanSkillsUnderDir(path.join(opts.profileDir, relSkillDir), 'profile', 'Profile')),
    );
  }

  // 3. Enabled plugins inside this Profile
  for (const plugin of opts.enabledPlugins) {
    if (!plugin.enabled) continue;
    candidates.push(
      ...(await scanSkillsUnderDir(
        path.join(plugin.path, 'skills'),
        'plugin',
        plugin.displayName ?? plugin.name,
      )),
    );
  }

  // 4. ACP runtime reported commands
  if (opts.acpEvents && opts.acpEvents.length > 0) {
    candidates.push(...extractCommandsFromAcpEvents(opts.acpEvents));
  }

  // 5. Host built-in / global skills (strictly read-only when includeDefaultCustomizations is enabled)
  if (opts.includeDefaultCustomizations !== false && opts.hostGeminiDir) {
    for (const hostSkillDir of [
      path.join(opts.hostGeminiDir, 'skills'),
      path.join(opts.hostGeminiDir, 'antigravity', 'builtin', 'skills'),
    ]) {
      candidates.push(...(await scanSkillsUnderDir(hostSkillDir, 'builtin', 'Builtin')));
    }
  }

  const byKey = new Map<string, SlashCommandItem>();
  for (const item of candidates) {
    const key = item.name.toLowerCase();
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, item);
      continue;
    }
    if (!existing.description && item.description) {
      existing.description = item.description;
    }
    if (!existing.inputHint && item.inputHint) {
      existing.inputHint = item.inputHint;
    }
  }

  return Array.from(byKey.values()).sort((a, b) => a.name.localeCompare(b.name));
}
