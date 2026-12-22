import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Request, Response } from 'express';

const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

export async function desktopSession(req: Request, res: Response) {
  // This route precedes CORS. Only the initiating local tab receives the capture stream.
  if (!local.test(req.headers.host ?? '') || req.get('sec-fetch-site') !== 'same-origin' ||
      !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.get('origin') ?? '') ||
      req.get('x-decision-desk') !== 'shortcuts') {
    res.sendStatus(403);
    return;
  }
  if (process.platform !== 'win32') {
    res.sendStatus(501);
    return;
  }

  res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store, no-transform' });
  res.flushHeaders();
  let dir: string | undefined;
  try {
    const framework = path.join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
    dir = await mkdtemp(path.join(tmpdir(), 'decision-desk-'));
    const exe = path.join(dir, 'DesktopCapture.exe');
    const refs = ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase']
      .map(name => '/reference:' + path.join(framework, 'WPF', name + '.dll'));
    await promisify(execFile)(path.join(framework, 'csc.exe'), [
      '/nologo', '/target:winexe', '/out:' + exe, ...refs, fileURLToPath(new URL('./DesktopCapture.cs', import.meta.url)),
    ], { windowsHide: true, timeout: 20000 });
    if (res.destroyed) return;
    const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    res.on('close', () => child.kill());
    child.stdout.pipe(res, { end: false });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', () => resolve());
    });
    res.end();
  } catch {
    if (!res.destroyed) res.end('unavailable\n');
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
