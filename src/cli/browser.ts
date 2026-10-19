import { spawn } from 'node:child_process';

/** Opens an http(s) URL in the default browser without a shell. */
export function openInBrowser(url: string): Promise<void> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return Promise.reject(new Error(`Refusing to open non-http URL: ${url}`));
  }
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', parsed.href]]
      : process.platform === 'darwin'
        ? ['open', [parsed.href]]
        : ['xdg-open', [parsed.href]];
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd as string, args as string[], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      });
      child.on('error', () => resolve());
      child.unref();
      resolve();
    } catch {
      resolve();
    }
  });
}
