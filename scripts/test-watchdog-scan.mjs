// Synthetic only: replace process operations before importing watchdog, never open QQ or send alerts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {registerHooks} from 'node:module';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'syu-scan-'));
const fake=globalThis.__scanTest={rows:[{pid:11}],online:true,stops:0,starts:0,mtime:0};
let intercepted=false;const hook=registerHooks({resolve(s,c,next){
  if(s.endsWith('/procs.ts')&&c.parentURL?.endsWith('/watchdog.ts')&&(intercepted=true))return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent([
    'const f=globalThis.__scanTest;',
    'export async function findNapcatProcs(){if(f.error)throw Error();return f.rows}',
    'export async function probeLogin(){return {online:f.online}}',
    'export function qrInfo(){return {mtime:f.mtime,ageSec:(Date.now()-f.mtime)/1000,size:100,exists:!!f.mtime}}',
    'export async function stopNapcat(c,allow){f.beforeStop?.();if(!allow(f.rows.map(x=>x.pid)))return {cancelled:true,stopped:[]};f.stops++;f.rows=[];return {stopped:[11]}}',
    'export async function startNapcat(){f.starts++;f.rows=[{pid:12}];return {started:false}}',
  ].join(' '))};return next(s,c);
}});
const {startWatchdog}=await import('../src/console/watchdog.ts');
assert.ok(intercepted,'must replace process operations');hook.deregister();
let tick, wd;const orig=globalThis.setInterval,now=Date.now;let time=now();Date.now=()=>time;
globalThis.setInterval=fn=>{tick=fn;return {unref(){}}};
// The watchdog itself awaits setImmediate to measure event-loop lag. Drain both turns before advancing the clock.
const drain=()=>new Promise(r=>setImmediate(()=>setImmediate(r)));
const run=async(ms=30000)=>{time+=ms;tick();await drain()};
const start=async()=>{wd?.stop();wd=startWatchdog({cfg:{napcatDir:dir},consoleDir:dir,alertTargets:()=>[],wsUrl:'mock:',offlineThreshold:2});await drain()};
try {
  await start();fake.online=false;fake.mtime=time+1;await run();assert.equal(wd.status().waitingForScan,true);
  fake.mtime=0;await run(8*3600000);await start();await run();assert.equal(fake.stops,0);assert.equal(wd.status().waitingForScan,true);
  fake.error=true;await run();fake.error=false;assert.equal(fake.starts,0);
  fake.online=true;await run();assert.equal(wd.status().waitingForScan,false);assert.equal(wd.status().consecutiveOffline,0);
  fake.online=false;fake.mtime=time-100;await run();assert.equal(wd.status().waitingForScan,false);
  fake.beforeStop=()=>{fake.mtime=time};await run();assert.equal(fake.stops,0);assert.equal(wd.status().waitingForScan,true);
  fake.beforeStop=undefined;fake.rows=[];await run();assert.equal(fake.starts,1);assert.equal(fake.stops,0);
  fake.online=true;await run();fake.online=false;fake.mtime=0;await run();await run();assert.equal(fake.stops,1);assert.equal(fake.starts,2);
  wd.setArmed(false);await run(600000);await run();assert.equal(fake.stops,1);
  console.log('PASS scan, stale code, restart persistence, scan race, process loss, probe failure, normal recovery, manual disarm');
} finally {wd?.stop();globalThis.setInterval=orig;Date.now=now;delete globalThis.__scanTest;if(path.dirname(dir)===os.tmpdir()&&path.basename(dir).startsWith('syu-scan-'))fs.rmSync(dir,{recursive:true,force:true})}
