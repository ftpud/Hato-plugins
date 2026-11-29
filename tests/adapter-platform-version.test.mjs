import { fileURLToPath } from "node:url";
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {build} from 'esbuild';
const code=(await build({entryPoints:[fileURLToPath(new URL('../../sdk/platform.ts',import.meta.url))],bundle:true,format:'esm',write:false})).outputFiles[0].text;
const platform=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));

test('a Windows result recorded for one adapter version reads as untested for another (re-run the smoke test)',()=>{
 const parsed=platform.parsePlatforms({windows:{status:'supported',testedVersion:'0.9.1',note:'Smoke-tested on Windows 11'}});
 assert.equal(parsed.windows.testedVersion,'0.9.1');
 const support=platform.supportOn(parsed,'windows');
 assert.equal(platform.supportForVersion(support,'0.9.1').status,'supported');
 assert.equal(platform.supportForVersion(support,null).status,'supported','unknown installed version keeps the record');
 const stale=platform.supportForVersion(support,'0.10.0');
 assert.equal(stale.status,'untested');assert.match(stale.note,/tested with 0\.9\.1; 0\.10\.0 is installed/);
 const unsupported=platform.supportForVersion({status:'unsupported',testedVersion:'1.0.0'},'1.1.0');
 assert.equal(unsupported.status,'untested');assert.match(unsupported.note,/^Unsupported as tested with 1\.0\.0/);
 assert.equal(platform.parsePlatforms({windows:{status:'supported',testedVersion:'1.0.0; rm -rf /'}}).windows.testedVersion,undefined,'malformed versions are dropped');
});

test('every provider that records a Windows result names the adapter version it was tested with',()=>{
 for(const id of ['claude','codex','copilot','opencode']){
  const m=JSON.parse(fs.readFileSync(new URL(`../modules/services/${id}-provider/manifest.json`,import.meta.url),'utf8'));
  for(const p of m.contributes.agentProviders||[]){
   const w=p.platforms?.windows;
   if(w&&w.status!=='untested')assert.ok(w.testedVersion,`${id}: platforms.windows.status "${w.status}" needs testedVersion (the adapter version smoke-tested)`);
  }
 }
});
