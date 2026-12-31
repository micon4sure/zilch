#!/usr/bin/env bun
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, readdir, mkdir, access, writeFile, rename } from 'node:fs/promises';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import { atomicJSON, readCheckpoint, validateBaselines } from './trainer.mjs';
import { EvaluationRound } from './evaluation-round.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function option(name, fallback) {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`--${name} needs a value`);
  return args[i + 1];
}
if (args.includes('--help')) {
  console.log('Usage: bun serve.mjs [--port 8765] [--out ./runs/dashboard]\nLocal training dashboard. Binds only 127.0.0.1. Start continuous or finite CPU training from the browser; GPU is an explicit option.');
  process.exit(0);
}
const port = Number(option('port', '8765'));
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Port must be between 1024 and 65535');
const out = path.resolve(option('out', path.join(here, 'runs', 'dashboard')));
let activeOut = option('run', '.') === '.' ? out : path.join(out, option('run', '.'));
if (path.dirname(activeOut) !== out && activeOut !== out) throw new Error('Initial run must be a direct child of --out');
const runPattern = /^(?:run|branch|cpu|gpu)-[A-Za-z0-9-]+$/;
const csrf = randomBytes(24).toString('hex');
const checkpointPattern = /^checkpoint-\d{8,12}\.json$/;
let activeProfile = option('profile', 'tiny-500');
let child = null;
let childInfo = { running: false, operation: null, startedAt: null, exitCode: null, error: null, log: '' };
let evaluation = null;
let stdoutBuffer = '';
// CPU is the selected default. GPU is an explicit option with a real kernel probe.
const cpuBackend = { trainingAvailable: true, trainingDevice: 'CPU', inferenceDevice: 'CPU', verified: true, reason: 'CPU training / CPU inference. Continuous training runs until Pause or Stop.' };
let gpuBackend = { trainingAvailable: false, trainingDevice: 'GPU pending', inferenceDevice: 'CPU', verified: false, reason: 'GPU training backend has not been connected yet.' };
let probePromise = null;
async function probeBackend() {
  if (probePromise) return probePromise;
  if (child) return gpuBackend;
  probePromise = (async () => {
    const probeFile = path.join(here, 'gpu-probe.py');
    try { await access(probeFile); }
    catch { gpuBackend = { ...gpuBackend, trainingAvailable: false, verified: false, reason: 'GPU probe is not installed yet. Training remains disabled.' }; return gpuBackend; }
    return new Promise(resolve => {
      let output = '', errors = '', settled = false;
      const probe = spawn(option('python', 'python3'), [probeFile], { cwd: here, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => { probe.kill('SIGTERM'); finish(null, 'GPU probe timed out; training remains disabled.'); }, 30000);
      function finish(result, error) {
        if (settled) return;
        settled = true; clearTimeout(timer);
        const verified = !error && result?.ok === true && result?.hipAvailable === true && result?.kernelVerified === true;
        const device = result?.name ?? (typeof result?.device === 'string' ? result.device : result?.device?.name) ?? 'HIP GPU';
        gpuBackend = { ...result, trainingAvailable: verified, trainingDevice: verified ? 'HIP GPU' : 'GPU unavailable',
          inferenceDevice: 'CPU', verified, device, deviceIndex: result?.device, reason: verified ? `Training on ${device} with HIP (${result?.architecture ?? result?.gfx ?? 'verified kernel'}); inference on CPU.` : error ?? result?.error ?? result?.reason ?? 'GPU training kernel was not verified. Training remains disabled.' };
        resolve(gpuBackend);
      }
      probe.stdout.on('data', chunk => { output = (output + String(chunk)).slice(-1000000); });
      probe.stderr.on('data', chunk => { errors = (errors + String(chunk)).slice(-4000); });
      probe.on('error', error => finish(null, error.message));
      probe.on('close', code => {
        let result = null;
        try { result = JSON.parse(output.trim()); }
        catch { for (const line of output.trim().split('\n').reverse()) { try { result = JSON.parse(line); break; } catch {} } }
        finish(result, code === 0 ? null : errors.trim() || `GPU probe exited with code ${code}`);
      });
    });
  })();
  try { return await probePromise; } finally { probePromise = null; }
}

async function readJSON(filename) {
  try { return JSON.parse(await readFile(path.join(activeOut, filename), 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}
async function profileManifest() { return readJSON('profiles.json'); }
async function profileDirectory() {
  const manifest = await profileManifest();
  if (!manifest) return activeOut;
  if (activeProfile === 'allrounder') return null;
  const profile = manifest.profiles.find(p => p.id === activeProfile);
  if (!profile || profile.directory !== 'profiles/' + profile.id) throw Error('Invalid specialist profile directory');
  return path.join(activeOut, profile.directory);
}
async function readProfileJSON(name) {
  const manifest = await profileManifest();
  if (manifest && activeProfile === 'allrounder') {
    if (checkpointPattern.test(name) && Number(name.match(/\d+/)[0]) === manifest.allrounder.games) return JSON.parse(await readFile(manifest.allrounder.checkpoint, 'utf8'));
    return null;
  }
  try { return JSON.parse(await readFile(path.join(await profileDirectory(), name), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function displayedTelemetry(raw) {
  if (!raw?.profiles) return raw;
  if (activeProfile === 'allrounder') {
    const c = readCheckpoint(raw.allrounder.checkpoint), model = c.architecture;
    const state = raw.allrounder.originalEvaluationState, round = state?.active ? new EvaluationRound({ saved: state.active }).progress() : null;
    return { status: 'reference', mode: 'Protected allrounder reference', games: c.games, updates: c.metadata.updates, steps: c.steps, architecture: model, network: c.network,
      config: c.config, loss: null, history: c.history, latestEvaluation: c.metadata.evaluation, largeEvaluation: round, intensity: raw.intensity, elapsedSeconds: 0, gamesPerSecond: 0,
      profileInfo: raw.allrounder, evaluationCadence: raw.evaluationCadence, scheduler: raw.scheduler, checkpoint: 'checkpoint-' + String(c.games).padStart(8, '0') + '.json' };
  }
  return { ...raw.profiles[activeProfile], intensity: raw.intensity, evaluationCadence: raw.evaluationCadence, scheduler: raw.scheduler, evaluationError: raw.evaluationError };
}
async function checkpointNames() {
  const manifest = await profileManifest();
  if (manifest && activeProfile === 'allrounder') return ['checkpoint-' + String(manifest.allrounder.games).padStart(8, '0') + '.json'];
  try { return (await readdir(await profileDirectory())).filter(name => checkpointPattern.test(name)).sort().reverse(); }
  catch (err) { if (err.code === 'ENOENT') return []; throw err; }
}
function checkedCheckpoint(value) {
  if (typeof value !== 'string' || !checkpointPattern.test(value)) throw new Error('Choose a checkpoint from this run directory');
  return value;
}
async function checkpointList() {
  const champion = await readProfileJSON('champion.json');
  const pins = await readProfileJSON('pins.json');
  const names = await checkpointNames();
  return Promise.all(names.map(async name => {
    try {
      const data = await readProfileJSON(name);
      const supported = [2, 3].includes(data?.schemaVersion) && ['native-hip', 'cpu-reference'].includes(data?.trainingBackend);
      const trainingBackend = data?.trainingBackend === 'native-hip' ? 'gpu' : data?.trainingBackend === 'cpu-reference' ? 'cpu' : null;
      return { filename: name, metadata: data?.metadata ?? {}, schemaVersion: data?.schemaVersion, backend: trainingBackend, resumable: supported && activeProfile !== 'allrounder', evaluatable: supported && activeProfile !== 'allrounder', champion: champion?.checkpoint === name, selected: pins?.selected === name, pinned: pins?.checkpoints?.includes(name) ?? false };
    } catch { return { filename: name, metadata: {}, unreadable: true, champion: false }; }
  }));
}
async function runList() {
  let entries = [];
  try { entries = await readdir(out, { withFileTypes: true }); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  return [{ name: '.', path: out }, ...entries.filter(entry => entry.isDirectory() && runPattern.test(entry.name)).map(entry => ({ name: entry.name, path: path.join(out, entry.name) })).reverse()];
}
function newRunDirectory(prefix) {
  return path.join(out, `${prefix}-${new Date().toISOString().replace(/[^0-9TZ]/g, '')}-${randomBytes(3).toString('hex')}`);
}
function integer(value, fallback, name, min, max) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return n;
}
function intensityValue(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0.05 || n > 1) throw new Error('Intensity must be between 0.05 and 1');
  return n;
}
async function setIntensity(body) {
  const intensity = intensityValue(body.intensity);
  const directory = activeOut;
  const previous = await readJSON('control.json') ?? {};
  await mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `control.json.tmp-${randomBytes(6).toString('hex')}`);
  await writeFile(temporary, JSON.stringify({ ...previous, intensity }) + '\n', { mode: 0o600 });
  await rename(temporary, path.join(directory, 'control.json'));
  return { ok: true, intensity };
}
function appendLog(chunk) {
  const text = String(chunk);
  childInfo.log = (childInfo.log + text).slice(-16000);
}
async function requestEvaluation(body) {
  if (activeProfile === 'allrounder' && await profileManifest()) throw Error('The protected allrounder is read-only');
  const name = checkedCheckpoint(body.checkpoint), file = path.join(await profileDirectory(), name);
  const bytes = fs.readFileSync(file), saved = readCheckpoint(file);
  if (!saved.baselines?.frozen) throw new Error('This checkpoint lacks the two immutable baselines');
  validateBaselines(saved.baselines);
  const perTarget = integer(body.perTarget, 1000, 'Completed games per target per baseline', 2, 100000);
  const request = { id: randomUUID(), profileId: await profileManifest() ? activeProfile : null, perTarget, seed: integer(body.seed, 1873910321, 'Held-out evaluation seed', 0, 4294967295),
    snapshot: EvaluationRound.snapshot(saved, name, createHash('sha256').update(bytes).digest('hex')) };
  new EvaluationRound(request);
  atomicJSON(path.join(activeOut, 'evaluation-request.json'), request);
  return { ok: true, queued: true, coalesced: true, checkpoint: name, perTarget, requestedGames: perTarget * saved.config.targets.length * 2 };
}
async function startOperation(operation, body) {
  const selectedBackend = body.backend ?? 'cpu';
  if (!['cpu', 'gpu'].includes(selectedBackend)) throw new Error('Backend must be cpu or gpu');
  if (operation === 'train' && selectedBackend === 'gpu' && !gpuBackend.trainingAvailable) throw Object.assign(new Error(gpuBackend.reason), { status: 503 });
  if (operation === 'evaluate' && child && childInfo.operation === 'train' && !childInfo.stopping) return requestEvaluation(body);
  if (child) throw Object.assign(new Error('A job is already running. Stop it before starting another.'), { status: 409 });
  if (operation === 'evaluate' && await profileManifest()) return requestEvaluation(body);
  if (operation === 'train' && await profileManifest()) {
    if (selectedBackend !== 'cpu') throw Error('Specialist profiles use CPU');
    if (body.intensity !== undefined) await setIntensity(body);
    return launchOperation('train', [path.join(here, 'profiles.mjs'), '--out', activeOut], { targetOut: activeOut, continuous: true, selectedBackend: 'cpu', games: null });
  }
  const seed = integer(body.seed, 1337, 'Seed', 0, 4294967295);
  const continuous = operation === 'train' && body.continuous === true;
  const games = continuous ? null : integer(body.games, 100, 'Games', operation === 'evaluate' ? 2 : 1, 100000);
  let targetOut = activeOut;
  let resumePath = null;
  if (operation === 'train') {
    const names = await checkpointNames();
    if (body.resume) {
      const name = checkedCheckpoint(body.resume);
      const saved = await readJSON(name);
      if (!saved) throw new Error('Selected resume checkpoint no longer exists');
      if (![2, 3].includes(saved.schemaVersion) || saved.trainingBackend !== (selectedBackend === 'cpu' ? 'cpu-reference' : 'native-hip')) throw new Error('Resume requires a compatible checkpoint from the selected training backend');
      resumePath = path.join(activeOut, name);
      if (names[0] !== name) targetOut = newRunDirectory('branch');
    } else if (names.length || await readJSON('telemetry.json')) targetOut = newRunDirectory('run');
  }
  const command = [path.join(here, 'cli.mjs'), operation === 'evaluate' ? 'evaluate-round' : operation, '--out', targetOut];
  if (continuous) command.push('--continuous');
  else if (operation === 'train') command.push('--games', String(games));
  if (!resumePath) command.push('--seed', String(seed));
  if (operation === 'train') {
    command.push('--backend', selectedBackend);
    if (body.intensity !== undefined || !resumePath) command.push('--intensity', String(intensityValue(body.intensity ?? 0.5)));
    if (!resumePath && selectedBackend === 'gpu') command.push('--hidden', '32', '--target', '3000');
    if (!resumePath) command.push('--players', String(integer(body.players, 2, 'Players', 2, 6)));
    command.push('--checkpoint-every', String(integer(body.checkpointEvery, 512, 'Checkpoint interval', 1, 100000)));
    command.push('--eval-games', String(integer(body.evalGames, 400, 'Evaluation games', 2, 10000)));
    command.push('--keep-checkpoints', '20');
    command.push('--evaluation-per-target', String(integer(body.perTarget, 1000, 'Completed games per target per baseline', 2, 100000)));
    command.push('--evaluation-every', String(integer(body.evaluationEvery, 10000, 'Large evaluation training interval', 1, 1000000)));
    if (resumePath) command.push('--resume', resumePath);
  } else {
    const name = checkedCheckpoint(body.checkpoint);
    if (!await readJSON(name)) throw new Error('Selected checkpoint no longer exists');
    command.push('--checkpoint', path.join(activeOut, name), '--per-target', String(integer(body.perTarget, 1000, 'Completed games per target per baseline', 2, 100000)), '--intensity', String(intensityValue(body.intensity ?? (await readJSON('control.json'))?.intensity ?? .5)));
  }
  return launchOperation(operation, command, { targetOut, continuous, selectedBackend, games });
}
function launchOperation(operation, command, { targetOut, continuous, selectedBackend, games }) {
  fs.mkdirSync(targetOut, { recursive: true });
  activeOut = targetOut;
  evaluation = null;
  childInfo = { running: true, operation, continuous, backend: selectedBackend, startedAt: new Date().toISOString(), exitCode: null, error: null, log: '' };
  stdoutBuffer = '';
  child = spawn(process.execPath, command, { cwd: here, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const currentChild = child;
  child.stdout.on('data', chunk => { appendLog(chunk); stdoutBuffer = (stdoutBuffer + String(chunk)).slice(-1000000); });
  child.stderr.on('data', appendLog);
  child.on('error', err => { childInfo.error = err.message; appendLog(`\n${err.message}\n`); });
  child.on('close', (code, signal) => {
    if (child !== currentChild) return;
    childInfo.running = false;
    childInfo.exitCode = code;
    childInfo.signal = signal;
    if (code !== 0 && !childInfo.error) childInfo.error = signal ? `Job stopped by ${signal}` : `Job exited with code ${code}`;
    if (operation === 'evaluate' && code === 0) {
      try { evaluation = JSON.parse(stdoutBuffer.trim()); }
      catch {
        const lines = stdoutBuffer.trim().split('\n').reverse();
        for (const line of lines) { try { evaluation = JSON.parse(line); break; } catch {} }
      }
    }
    child = null;
  });
  return { ok: true, operation, continuous, games, retention: 20, out: activeOut };
}
async function selectCheckpoint(body) {
  const selected = body.selected == null ? null : checkedCheckpoint(body.selected);
  if (selected && !await readProfileJSON(selected)) throw new Error('Selected checkpoint is no longer available');
  const previous = await readProfileJSON('pins.json') ?? { selected: null, checkpoints: [] };
  let checkpoints = Array.isArray(previous.checkpoints) ? previous.checkpoints.filter(name => checkpointPattern.test(name)) : [];
  if (body.keep === true && selected && !checkpoints.includes(selected)) checkpoints.push(selected);
  if (body.keep === false && selected) checkpoints = checkpoints.filter(name => name !== selected);
  if (checkpoints.length > 1000) throw new Error('At most 1000 checkpoints may be explicitly kept in one run');
  const pins = { selected, checkpoints };
  const directory = await profileDirectory();
  if (!directory) return { ok: true, selected, checkpoints: selected ? [selected] : [], readOnly: true };
  await mkdir(directory, { recursive: true });
  const temp = path.join(directory, `pins.json.tmp-${randomBytes(6).toString('hex')}`);
  await writeFile(temp, JSON.stringify(pins) + '\n', { mode: 0o600 });
  await rename(temp, path.join(directory, 'pins.json'));
  return { ok: true, ...pins };
}
async function bodyJSON(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw Object.assign(new Error('Use application/json'), { status: 415 });
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 16384) throw Object.assign(new Error('Request is too large'), { status: 413 });
  }
  try { return JSON.parse(body || '{}'); }
  catch { throw new Error('Invalid JSON request'); }
}
function reply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(data));
}
const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
const origins = new Set([...hosts].map(host => `http://${host}`));
const server = http.createServer(async (req, res) => {
  try {
    if (!hosts.has(req.headers.host)) return reply(res, 403, { error: 'This dashboard is available on localhost only' });
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard.html')) {
      const html = (await readFile(path.join(here, 'dashboard.html'), 'utf8')).replace('__CSRF_TOKEN__', csrf);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      });
      return res.end(html);
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      let telemetry = null, warning = null;
      try { telemetry = await displayedTelemetry(await readJSON('telemetry.json')); }
      catch { warning = 'Telemetry is being updated or is unreadable; the next refresh will retry.'; }
      return reply(res, 200, { telemetry, profileManifest: await profileManifest(), activeProfile, process: childInfo, evaluation: childInfo.operation === 'evaluate' ? await readJSON('evaluation-progress.json') ?? evaluation : null, out: activeOut, root: out, activeRun: activeOut === out ? '.' : path.basename(activeOut), runs: await runList(), warning, backend: cpuBackend, backends: { cpu: cpuBackend, gpu: gpuBackend } });
    }
    if (req.method === 'GET' && url.pathname === '/api/checkpoints') return reply(res, 200, { checkpoints: await checkpointList(), champion: await readProfileJSON('champion.json'), selection: await readProfileJSON('pins.json'), retention: 20 });
    if (req.method === 'GET' && url.pathname === '/api/backend') return reply(res, 200, { backend: cpuBackend, backends: { cpu: cpuBackend, gpu: gpuBackend } });
    if (req.method === 'GET' && url.pathname === '/api/network') {
      const name = checkedCheckpoint(url.searchParams.get('checkpoint'));
      const data = await readProfileJSON(name);
      if (!data) return reply(res, 404, { error: 'Checkpoint not found' });
      return reply(res, 200, { filename: name, network: data.network ?? data.model ?? null, metadata: data.metadata ?? {} });
    }
    if (req.method === 'POST' && ['/api/start', '/api/stop', '/api/pause', '/api/evaluate', '/api/run', '/api/probe', '/api/selection', '/api/intensity', '/api/profile'].includes(url.pathname)) {
      if ((req.headers.origin && !origins.has(req.headers.origin)) || req.headers['x-zilch-csrf'] !== csrf) return reply(res, 403, { error: 'Open the dashboard on localhost to use its controls' });
      const body = await bodyJSON(req);
      if (url.pathname === '/api/profile') { const manifest = await profileManifest(); if (!manifest || ![...manifest.profiles.map(p => p.id), 'allrounder'].includes(body.profile)) throw Error('Choose an existing profile'); activeProfile = body.profile; evaluation = null; return reply(res, 200, { ok: true, profile: activeProfile }); }
      if (url.pathname === '/api/intensity') return reply(res, 200, await setIntensity(body));
      if (url.pathname === '/api/selection') return reply(res, 200, await selectCheckpoint(body));
      if (url.pathname === '/api/probe') return reply(res, 200, { backend: await probeBackend(), backends: { cpu: cpuBackend, gpu: gpuBackend } });
      if (url.pathname === '/api/run') {
        if (child) throw Object.assign(new Error('Stop the current job before switching runs'), { status: 409 });
        if (body.run !== '.' && (typeof body.run !== 'string' || !runPattern.test(body.run))) throw new Error('Choose an existing run');
        if (!(await runList()).some(run => run.name === body.run)) throw new Error('Run not found');
        activeProfile = 'tiny-500';
        activeOut = body.run === '.' ? out : path.join(out, body.run);
        evaluation = null;
        return reply(res, 200, { ok: true, out: activeOut });
      }
      if (url.pathname === '/api/stop' || url.pathname === '/api/pause') {
        const reason = url.pathname === '/api/pause' ? 'pause' : 'stop';
        if (child) { child.kill('SIGTERM'); childInfo.stopping = true; childInfo.stopReason = reason; appendLog(`\n${reason === 'pause' ? 'Pause' : 'Stop'} requested; waiting for a game boundary and checkpoint.\n`); }
        return reply(res, 200, { ok: true, stopping: Boolean(child), reason });
      }
      return reply(res, 202, await startOperation(url.pathname === '/api/start' ? 'train' : 'evaluate', body));
    }
    return reply(res, 404, { error: 'Not found' });
  } catch (err) { return reply(res, err.status ?? 400, { error: err.message }); }
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Zilch training dashboard: http://127.0.0.1:${port}\nRun directory: ${out}\nCPU training is the default. Optional GPU training requires a verified HIP kernel. Continuous mode runs until Pause or Stop. Retention keeps the latest 20 checkpoints plus champion, selection and explicit pins.`);
  // CPU is selected; an optional legacy GPU probe only runs when requested.
});
server.on('error', err => { console.error(err.message); process.exitCode = 1; });
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (child) child.kill('SIGTERM');
  server.close(() => { if (!child) process.exit(0); });
  const timer = setTimeout(() => { if (child) child.kill('SIGTERM'); process.exit(0); }, 15000);
  timer.unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
