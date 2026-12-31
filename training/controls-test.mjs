import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Trainer, readCheckpoint, atomicJSON } from './trainer.mjs';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zilch-controls-test-'));
let child;
try {
  const retained = path.join(dir, 'retention');
  const trainer = new Trainer({ out: retained, backend: 'cpu', config: { checkpointEvery: 1, evalGames: 2, keepCheckpoints: 2 } });
  atomicJSON(path.join(retained, 'pins.json'), { selected: 'checkpoint-00000001.json', checkpoints: ['checkpoint-00000002.json'] });
  fs.writeFileSync(path.join(retained, 'user-note.json'), '{"preserve":true}');
  const write = process.stdout.write; process.stdout.write = () => true;
  try { await trainer.run(5); } finally { process.stdout.write = write; }
  const names = fs.readdirSync(retained).filter(n => /^checkpoint-\d+\.json$/.test(n)).sort();
  assert.deepEqual(names, [0, 1, 2, 4, 5].map(n => 'checkpoint-' + String(n).padStart(8, '0') + '.json'));
  assert.equal(fs.readFileSync(path.join(retained, 'user-note.json'), 'utf8'), '{"preserve":true}');
  const live = path.join(dir, 'continuous');
  child = spawn(process.execPath, [path.join(import.meta.dirname, 'cli.mjs'), 'train', '--backend', 'cpu', '--out', live,
    '--continuous', '--intensity', '.5', '--checkpoint-every', '16', '--eval-games', '4', '--keep-checkpoints', '3'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = ''; child.stderr.on('data', chunk => { errors += chunk; });
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  let deadline = Date.now() + 30000;
  let snapshot;
  while (Date.now() < deadline) {
    try { snapshot = JSON.parse(fs.readFileSync(path.join(live, 'telemetry.json'), 'utf8')); } catch {}
    if (snapshot?.games >= 32 && snapshot.updates > 0) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(snapshot?.continuous && snapshot.games >= 32 && snapshot.updates > 0, 'Continuous counters did not advance');
  assert.equal(snapshot.intensity, .5);
  assert.ok(snapshot.timing.throttleSleepSeconds > 0, 'Duty cycle did not actually rest');
  atomicJSON(path.join(live, 'control.json'), { intensity: .25 });
  deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    snapshot = JSON.parse(fs.readFileSync(path.join(live, 'telemetry.json'), 'utf8'));
    if (snapshot.intensity === .25) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(snapshot.intensity, .25, 'Live intensity change was not applied');
  child.kill('SIGTERM');
  let exitTimer;
  const ended = await Promise.race([exit, new Promise(resolve => { exitTimer = setTimeout(() => resolve(null), 10000); })]);
  clearTimeout(exitTimer);
  assert.deepEqual(ended, { code: 0, signal: null }, errors);
  const stopped = JSON.parse(fs.readFileSync(path.join(live, 'telemetry.json'), 'utf8'));
  assert.equal(stopped.status, 'stopped');
  const saved = readCheckpoint(path.join(live, stopped.checkpoint));
  assert.equal(saved.games, stopped.games); assert.equal(saved.steps, stopped.steps);
  assert.equal(saved.trainingBackend, 'cpu-reference');
  assert.equal(saved.config.intensity, .25, 'Resume checkpoint lost intensity');
  console.log(JSON.stringify({ passed: true, retention: names, preservedUserFile: true,
    continuous: { games: stopped.games, updates: stopped.updates, liveIntensityAppliedAndSaved: saved.config.intensity,
      throttleSleepSeconds: stopped.timing.throttleSleepSeconds, stoppedAtGameBoundary: true, checkpoint: stopped.checkpoint } }));
} finally { if (child && child.exitCode === null) { child.kill('SIGTERM'); await new Promise(resolve => { child.once('exit', resolve); setTimeout(resolve, 10000).unref(); }); } fs.rmSync(dir, { recursive: true, force: true }); }
