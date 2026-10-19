#!/usr/bin/env node
import { loadConfig } from '../config/schema.js';
import { DevControlError } from '../util/errors.js';
import { createLogger } from '../util/logger.js';
import { registerSecretsFromEnv } from '../util/redact.js';
import { Daemon } from './server.js';

/** Foreground daemon entry point (`devcontrol daemon start` spawns this detached). */
export async function runDaemon(): Promise<void> {
  registerSecretsFromEnv(process.env);
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  let exiting = false;
  const daemon = await Daemon.start({ config, logger, onShutdown: () => process.exit(0) });

  const shutdown = (signal: string) => {
    if (exiting) return;
    exiting = true;
    logger.info('signal received', { signal });
    void daemon.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
  process.on('uncaughtException', (err) => {
    logger.error('uncaught exception', { error: err.stack ?? String(err) });
  });
  process.on('unhandledRejection', (err) => {
    logger.error('unhandled rejection', { error: String(err) });
  });
}

runDaemon().catch((err: unknown) => {
  const message = err instanceof DevControlError ? err.message : String((err as Error)?.stack ?? err);
  process.stderr.write(`devcontrol daemon: ${message}\n`);
  process.exit(err instanceof DevControlError ? err.exitCode : 1);
});
