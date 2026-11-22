import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProjectFile, type ProjectConfig } from '../../src/config/schema.js';
import { buildPermissionGuidance, computeRunPreflight } from '../../src/runner/preflight.js';
import { rmrf, tempDir } from '../helpers.js';

const SECRET = 'sk-ant-api03-SUPERSECRETVALUE1234567890';
const USER_PATH = 'C:\\Users\\someone\\AppData\\Local\\android-sdk-should-not-leak';

function makeProject(dir: string, yaml: string[]): ProjectConfig {
  const repoPath = path.join(dir, 'repo');
  fs.mkdirSync(repoPath, { recursive: true });
  const configDir = path.join(dir, 'demo');
  fs.mkdirSync(configDir, { recursive: true });
  const file = path.join(configDir, 'project.yaml');
  fs.writeFileSync(file, ['id: demo', `repoPath: ${JSON.stringify(path.relative(configDir, repoPath))}`, ...yaml].join('\n'));
  return readProjectFile(file);
}

const baseOpts = (project: ProjectConfig, env: NodeJS.ProcessEnv) => ({
  runId: 'run-1',
  task: { id: 'T1', projectId: 'demo' },
  project,
  branchName: 'devcontrol/T1/run1234',
  baseRef: 'HEAD',
  baseCommit: 'abc123def456',
  env,
});

describe('computeRunPreflight', () => {
  let dir: string;
  afterEach(() => dir && rmrf(dir));

  it('passes through the git baseline ref/commit and branch name unchanged', () => {
    dir = tempDir();
    const project = makeProject(dir, []);
    const result = computeRunPreflight(baseOpts(project, { PATH: process.env.PATH ?? '' }));
    expect(result.baseRef).toBe('HEAD');
    expect(result.baseCommit).toBe('abc123def456');
    expect(result.branchName).toBe('devcontrol/T1/run1234');
    expect(result.runId).toBe('run-1');
    expect(result.taskId).toBe('T1');
    expect(result.projectId).toBe('demo');
  });

  it.each(['sonnet', 'opus'])('carries the configured model (%s) through to the result', (model) => {
    dir = tempDir();
    const project = makeProject(dir, ['claude:', `  model: ${model}`]);
    const result = computeRunPreflight(baseOpts(project, { PATH: process.env.PATH ?? '' }));
    expect(result.model).toBe(model);
    expect(buildPermissionGuidance(result)).toContain(model);
  });

  it('summarizes allowed/disallowed tools in the permission guidance without relaxing them', () => {
    dir = tempDir();
    const project = makeProject(dir, [
      'claude:',
      '  allowedTools: ["Bash(git status:*)"]',
      '  disallowedTools: ["Bash(git push:*)"]',
    ]);
    const result = computeRunPreflight(baseOpts(project, { PATH: process.env.PATH ?? '' }));
    expect(result.allowedTools).toEqual(['Bash(git status:*)']);
    expect(result.disallowedTools).toEqual(['Bash(git push:*)']);
    const guidance = buildPermissionGuidance(result);
    expect(guidance).toContain('Bash(git status:*)');
    expect(guidance).toContain('Bash(git push:*)');
    expect(guidance).toMatch(/do not retry it with different syntax/i);
    expect(guidance).toMatch(/no shell chaining\/piping\/redirection, no network access/i);
  });

  it('does not mistake cmd.exe for the actual Windows verification target', () => {
    if (process.platform !== 'win32') return;
    dir = tempDir();
    const project = makeProject(dir, [
      'verification:',
      '  commands:',
      '    - name: test',
      '      run: ["cmd.exe", "/d", "/c", "gradlew.bat", ":app:assembleDebug"]',
    ]);
    const fakePath = path.join(dir, 'bin');
    fs.mkdirSync(fakePath);
    fs.writeFileSync(path.join(fakePath, 'cmd.exe'), '');
    const missing = computeRunPreflight(baseOpts(project, { PATH: fakePath }));
    expect(missing.checks.find((c) => c.id === 'verify:test')?.status).not.toBe('PASS');

    fs.writeFileSync(path.join(project.repoPath, 'gradlew.bat'), '');
    const present = computeRunPreflight(baseOpts(project, { PATH: fakePath }));
    expect(present.checks.find((c) => c.id === 'verify:test')?.status).toBe('PASS');
  });

  it('refuses to mark shell metacharacters or unrecognized cmd structures as PASS', () => {
    if (process.platform !== 'win32') return;
    dir = tempDir();
    const project = makeProject(dir, [
      'verification:',
      '  commands:',
      '    - name: test',
      '      run: ["cmd.exe", "/d", "/c", "npm run test & echo escaped"]',
    ]);
    const fakePath = path.join(dir, 'bin');
    fs.mkdirSync(fakePath);
    fs.writeFileSync(path.join(fakePath, 'cmd.exe'), '');
    const result = computeRunPreflight(baseOpts(project, { PATH: fakePath }));
    expect(result.checks.find((c) => c.id === 'verify:test')?.status).toBe('UNKNOWN');
    expect(result.blocked).toBe(false);
  });

  it('does not PASS a Windows npm run command when npm or its script is missing', () => {
    if (process.platform !== 'win32') return;
    dir = tempDir();
    const project = makeProject(dir, [
      'verification:',
      '  commands:',
      '    - name: test',
      '      run: ["cmd.exe", "/d", "/c", "npm", "run", "test"]',
    ]);
    const fakePath = path.join(dir, 'bin');
    fs.mkdirSync(fakePath);
    fs.writeFileSync(path.join(fakePath, 'cmd.exe'), '');
    const env = { PATH: fakePath };
    const missingNpm = computeRunPreflight(baseOpts(project, env));
    expect(missingNpm.checks.find((c) => c.id === 'verify:test')?.status).toBe('BLOCK');
    expect(missingNpm.blocked).toBe(true);
    fs.writeFileSync(path.join(fakePath, 'npm.cmd'), '');
    fs.writeFileSync(path.join(project.repoPath, 'package.json'), JSON.stringify({ scripts: {} }));
    const missingScript = computeRunPreflight(baseOpts(project, env));
    expect(missingScript.checks.find((c) => c.id === 'verify:test')?.status).toBe('WARN');
    fs.writeFileSync(path.join(project.repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
    const ready = computeRunPreflight(baseOpts(project, env));
    expect(ready.checks.find((c) => c.id === 'verify:test')?.status).toBe('PASS');
  });

  it('flags a required verification executable that cannot be found and blocks the run', () => {
    dir = tempDir();
    const project = makeProject(dir, [
      'verification:',
      '  commands:',
      '    - name: build',
      '      run: ["definitely-not-a-real-binary-xyz", "test"]',
    ]);
    const result = computeRunPreflight(baseOpts(project, { PATH: path.join(dir, 'empty-path') }));
    const check = result.checks.find((c) => c.id === 'verify:build');
    expect(check?.status).toBe('BLOCK');
    expect(check?.required).toBe(true);
    expect(result.blocked).toBe(true);
    expect(result.status).toBe('BLOCK');
  });

  it('treats a missing allowedTools-only executable as optional (WARN), never blocking', () => {
    dir = tempDir();
    const project = makeProject(dir, ['claude:', '  allowedTools: ["Bash(some-nonexistent-tool-xyz:*)"]']);
    const result = computeRunPreflight(baseOpts(project, { PATH: path.join(dir, 'empty-path') }));
    const check = result.checks.find((c) => c.id === 'tool:some-nonexistent-tool-xyz');
    expect(check?.status).toBe('WARN');
    expect(check?.required).toBe(false);
    expect(result.blocked).toBe(false);
  });

  it('does not run the Android SDK check for a plain Node project', () => {
    dir = tempDir();
    const project = makeProject(dir, [
      'verification:',
      '  commands:',
      '    - name: test',
      '      run: ["node", "-e", "1"]',
    ]);
    const result = computeRunPreflight(baseOpts(project, { PATH: process.env.PATH ?? '' }));
    expect(result.checks.find((c) => c.id === 'android-sdk')).toBeUndefined();
  });

  it('warns about a missing Android SDK without blocking a source-only/bootstrap task', () => {
    dir = tempDir();
    const project = makeProject(dir, [
      'verification:',
      '  commands:',
      '    - name: build',
      '      run: ["./gradlew", "assembleDebug"]',
    ]);
    fs.writeFileSync(path.join(project.repoPath, 'gradlew'), '#!/bin/sh\necho gradle\n', { mode: 0o755 });
    const result = computeRunPreflight(baseOpts(project, { PATH: process.env.PATH ?? '' }));
    const exec = result.checks.find((c) => c.id === 'verify:build');
    const sdk = result.checks.find((c) => c.id === 'android-sdk');
    expect(exec?.status).toBe('PASS');
    expect(sdk?.status).toBe('WARN');
    expect(result.blocked).toBe(false);
  });

  it('does not treat a nonexistent ANDROID_HOME as a working SDK', () => {
    dir = tempDir();
    const project = makeProject(dir, [
      'verification:',
      '  commands:',
      '    - name: build',
      '      run: ["./gradlew", "assembleDebug"]',
    ]);
    fs.writeFileSync(path.join(project.repoPath, 'gradlew'), '#!/bin/sh\necho gradle\n', { mode: 0o755 });
    const result = computeRunPreflight(baseOpts(project, { PATH: process.env.PATH ?? '', ANDROID_HOME: USER_PATH }));
    expect(result.checks.find((c) => c.id === 'android-sdk')?.status).toBe('WARN');
    expect(JSON.stringify(result)).not.toContain(USER_PATH);
    expect(buildPermissionGuidance(result)).not.toContain(USER_PATH);
  });

  it('checks SDK location inside the actual run worktree, not ignored files in the source repo', () => {
    dir = tempDir();
    const project = makeProject(dir, [
      'verification:',
      '  commands:',
      '    - name: build',
      '      run: ["./gradlew", "assembleDebug"]',
    ]);
    const worktree = path.join(dir, 'worktree');
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(worktree, 'gradlew'), '#!/bin/sh\necho gradle\n', { mode: 0o755 });
    const sdk = path.join(dir, 'sdk');
    fs.mkdirSync(path.join(sdk, 'platforms'), { recursive: true });
    fs.mkdirSync(path.join(sdk, 'build-tools'), { recursive: true });
    fs.writeFileSync(path.join(project.repoPath, 'local.properties'), `sdk.dir=${sdk}\n`);
    const options = { ...baseOpts(project, { PATH: process.env.PATH ?? '' }), worktreePath: worktree };
    const missing = computeRunPreflight(options);
    expect(missing.checks.find((c) => c.id === 'android-sdk')?.status).toBe('WARN');
    fs.writeFileSync(path.join(worktree, 'local.properties'), `sdk.dir=${sdk}\n`);
    const present = computeRunPreflight(options);
    expect(present.checks.find((c) => c.id === 'android-sdk')?.status).toBe('PASS');
    expect(JSON.stringify(present)).not.toContain(sdk);
  });

  it('passes SDK readiness only when the referenced SDK directory has core components', () => {
    dir = tempDir();
    const project = makeProject(dir, [
      'verification:',
      '  commands:',
      '    - name: build',
      '      run: ["./gradlew", "assembleDebug"]',
    ]);
    fs.writeFileSync(path.join(project.repoPath, 'gradlew'), '#!/bin/sh\necho gradle\n', { mode: 0o755 });
    const sdk = path.join(dir, 'valid-sdk');
    fs.mkdirSync(path.join(sdk, 'platforms'), { recursive: true });
    fs.mkdirSync(path.join(sdk, 'build-tools'), { recursive: true });
    const result = computeRunPreflight(baseOpts(project, { PATH: process.env.PATH ?? '', ANDROID_HOME: sdk }));
    expect(result.checks.find((c) => c.id === 'android-sdk')?.status).toBe('PASS');
    expect(result.blocked).toBe(false);
    expect(JSON.stringify(result)).not.toContain(sdk);
  });

  it('never surfaces environment variable values or secrets in checks or guidance text', () => {
    dir = tempDir();
    const project = makeProject(dir, ['claude:', '  passEnv: [MY_TOKEN]']);
    const result = computeRunPreflight(
      baseOpts(project, {
        PATH: process.env.PATH ?? '',
        ANTHROPIC_API_KEY: SECRET,
        MY_TOKEN: SECRET,
        ANDROID_HOME: USER_PATH,
      }),
    );
    const serialized = JSON.stringify(result) + buildPermissionGuidance(result);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(USER_PATH);
  });

  it('reports a contradiction when a tool pattern is both allowed and disallowed', () => {
    dir = tempDir();
    const project = makeProject(dir, [
      'claude:',
      '  allowedTools: ["Bash(git push:*)"]',
      '  disallowedTools: ["Bash(git push:*)"]',
    ]);
    const result = computeRunPreflight(baseOpts(project, { PATH: process.env.PATH ?? '' }));
    const contradiction = result.checks.find((c) => c.id === 'tool-contradiction');
    expect(contradiction?.status).toBe('WARN');
    expect(contradiction?.required).toBe(false);
  });

  it('warns (without blocking) when permissionMode is bypassPermissions', () => {
    dir = tempDir();
    const project = makeProject(dir, ['claude:', '  permissionMode: bypassPermissions']);
    const result = computeRunPreflight(baseOpts(project, { PATH: process.env.PATH ?? '' }));
    const check = result.checks.find((c) => c.id === 'permission-mode');
    expect(check?.status).toBe('WARN');
    expect(result.blocked).toBe(false);
  });

  it('reports no approved verification commands as informational, not a blocker', () => {
    dir = tempDir();
    const project = makeProject(dir, []);
    const result = computeRunPreflight(baseOpts(project, { PATH: process.env.PATH ?? '' }));
    const check = result.checks.find((c) => c.id === 'no-verification-commands');
    expect(check?.status).toBe('WARN');
    expect(result.blocked).toBe(false);
    expect(buildPermissionGuidance(result)).toMatch(/cannot turn a self-reported test result into a verified PASS/i);
  });
});
