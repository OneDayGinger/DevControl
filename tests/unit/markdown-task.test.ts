import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  hashSpec,
  loadTaskFile,
  loadTaskFiles,
  parseTaskMarkdown,
  TaskSpecError,
} from '../../src/parser/markdown-task.js';
import { ValidationError } from '../../src/util/errors.js';
import { rmrf, taskMarkdown, tempDir } from '../helpers.js';

const VALID = `---
id: M0-01
project: inkgraph
dependencies: [M0-00]
limits:
  timeoutSeconds: 900
  maxTurns: 30
---
# Bootstrap the Gradle build

## Objective
Create a working Gradle build
for the InkGraph core module.

## Scope
- Add \`build.gradle.kts\`
- Configure the Kotlin plugin
  with JVM target 17
1. Numbered items work too

## Out of Scope
- Android module

## Acceptance Criteria
- [ ] \`./gradlew build\` succeeds
- [x] No warnings

## Verification
- Run \`./gradlew build\`

## Notes
Free-form notes are kept in the spec.

\`\`\`md
## Scope
- this heading is inside a code fence and must be ignored
\`\`\`
`;

describe('parseTaskMarkdown', () => {
  it('parses frontmatter and sections', () => {
    const t = parseTaskMarkdown(VALID, { specPath: 'tasks/inkgraph/M0-01.md', defaultProjectId: 'inkgraph' });
    expect(t.id).toBe('M0-01');
    expect(t.projectId).toBe('inkgraph');
    expect(t.title).toBe('Bootstrap the Gradle build');
    expect(t.objective).toBe('Create a working Gradle build\nfor the InkGraph core module.');
    expect(t.scope).toEqual([
      'Add `build.gradle.kts`',
      'Configure the Kotlin plugin with JVM target 17',
      'Numbered items work too',
    ]);
    expect(t.outOfScope).toEqual(['Android module']);
    expect(t.acceptanceCriteria).toEqual(['`./gradlew build` succeeds', 'No warnings']);
    expect(t.verification).toEqual(['Run `./gradlew build`']);
    expect(t.dependencies).toEqual(['M0-00']);
    expect(t.limits).toEqual({ timeoutSeconds: 900, maxTurns: 30 });
    expect(t.unknownSections).toEqual(['Notes']);
    expect(t.specHash).toBe(hashSpec(t.specContent));
  });

  it('accepts optional spend cap and navigation hints', () => {
    const md = VALID.replace('  maxTurns: 30', '  maxTurns: 30\n  maxBudgetUsd: 2.5\ncontextFiles: [src/main.ts]');
    const t = parseTaskMarkdown(md, { specPath: 'a.md' });
    expect(t.limits.maxBudgetUsd).toBe(2.5);
    expect(t.contextFiles).toEqual(['src/main.ts']);
  });

  it('accepts Korean and bilingual headings', () => {
    const md = `---\nid: K-1\n---\n# 한글 작업\n## 목표\n빌드를 만든다\n## 범위 / Scope\n- 파일 추가\n## 제외 범위\n- 배포\n## 완료 조건\n- 빌드 성공\n`;
    const t = parseTaskMarkdown(md, { specPath: 'x.md', defaultProjectId: 'p' });
    expect(t.objective).toBe('빌드를 만든다');
    expect(t.scope).toEqual(['파일 추가']);
    expect(t.outOfScope).toEqual(['배포']);
    expect(t.acceptanceCriteria).toEqual(['빌드 성공']);
    expect(t.verification).toEqual([]);
  });

  it('hashes CRLF and LF variants identically', () => {
    const lf = parseTaskMarkdown(VALID, { specPath: 'a.md' });
    const crlf = parseTaskMarkdown(VALID.replace(/\n/g, '\r\n'), { specPath: 'a.md' });
    expect(crlf.specHash).toBe(lf.specHash);
    const bom = parseTaskMarkdown(String.fromCharCode(0xfeff) + VALID, { specPath: 'a.md' });
    expect(bom.specHash).toBe(lf.specHash);
  });

  it.each([
    ['objective', VALID.replace(/## Objective[\s\S]*?(?=## Scope)/, '')],
    ['scope', VALID.replace(/## Scope\n[\s\S]*?(?=## Out of Scope)/, '')],
    ['outOfScope', VALID.replace(/## Out of Scope[\s\S]*?(?=## Acceptance)/, '')],
    ['acceptanceCriteria', VALID.replace(/## Acceptance Criteria[\s\S]*?(?=## Verification)/, '')],
  ])('reports a missing required section: %s', (field, md) => {
    expect(() => parseTaskMarkdown(md, { specPath: 'a.md' })).toThrowError(new RegExp(field));
  });

  it('requires an id', () => {
    const md = VALID.replace('id: M0-01\n', '');
    expect(() => parseTaskMarkdown(md, { specPath: 'a.md' })).toThrowError(/id/);
  });

  it('rejects malformed YAML, duplicate keys and unknown frontmatter fields', () => {
    expect(() => parseTaskMarkdown('---\nid: [unclosed\n---\n', { specPath: 'a.md' })).toThrowError(
      /invalid YAML/,
    );
    expect(() => parseTaskMarkdown('---\nid: A\nid: B\n---\n', { specPath: 'a.md' })).toThrowError(
      /invalid YAML/,
    );
    expect(() =>
      parseTaskMarkdown(VALID.replace('project: inkgraph', 'projcet: inkgraph'), { specPath: 'a.md' }),
    ).toThrowError(/projcet/);
    expect(() => parseTaskMarkdown('no frontmatter', { specPath: 'a.md' })).toThrowError(/frontmatter/);
  });

  it('rejects ids that could escape paths and self-dependencies', () => {
    expect(() => parseTaskMarkdown(VALID.replace('id: M0-01', 'id: ../evil'), { specPath: 'a.md' })).toThrow(
      TaskSpecError,
    );
    expect(() => parseTaskMarkdown(VALID.replace('[M0-00]', '[M0-01]'), { specPath: 'a.md' })).toThrow(
      /itself/,
    );
  });

  it('rejects a project that contradicts the directory', () => {
    expect(() => parseTaskMarkdown(VALID, { specPath: 'a.md', defaultProjectId: 'other' })).toThrow(
      /does not match/,
    );
  });
});

describe('loadTaskFile / loadTaskFiles', () => {
  let home: string;
  let tasksDir: string;
  beforeEach(() => {
    home = tempDir();
    tasksDir = path.join(home, 'tasks');
    fs.mkdirSync(path.join(tasksDir, 'demo'), { recursive: true });
  });
  afterEach(() => rmrf(home));

  it('loads a file and infers the project from its directory', () => {
    fs.writeFileSync(path.join(tasksDir, 'demo', 'T-1.md'), taskMarkdown('T-1'));
    const t = loadTaskFile('tasks/demo/T-1.md', { home, tasksDir });
    expect(t.projectId).toBe('demo');
    expect(t.specPath).toBe('tasks/demo/T-1.md');
  });

  it('blocks path traversal outside tasks/', () => {
    fs.writeFileSync(path.join(home, 'outside.md'), taskMarkdown('X-1'));
    expect(() => loadTaskFile('tasks/demo/../../outside.md', { home, tasksDir })).toThrowError(
      ValidationError,
    );
    expect(() => loadTaskFile(path.join(home, 'outside.md'), { home, tasksDir })).toThrowError(/inside/);
  });

  it('blocks symlinks/junctions that escape tasks/', () => {
    const outside = path.join(home, 'elsewhere');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'S-1.md'), taskMarkdown('S-1'));
    try {
      fs.symlinkSync(outside, path.join(tasksDir, 'demo', 'link'), 'junction');
    } catch {
      return; // symlinks not permitted on this machine
    }
    expect(() => loadTaskFile('tasks/demo/link/S-1.md', { home, tasksDir })).toThrowError(/resolves outside/);
  });

  it('rejects non-markdown files and missing files', () => {
    fs.writeFileSync(path.join(tasksDir, 'demo', 'T.txt'), 'x');
    expect(() => loadTaskFile('tasks/demo/T.txt', { home, tasksDir })).toThrow(/\.md/);
    expect(() => loadTaskFile('tasks/demo/none.md', { home, tasksDir })).toThrow(/not found/);
  });

  it('detects duplicate ids within one import batch', () => {
    fs.writeFileSync(path.join(tasksDir, 'demo', 'a.md'), taskMarkdown('DUP-1'));
    fs.writeFileSync(path.join(tasksDir, 'demo', 'b.md'), taskMarkdown('DUP-1'));
    expect(() => loadTaskFiles(['tasks/demo/a.md', 'tasks/demo/b.md'], { home, tasksDir })).toThrow(
      /Duplicate task id demo\/DUP-1/,
    );
  });
});
