#!/usr/bin/env node
/**
 * Fake Claude Code CLI for tests. Speaks the same `-p --output-format stream-json` protocol
 * as the real CLI. Behaviour is scripted by directives inside the prompt (the task spec):
 *
 *   <!-- fake: write <path> <text...> -->     create/overwrite a file (Write tool)
 *   <!-- fake: append <path> <text...> -->    append a line
 *   <!-- fake: delete <path> -->              delete a file
 *   <!-- fake: binary <path> -->              write a small binary file
 *   <!-- fake: commit <message...> -->        git add -A && git commit in the worktree
 *   <!-- fake: say <text...> -->              assistant text message
 *   <!-- fake: sleep <ms> -->                 pause
 *   <!-- fake: hang -->                       never finish on its own
 *   <!-- fake: spawn-child <pidfile> -->      start a long-lived grandchild, write its pid to <pidfile>
 *   <!-- fake: ignore-sigterm -->             ignore graceful termination
 *   <!-- fake: stderr <text...> -->           write a line to stderr
 *   <!-- fake: secret -->                     echo $FAKE_SECRET-like values into the stream
 *   <!-- fake: unknown -->                    emit an undocumented message type
 *   <!-- fake: thinking-ticks <n> -->         emit n system/thinking_tokens messages
 *   <!-- fake: flood <n> -->                  emit n assistant messages as fast as possible
 *   <!-- fake: garbage -->                    emit a non-JSON line
 *   <!-- fake: split -->                      write the next messages in tiny chunks (incl. mid-UTF-8)
 *   <!-- fake: duplicate -->                  re-emit the previous message (same uuid)
 *   <!-- fake: result-error <text...> -->     finish with an error result (exit 1)
 *   <!-- fake: no-result -->                  exit 0 without a result message
 *   <!-- fake: exit <code> -->                exit immediately with code (no result)
 */
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('9.9.9 (Fake Claude Code)\n');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'fake' }) + '\n');
  process.exit(0);
}
if (!args.includes('-p')) {
  process.stderr.write('fake-claude: only -p mode is supported\n');
  process.exit(2);
}

const prompt = fs.readFileSync(0, 'utf8');
const directives = [...prompt.matchAll(/^\s*(?:<!--\s*)?fake:\s*(.+?)\s*(?:-->)?\s*$/gm)].map((m) => m[1]);
const sessionId = crypto.randomUUID();
let split = false;
let last = null;
let toolCounter = 0;

function emit(obj) {
  const msg = { ...obj, uuid: obj.uuid ?? crypto.randomUUID(), session_id: sessionId };
  last = msg;
  const line = JSON.stringify(msg) + '\n';
  if (!split) {
    process.stdout.write(line);
    return;
  }
  const buf = Buffer.from(line, 'utf8');
  for (let i = 0; i < buf.length; i += 3) process.stdout.write(buf.subarray(i, i + 3));
}
const say = (text) =>
  emit({
    type: 'assistant',
    message: { id: `msg_${toolCounter}`, role: 'assistant', content: [{ type: 'text', text }] },
  });
function tool(name, input, resultText, isError = false) {
  const id = `toolu_fake_${++toolCounter}`;
  emit({
    type: 'assistant',
    message: { id: `msg_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
  emit({
    type: 'user',
    message: {
      role: 'user',
      content: [{ tool_use_id: id, type: 'tool_result', content: resultText, is_error: isError }],
    },
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let turns = 0;
function result(isError, text, subtype = isError ? 'error_during_execution' : 'success') {
  emit({
    type: 'result',
    subtype,
    is_error: isError,
    result: text,
    num_turns: turns,
    duration_ms: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

emit({
  type: 'system',
  subtype: 'init',
  cwd: process.cwd(),
  session_id: sessionId,
  model: 'fake-model',
  tools: ['Read', 'Write', 'Edit', 'Bash'],
  permissionMode: args[args.indexOf('--permission-mode') + 1],
  claude_code_version: '9.9.9',
});

let finished = false;
for (const d of directives) {
  turns++;
  const [cmd, ...rest] = d.split(/\s+/);
  const arg = rest.join(' ');
  switch (cmd) {
    case 'write': {
      const [p, ...text] = rest;
      fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
      fs.writeFileSync(p, text.join(' ') + '\n');
      tool('Write', { file_path: path.resolve(p), content: text.join(' ') }, `File created: ${p}`);
      break;
    }
    case 'append': {
      const [p, ...text] = rest;
      fs.appendFileSync(p, text.join(' ') + '\n');
      tool('Edit', { file_path: path.resolve(p) }, `Edited ${p}`);
      break;
    }
    case 'delete':
      fs.rmSync(arg, { force: true });
      tool('Bash', { command: `rm ${arg}` }, '');
      break;
    case 'binary':
      fs.mkdirSync(path.dirname(path.resolve(arg)), { recursive: true });
      fs.writeFileSync(arg, Buffer.from([0, 1, 2, 3, 0, 255, 254, 0, 10, 0]));
      tool('Write', { file_path: path.resolve(arg) }, 'binary written');
      break;
    case 'commit':
      execFileSync('git', ['add', '-A']);
      execFileSync('git', [
        '-c',
        'user.name=fake',
        '-c',
        'user.email=fake@example.com',
        'commit',
        '-q',
        '-m',
        arg || 'fake commit',
      ]);
      tool('Bash', { command: 'git commit' }, 'committed');
      break;
    case 'say':
      say(arg);
      break;
    case 'sleep':
      await sleep(Number(arg));
      break;
    case 'hang':
      say('Working on something long...');
      setInterval(() => {}, 1 << 30);
      await new Promise(() => {});
      break;
    case 'spawn-child': {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
      fs.writeFileSync(arg, String(child.pid));
      tool('Bash', { command: 'start background worker' }, `pid ${child.pid}`);
      break;
    }
    case 'ignore-sigterm':
      process.on('SIGTERM', () => {});
      process.on('SIGINT', () => {});
      break;
    case 'stderr':
      process.stderr.write(arg + '\n');
      break;
    case 'secret':
      say(`Leaking ${process.env.ANTHROPIC_API_KEY ?? 'no-key'} and sk-ant-api03-FAKEFAKEFAKEFAKEFAKE1234`);
      tool(
        'Bash',
        { command: 'env', api_key: 'sk-ant-api03-inputsecretinputsecret' },
        `ANTHROPIC_API_KEY=${process.env.ANTHROPIC_API_KEY ?? ''}`,
      );
      break;
    case 'unknown':
      emit({ type: 'mystery_event', detail: { answer: 42 } });
      break;
    case 'ls-files': {
      // Appends {attempt-independent} list of files present at this point (excluding .git) to <out>.
      const walk = (d, pre = '') =>
        fs
          .readdirSync(d, { withFileTypes: true })
          .flatMap((e) =>
            e.name === '.git'
              ? []
              : e.isDirectory()
                ? walk(path.join(d, e.name), `${pre}${e.name}/`)
                : [`${pre}${e.name}`],
          );
      fs.appendFileSync(arg, JSON.stringify(walk(process.cwd()).sort()) + '\n');
      tool('Bash', { command: 'ls -R' }, 'listed');
      break;
    }
    case 'append-if-exists': {
      const [p, ...text] = rest;
      if (fs.existsSync(p)) fs.appendFileSync(p, text.join(' ') + '\n');
      tool('Edit', { file_path: path.resolve(p) }, 'maybe edited');
      break;
    }
    case 'junction': {
      // Directory link (junction on Windows, symlink elsewhere): <link> -> <target>.
      const [link, target] = rest;
      fs.mkdirSync(path.dirname(path.resolve(link)), { recursive: true });
      fs.symlinkSync(path.resolve(target), link, process.platform === 'win32' ? 'junction' : 'dir');
      tool('Bash', { command: `ln -s ${target} ${link}` }, 'linked');
      break;
    }
    case 'read-file': {
      // Records whether <path> was readable from here (never its content) into <out>.
      const [p, out] = rest;
      let readable;
      try {
        fs.readFileSync(p);
        readable = true;
      } catch {
        readable = false;
      }
      fs.appendFileSync(out, JSON.stringify({ path: p, readable }) + '\n');
      tool('Read', { file_path: path.resolve(p) }, readable ? 'read' : 'not found');
      break;
    }
    case 'bigfile': {
      const [p, mb] = rest;
      fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
      fs.writeFileSync(p, Buffer.alloc(Number(mb) * 1024 * 1024, 120));
      tool('Write', { file_path: path.resolve(p) }, 'big file written');
      break;
    }
    case 'env-dump':
      // Records which environment variable NAMES Claude received (never values).
      fs.writeFileSync(arg, JSON.stringify(Object.keys(process.env).sort()));
      tool('Bash', { command: 'env' }, 'listed');
      break;
    case 'flood': {
      // Many assistant messages as fast as possible (load tests).
      const total = Number(arg);
      let chunk = '';
      for (let i = 1; i <= total; i++) {
        const msg = {
          type: 'assistant',
          uuid: crypto.randomUUID(),
          session_id: sessionId,
          message: {
            id: `msg_f${i}`,
            role: 'assistant',
            content: [{ type: 'text', text: `flood message ${i}` }],
          },
        };
        chunk += JSON.stringify(msg) + '\n';
        if (i % 500 === 0 || i === total) {
          await new Promise((r) => process.stdout.write(chunk, r));
          chunk = '';
        }
      }
      break;
    }
    case 'thinking-ticks':
      for (let i = 0; i < Number(arg); i++)
        emit({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: i });
      break;
    case 'garbage':
      process.stdout.write('this is not json {\n');
      break;
    case 'split':
      split = true;
      say('분할된 UTF-8 메시지 — 한글과 emoji 🚀 테스트');
      break;
    case 'duplicate':
      if (last) process.stdout.write(JSON.stringify(last) + '\n');
      break;
    case 'result-turn-limit':
    case 'result-budget-limit':
    case 'result-error':
      result(true, arg || 'fake failure', cmd === 'result-turn-limit' ? 'error_max_turns' : cmd === 'result-budget-limit' ? 'error_max_budget_usd' : 'error_during_execution');
      finished = true;
      await new Promise((r) => process.stdout.write('', r));
      process.exit(1);
      break;
    case 'no-result':
      finished = true;
      await new Promise((r) => process.stdout.write('', r));
      process.exit(0);
      break;
    case 'exit':
      finished = true;
      await new Promise((r) => process.stdout.write('', r));
      process.exit(Number(arg));
      break;
    default:
      process.stderr.write(`fake-claude: unknown directive ${cmd}\n`);
  }
}
if (!finished) {
  say('All requested changes are done.');
  result(false, 'Done.');
}
