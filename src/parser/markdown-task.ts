import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parse as parseYaml, YAMLParseError } from 'yaml';
import { ID_PATTERN } from '../config/schema.js';
import type { TaskLimits } from '../domain/task.js';
import { ValidationError } from '../util/errors.js';
import { formatZodIssues } from '../util/zod.js';

/**
 * Task spec format:
 *
 * ---
 * id: M0-01                 # required
 * project: inkgraph         # optional; defaults to the tasks/<project>/ directory name
 * title: Bootstrap build    # optional; defaults to the first "# Heading"
 * dependencies: [M0-00]     # optional
 * limits:                   # optional
 *   timeoutSeconds: 1800
 *   maxTurns: 40
 * ---
 * # Title
 * ## Objective            (목표)         required, prose
 * ## Scope                (범위)         required, list
 * ## Out of Scope         (제외 범위)    required, list
 * ## Acceptance Criteria  (완료 조건)    required, list
 * ## Verification         (검증)         optional, list
 */

const SECTION_ALIASES: Record<SectionKey, string[]> = {
  objective: ['objective', 'goal', 'goals', '목표', '개발 목표'],
  scope: ['scope', 'in scope', '범위', '작업 범위', '구현 범위'],
  outOfScope: [
    'out of scope',
    'out-of-scope',
    'non-goals',
    'non goals',
    'exclusions',
    '제외 범위',
    '범위 제외',
    '제외',
  ],
  acceptanceCriteria: [
    'acceptance criteria',
    'definition of done',
    'done criteria',
    'completion criteria',
    '완료 조건',
    '수락 기준',
    '완료 기준',
  ],
  verification: ['verification', 'how to verify', 'tests', 'testing', '검증', '검증 방법', '테스트'],
};
type SectionKey = 'objective' | 'scope' | 'outOfScope' | 'acceptanceCriteria' | 'verification';

const FrontmatterSchema = z
  .object({
    id: z.string().regex(ID_PATTERN, `must match ${ID_PATTERN.source}`),
    project: z.string().regex(ID_PATTERN, `must match ${ID_PATTERN.source}`).optional(),
    title: z.string().min(1).optional(),
    dependencies: z.array(z.string().regex(ID_PATTERN, `must match ${ID_PATTERN.source}`)).default([]),
    limits: z
      .object({
        timeoutSeconds: z
          .number()
          .int()
          .positive()
          .max(7 * 24 * 3600)
          .optional(),
        maxTurns: z.number().int().positive().max(10_000).optional(),
        maxBudgetUsd: z.number().positive().finite().optional(),
      })
      .strict()
      .default({}),
    /** Optional repo-relative globs the change is expected to stay within (deterministic scope check). */
    scopePaths: z.array(z.string().min(1).max(200)).max(50).optional(),
    // Navigation hints only; do not constrain Read/Grep or grant any permission.
    contextFiles: z.array(z.string().min(1).max(200)).max(50).optional(),
  })
  .strict();

const BodySchema = z.object({
  title: z.string().min(1, 'missing (set `title` in frontmatter or add a "# Title" heading)'),
  objective: z.string().min(1, 'section is required (## Objective / ## 목표)'),
  scope: z
    .array(z.string().min(1))
    .min(1, 'section is required and needs at least one item (## Scope / ## 범위)'),
  outOfScope: z
    .array(z.string().min(1))
    .min(1, 'section is required and needs at least one item (## Out of Scope / ## 제외 범위)'),
  acceptanceCriteria: z
    .array(z.string().min(1))
    .min(1, 'section is required and needs at least one item (## Acceptance Criteria / ## 완료 조건)'),
  verification: z.array(z.string().min(1)),
});

export type ParsedTaskSpec = {
  id: string;
  projectId: string;
  title: string;
  objective: string;
  scope: string[];
  outOfScope: string[];
  acceptanceCriteria: string[];
  verification: string[];
  dependencies: string[];
  limits: TaskLimits;
  specPath: string;
  specHash: string;
  specContent: string;
  /** Headings that were not recognized (kept in specContent, reported as warnings). */
  unknownSections: string[];
  /** Optional expected change scope (globs); not stored separately — re-derived from specContent. */
  scopePaths?: string[];
  contextFiles?: string[];
};

export class TaskSpecError extends ValidationError {
  constructor(specPath: string, problem: string) {
    super(`Invalid task spec ${specPath}:\n${problem}`, { specPath });
  }
}

export function hashSpec(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Normalizes line endings and strips a BOM so the hash does not depend on git autocrlf. */
export function normalizeSpec(content: string): string {
  return (content.charCodeAt(0) === 0xfeff ? content.slice(1) : content).replace(/\r\n?/g, '\n');
}

export type ParseOptions = {
  /** Path used in messages and stored on the task (relative to the DevControl home). */
  specPath: string;
  /** Project inferred from the file location (tasks/<project>/...). */
  defaultProjectId?: string;
};

export function parseTaskMarkdown(rawContent: string, options: ParseOptions): ParsedTaskSpec {
  const content = normalizeSpec(rawContent);
  const { specPath } = options;

  const fm = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(content);
  if (!fm) throw new TaskSpecError(specPath, '  - (root): missing YAML frontmatter delimited by --- lines');

  let rawFrontmatter: unknown;
  try {
    rawFrontmatter = parseYaml(fm[1] ?? '', { strict: true, uniqueKeys: true });
  } catch (err) {
    const message = err instanceof YAMLParseError ? err.message.split('\n')[0] : (err as Error).message;
    throw new TaskSpecError(specPath, `  - frontmatter: invalid YAML: ${message}`);
  }
  if (rawFrontmatter === null || typeof rawFrontmatter !== 'object' || Array.isArray(rawFrontmatter)) {
    throw new TaskSpecError(specPath, '  - frontmatter: must be a YAML mapping');
  }
  const frontmatter = FrontmatterSchema.safeParse(rawFrontmatter);
  if (!frontmatter.success) throw new TaskSpecError(specPath, formatZodIssues(frontmatter.error));
  const meta = frontmatter.data;

  const projectId = meta.project ?? options.defaultProjectId;
  if (!projectId) {
    throw new TaskSpecError(
      specPath,
      '  - project: missing (set `project` or place the file under tasks/<project>/)',
    );
  }
  if (meta.project && options.defaultProjectId && meta.project !== options.defaultProjectId) {
    throw new TaskSpecError(
      specPath,
      `  - project: "${meta.project}" does not match the directory project "${options.defaultProjectId}"`,
    );
  }
  if (meta.dependencies.includes(meta.id)) {
    throw new TaskSpecError(specPath, '  - dependencies: a task cannot depend on itself');
  }

  const body = content.slice(fm[0].length);
  const { h1, sections } = splitSections(body);
  const unknownSections: string[] = [];
  const fields: Partial<Record<SectionKey, string>> = {};
  for (const section of sections) {
    const key = matchSection(section.heading);
    if (!key) {
      unknownSections.push(section.heading);
      continue;
    }
    if (fields[key] !== undefined) {
      throw new TaskSpecError(specPath, `  - ${key}: section "${section.heading}" appears more than once`);
    }
    fields[key] = section.text;
  }

  const candidate = {
    title: (meta.title ?? h1 ?? '').trim(),
    objective: toProse(fields.objective ?? ''),
    scope: toItems(fields.scope ?? ''),
    outOfScope: toItems(fields.outOfScope ?? ''),
    acceptanceCriteria: toItems(fields.acceptanceCriteria ?? ''),
    verification: toItems(fields.verification ?? ''),
  };
  const parsedBody = BodySchema.safeParse(candidate);
  if (!parsedBody.success) throw new TaskSpecError(specPath, formatZodIssues(parsedBody.error));

  return {
    id: meta.id,
    projectId,
    ...parsedBody.data,
    dependencies: [...new Set(meta.dependencies)],
    limits: meta.limits,
    ...(meta.scopePaths ? { scopePaths: meta.scopePaths } : {}),
    ...(meta.contextFiles ? { contextFiles: meta.contextFiles } : {}),
    specPath,
    specHash: hashSpec(content),
    specContent: content,
    unknownSections,
  };
}

type Section = { heading: string; text: string };

function splitSections(body: string): { h1?: string; sections: Section[] } {
  const lines = body.split('\n');
  let h1: string | undefined;
  const sections: Section[] = [];
  let current: { heading: string; lines: string[] } | undefined;
  let fence: string | undefined;

  for (const line of lines) {
    const fenceMatch = /^\s*(```|~~~)/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1];
      else if (fenceMatch[1] === fence) fence = undefined;
    }
    const heading = fence ? null : /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading && heading[1] && heading[2]) {
      const level = heading[1].length;
      if (level === 1 && h1 === undefined && !current) {
        h1 = heading[2].trim();
        continue;
      }
      if (level <= 3) {
        if (current) sections.push({ heading: current.heading, text: current.lines.join('\n') });
        current = { heading: heading[2].trim(), lines: [] };
        continue;
      }
    }
    current?.lines.push(line);
  }
  if (current) sections.push({ heading: current.heading, text: current.lines.join('\n') });
  return { h1, sections };
}

function normalizeHeading(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/[:：*_`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchSection(heading: string): SectionKey | undefined {
  const normalized = normalizeHeading(heading);
  // Also accept bilingual headings such as "Objective / 목표".
  const candidates = [normalized, ...normalized.split(/\s*[/|]\s*/)];
  for (const candidate of candidates) {
    for (const [key, aliases] of Object.entries(SECTION_ALIASES) as [SectionKey, string[]][]) {
      if (aliases.includes(candidate)) return key;
    }
  }
  return undefined;
}

function stripComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

function toProse(text: string): string {
  return stripComments(text)
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/;

/** List items become entries; continuation lines are joined. Without a list, each paragraph is an entry. */
function toItems(text: string): string[] {
  const lines = stripComments(text).split('\n');
  const items: string[] = [];
  let sawList = false;
  let currentItem: string[] | undefined;
  let fence = false;

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = fence ? null : LIST_ITEM.exec(line);
    if (m && (m[1] ?? '').length < 2) {
      sawList = true;
      if (currentItem) items.push(currentItem.join(' ').trim());
      currentItem = [m[2] ?? ''];
    } else if (currentItem && line.trim() !== '') {
      currentItem.push(line.trim());
    } else if (currentItem && line.trim() === '') {
      items.push(currentItem.join(' ').trim());
      currentItem = undefined;
    }
  }
  if (currentItem) items.push(currentItem.join(' ').trim());

  if (!sawList) {
    return toProse(text)
      .split(/\n\s*\n/)
      .map((p) => p.replace(/\s*\n\s*/g, ' ').trim())
      .filter(Boolean);
  }
  return items.filter(Boolean);
}

// ---------------------------------------------------------------------------
// File loading with path containment
// ---------------------------------------------------------------------------

export type LoadTaskFileOptions = {
  /** DevControl home; specPath is stored relative to it. */
  home: string;
  /** Root directory task specs must live under. */
  tasksDir: string;
};

/** True when `child` is `parent` or inside it (after resolving symlinks). */
export function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Reads and parses one task spec. Rejects files outside `tasksDir`
 * (including `..` segments and symlinks that escape it).
 */
export function loadTaskFile(file: string, options: LoadTaskFileOptions): ParsedTaskSpec {
  const tasksRoot = fs.existsSync(options.tasksDir) ? fs.realpathSync(options.tasksDir) : options.tasksDir;
  const absolute = path.resolve(options.home, file);
  if (!isPathInside(path.resolve(options.tasksDir), absolute)) {
    throw new ValidationError(`Refusing to read ${file}: task specs must be inside ${options.tasksDir}`);
  }
  if (!fs.existsSync(absolute)) throw new ValidationError(`Task spec not found: ${file}`);
  const real = fs.realpathSync(absolute);
  if (!isPathInside(tasksRoot, real)) {
    throw new ValidationError(`Refusing to read ${file}: it resolves outside ${options.tasksDir}`);
  }
  if (!fs.statSync(real).isFile()) throw new ValidationError(`Not a file: ${file}`);
  if (!/\.md$/i.test(real)) throw new ValidationError(`Task specs must be .md files: ${file}`);

  const relToTasks = path.relative(tasksRoot, real).split(path.sep);
  const defaultProjectId = relToTasks.length >= 2 ? relToTasks[0] : undefined;
  const specPath = path.relative(options.home, absolute).split(path.sep).join('/');
  return parseTaskMarkdown(fs.readFileSync(real, 'utf8'), { specPath, defaultProjectId });
}

/** Expands files and directories (recursively, *.md only) into a sorted file list. */
export function expandTaskPaths(inputs: string[], home: string): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(p).sort()) walk(path.join(p, entry));
    } else if (/\.md$/i.test(p)) {
      out.push(p);
    }
  };
  for (const input of inputs) {
    const abs = path.resolve(home, input);
    if (!fs.existsSync(abs)) throw new ValidationError(`Task spec not found: ${input}`);
    if (fs.statSync(abs).isDirectory()) walk(abs);
    else out.push(abs);
  }
  return [...new Set(out)];
}

/** Parses a batch and rejects duplicate (project, id) pairs within it. */
export function loadTaskFiles(files: string[], options: LoadTaskFileOptions): ParsedTaskSpec[] {
  const specs = files.map((f) => loadTaskFile(f, options));
  const seen = new Map<string, string>();
  for (const spec of specs) {
    const key = `${spec.projectId}/${spec.id}`;
    const other = seen.get(key);
    if (other) {
      throw new ValidationError(`Duplicate task id ${key} in ${other} and ${spec.specPath}`, {
        id: spec.id,
        files: [other, spec.specPath],
      });
    }
    seen.set(key, spec.specPath);
  }
  return specs;
}
