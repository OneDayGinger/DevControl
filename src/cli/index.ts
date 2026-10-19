#!/usr/bin/env node
import { main } from './program.js';

const controller = new AbortController();
process.once('SIGINT', () => controller.abort());

const code = await main(process.argv.slice(2), {
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  env: process.env,
  cwd: process.cwd(),
  signal: controller.signal,
});
process.exitCode = code;
