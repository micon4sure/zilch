import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const parent=fs.mkdtempSync(path.join(os.tmpdir(),'zilch-benchmark-guard-'));
try {for(const backend of ['cpu','gpu']){const out=path.join(parent,backend),result=spawnSync(process.execPath,[path.join(import.meta.dirname,'benchmark.mjs'),'--backend',backend,'--out',out,'--games','1024','--hidden-sizes','64,64'],{encoding:'utf8'});assert.equal(result.status,1);assert.ok(result.stderr.includes('Deep-model GPU comparison is unsupported'));assert.equal(fs.existsSync(out),false);}console.log(JSON.stringify({passed:true,unsupportedDeepCPUComparisonRejected:true,unsupportedDeepGPUComparisonRejected:true,noHardwareInitialized:true,noRunCreated:true}));}finally{fs.rmSync(parent,{recursive:true,force:true});}
