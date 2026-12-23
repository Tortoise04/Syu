import { promises as fs } from 'node:fs';
import path from 'node:path';
import { localDir } from './digest.ts';
import type { RuleSnapshot } from './runtime.ts';
import type { PerfRow } from './perf.ts';

/** 快照先记索引；性能流只做有界、串行、异步追加，不阻塞判定。 */
export async function openObserver(base: string | undefined, dataDir: string, warn: (s:string)=>void) {
  let dir = '';
  if (base) {
    try { dir = await localDir(base, dataDir, 'syu-observe'); }
    catch { warn('独立目录不可用，未写观测文件；守卫继续运行'); }
  } else warn('未指定独立目录，未写观测文件');

  let queued = 0, lost = 0, indexReady = false;
  let pending = Promise.resolve();
  const reportLoss = () => {
    lost++;
    if (lost === 1 || lost % 1000 === 0) warn(`性能写入失败或队列满，累计缺失 ${lost} 行`);
  };
  const emit = (row:PerfRow) => {
    if (!dir || !indexReady) return;
    if (queued >= 2048) { reportLoss(); return; }
    const day = row.ts.slice(0,10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) { reportLoss(); return; }
    queued++;
    pending = pending.then(async () => {
      try {
        await fs.appendFile(path.join(dir,`perf-${day}.jsonl`),JSON.stringify(row)+'\n',{mode:0o600});
      } catch { reportLoss(); }
      finally { queued--; }
    });
  };
  return {
    emit,
    flush: () => pending,
    async register(snapshot:RuleSnapshot) {
      if (!dir) return;
      try {
        await fs.appendFile(path.join(dir,'snapshots.jsonl'),JSON.stringify(snapshot)+'\n',{mode:0o600});
        indexReady = true;
      } catch {
        // 首次启动无磁盘时降级；已在正常采样时，失败的热更不能切入无索引版本。
        warn('运行快照索引写入失败');
        if (indexReady) throw Error('快照不可持久化');
      }
    },
    status: () => !indexReady ? '仅内存，未采集性能' : `本地观测 · 缺失 ${lost} 行`,
  };
}
