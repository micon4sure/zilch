import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// The CPU runs game rules and inference. This worker owns every training kernel.
export class GPUBridge {
  constructor() {
    this.nextId = 1; this.pending = new Map(); this.stderr = ''; this.buffer = '';
    this.child = spawn('python3', [fileURLToPath(new URL('./gpu-worker.py', import.meta.url))],
      { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    this.child.stderr.on('data', b => { this.stderr = (this.stderr + b).slice(-16000); });
    this.child.stdout.on('data', b => {
      this.buffer += b;
      let newline;
      while ((newline = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, newline); this.buffer = this.buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let reply;
        try { reply = JSON.parse(line); } catch { this.fail(Error('GPU worker returned invalid JSON: ' + line.slice(0, 200))); continue; }
        const request = this.pending.get(reply.id);
        if (request) {
          this.pending.delete(reply.id);
          if (reply.error) request.reject(Error(reply.error)); else request.resolve(reply);
        }
      }
    });
    this.child.on('error', e => this.fail(e));
    this.child.on('exit', (code, signal) => this.fail(Error('GPU worker exited (' + (signal ?? code) + '): ' + this.stderr)));
  }
  fail(error) { this.error = error; for (const p of this.pending.values()) p.reject(error); this.pending.clear(); }
  request(value) {
    if (this.error) return Promise.reject(this.error);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ id, ...value }) + '\n');
    });
  }
  async initialize(network, optimizer) { return this.request({ op: 'init', network, optimizer }); }
  async train(records, learningRate, entropy, debug = false) { return this.request({ op: 'train', records, learningRate, entropy, debug }); }
  async close() {
    if (!this.error) { try { await this.request({ op: 'close' }); } catch {} }
    this.child.stdin.end();
  }
}
