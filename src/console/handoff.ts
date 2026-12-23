import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { log } from '../log.ts';

// Windows 运维：仅在本机非同步观测目录有短期、绑定父子 PID 的升级请求时，
// 让控制台的下一代仍在同一桌面运行。绝不停止进程，不接收命令、路径或参数。
// 操作员单独核对并停止旧控制台；超时不接班。无请求时不访问端口。
export function prepareConsoleHandoff(dir: string | undefined, port: number): void {
  if (process.platform !== 'win32' || !dir || port !== 8790) return;
  const parent = process.ppid;
  const request = join(dir, 'syu-observe', `handoff-${parent}.json`);
  if (!existsSync(request)) return;
  const alive = () => {
    try { process.kill(parent, 0); return true; }
    catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
  };
  try {
    const { consolePid, expires } = JSON.parse(readFileSync(request, 'utf8'));
    if (consolePid !== parent || !Number.isSafeInteger(expires) || expires <= Date.now() ||
        expires > Date.now() + 180_000 || !alive()) return;
    log.info('[console] handoff ready');
    const timer = setInterval(() => {
      if (Date.now() >= expires || !existsSync(request)) { clearInterval(timer); return; }
      if (alive()) return;
      clearInterval(timer);
      const child = spawn(process.execPath, ['src/console/server.ts'], {
        cwd: process.cwd(), detached: true, windowsHide: true, stdio: 'ignore',
      });
      child.once('error', () => log.warn('[console] handoff failed'));
      child.unref();
    }, 500);
    timer.unref();
  } catch { log.warn('[console] invalid handoff request'); }
}
