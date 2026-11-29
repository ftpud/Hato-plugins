import { fileURLToPath } from "node:url";
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {build} from 'esbuild';
async function load(name){
 const code=(await build({entryPoints:[fileURLToPath(new URL('../modules/services/language-service/src/'+name,import.meta.url))],bundle:true,format:'esm',platform:'node',write:false})).outputFiles[0].text;
 return import('data:text/javascript;base64,'+Buffer.from(code).toString('base64')+'#'+Math.random());
}
const setup={kind:'jdtls',javaMajor:21,version:'test',url:'https://fixture.invalid/jdtls.tar.gz',sha256:'a'.repeat(64)};
const installer=await load('dependency-installer.ts');
const T='\t',M='__HATO_PROBE__';
const probeOut=(root,found=[],uname='Linux x86_64')=>[M+T+'root'+T+root,M+T+'uname'+T+uname,M+T+'libc'+T+'glibc',...found.map(f=>[M,'found',...f].join(T))].join('\n')+'\n';
const hasSh=spawnSync('sh',['-c','true']).status===0;

test('POSIX probe reports the tools root, platform and existing programs with versions, and creates the root only on request',{skip:!hasSh},()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hato-probe-'));
 try{
  // `root` as the shell names it (Git Bash on Windows: /tmp/…), `local` as Node does.
  const posix=process.platform==='win32'?spawnSync('cygpath',['-u',tmp],{encoding:'utf8'}).stdout.trim():tmp;
  const root=posix+'/tools root',local=path.join(tmp,'tools root');
  const java=path.join(local,'java-21','bin','java');
  const env=extra=>({...process.env,HATO_LANGUAGE_TOOLS_HOME:root,JAVA_HOME:'',...extra});
  const probe=extra=>spawnSync('sh',['-c',installer.POSIX_PROBE],{encoding:'utf8',env:env(extra)});
  let r=probe({HATO_PROBE:'java'+T+'@/java-21/bin/java'});
  let p=installer.parseProbe(r.stdout);
  assert.equal(p.root,root);assert.ok(p.arch,r.stdout);if(process.platform!=='win32')assert.ok(p.os,r.stdout);assert.equal(p.found.size,0);
  assert.equal(fs.existsSync(local),false,'a check never creates the tools directory');
  r=probe({HATO_MKDIR:'1',HATO_PROBE:''});
  assert.equal(r.status,0,r.stderr);assert.ok(fs.statSync(local).isDirectory());
  fs.mkdirSync(path.dirname(java),{recursive:true});
  fs.writeFileSync(java,'#!/bin/sh\necho \'openjdk version "21.0.4" 2024-07-16\' >&2\n',{mode:0o755});
  const marker=path.join(tmp,'server-ran');const server=root+"/server with 'quotes'";
  fs.writeFileSync(path.join(local,"server with 'quotes'"),'#!/bin/sh\ntouch '+JSON.stringify(marker)+'\n',{mode:0o755});
  const javas=['java'+T+'@/java-21/bin/java','java'+T+'$JAVA_HOME/bin/java','java'+T+root+'/java-*/bin/java'];
  r=probe({JAVA_HOME:root+'/java-21',HATO_PROBE:[...javas,'file'+T+server,'file'+T+'definitely-not-a-program-xyz'].join('\n')});
  p=installer.parseProbe(r.stdout);
  for(const key of javas){
   const [f]=p.found.get(key)||[];assert.ok(f,key+'\n'+r.stdout+r.stderr);assert.equal(installer.majorVersion(f.version),21);
  }
  assert.ok(p.found.get('file'+T+server));assert.equal(p.found.has('file'+T+'definitely-not-a-program-xyz'),false);
  assert.equal(fs.existsSync(marker),false,'probing never runs a configured language server');
 }finally{fs.rmSync(tmp,{recursive:true,force:true});}
});

test('Windows PowerShell probe follows the same contract',{skip:process.platform!=='win32'},()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hato-probe-'));
 try{
  const root=path.join(tmp,'tools root');
  const node=path.join(root,'node','node.exe');
  fs.mkdirSync(path.dirname(node),{recursive:true});fs.copyFileSync(process.execPath,node);
  const r=spawnSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',installer.WINDOWS_PROBE],
   {encoding:'utf8',env:{...process.env,HATO_LANGUAGE_TOOLS_HOME:root,HATO_PROBE:['node'+T+'@/node/node.exe','file'+T+'@/missing.cmd','file'+T+'cmd'].join('\n')}});
  const p=installer.parseProbe(r.stdout);
  assert.equal(p.root,root);assert.equal(p.os,'windows');
  const [f]=p.found.get('node'+T+'@/node/node.exe')||[];
  assert.ok(f,r.stdout+r.stderr);assert.equal(f.path,node);assert.equal(installer.majorVersion(f.version),Number(process.versions.node.split('.')[0]));
  assert.equal(p.found.has('file'+T+'@/missing.cmd'),false);assert.ok(p.found.get('file'+T+'cmd'));
 }finally{fs.rmSync(tmp,{recursive:true,force:true});}
});

/** An InstallerIo over a fake machine; `state` decides what the probe finds and what each step does. */
function fakeIo({os:machine='linux',uname='Linux x86_64',root='/home/me/.local/share/hato/language-tools',state}){
 const calls={installs:[],writes:{},fetches:[],runs:[],probes:[],released:0};
 const io={os:machine,
  probe:async env=>{
   calls.probes.push(env);
   const found=[];
   for(const line of (env.HATO_PROBE||'').split('\n')){const [kind,value]=line.split(T);const hit=state.find(kind,value);if(hit)found.push([kind,value,hit.path,hit.version||'']);}
   return {code:0,stdout:'banner\n'+probeOut(root,found,uname),stderr:''};
  },
  run:async(executable,args,opts)=>{calls.runs.push({executable,args,opts});return state.run?state.run(executable,args):{code:0,stdout:'',stderr:''};},
  fetchText:async url=>{calls.fetches.push(url);return state.fetch(url);},
  tools:async r=>{assert.equal(r,root);return {
   install:async(p,a)=>{calls.installs.push({path:p,...a});state.installed(p);},
   list:async p=>state.list(p),
   mkdir:async()=>{},
   write:async(p,text,mode)=>{calls.writes[p]={text,mode};state.wrote?.(p);},
   release:async()=>{calls.released++;},
  };}};
 return {io,calls};
}

test('JDTLS install downloads the server and a JDK, then launches java -jar with the platform configuration (no Python)',async()=>{
 const have=new Set();
 const state={
  find:(kind,value)=>kind==='java'&&value==='@/java-25/bin/java'&&have.has('java-25')?{path:'/t/java-25/bin/java',version:'openjdk version "25.0.1"'}
   :kind==='java'&&value==='java'?{path:'/usr/bin/java',version:'openjdk version "17.0.2"'}
   :kind==='file'&&value==='/t/bin/jdtls'&&have.has('wrapper')?{path:'/t/bin/jdtls'}:null,
  list:p=>p==='jdtls-1.63.0/plugins'&&have.has('jdtls-1.63.0')?['org.eclipse.equinox.launcher.gtk.linux.x86_64_1.0.jar','org.eclipse.equinox.launcher_1.7.0.v2024.jar']
   :p==='jdtls-1.63.0/config_linux_arm'&&have.has('jdtls-1.63.0')?['config.ini']:null,
  installed:p=>have.add(p),
  wrote:p=>{if(p==='bin/jdtls')have.add('wrapper');},
  fetch:()=>JSON.stringify([{binary:{package:{link:'https://github.com/adoptium/jdk.tar.gz',checksum:'f'.repeat(64)}}}]),
 };
 const {io,calls}=fakeIo({uname:'Linux aarch64',root:'/t',state});
 const req={action:'install',server:'jdtls',executable:'jdtls',setup:{kind:'jdtls',version:'1.63.0',url:'https://download.eclipse.org/jdtls.tar.gz',sha256:'b'.repeat(64),javaMajor:25}};
 const result=await installer.installDependencies(io,req,'ssh:box');
 assert.equal(result.ready,true,JSON.stringify(result));assert.equal(result.executable,'/t/bin/jdtls');
 assert.equal(calls.probes[0].HATO_MKDIR,'1');
 assert.deepEqual(calls.installs.map(i=>[i.path,i.flatten]),[['jdtls-1.63.0',false],['java-25',true]]);
 assert.ok(calls.fetches[0].includes('/latest/25/')&&calls.fetches[0].includes('architecture=aarch64')&&calls.fetches[0].includes('os=linux'),calls.fetches[0]);
 const wrapper=calls.writes['bin/jdtls'];
 assert.equal(wrapper.mode,0o755);
 assert.ok(wrapper.text.startsWith("#!/bin/sh\nexport JAVA_HOME='/t/java-25'\nexec '/t/java-25/bin/java' "),wrapper.text);
 assert.ok(wrapper.text.includes("'-jar' '/t/jdtls-1.63.0/plugins/org.eclipse.equinox.launcher_1.7.0.v2024.jar' '-configuration' '/t/jdtls-1.63.0/config_linux_arm' \"$@\""),wrapper.text);
 assert.ok(!/python/i.test(wrapper.text));
 assert.equal(JSON.parse(calls.writes['jdtls.json'].text).runtime,'/t/java-25/bin/java');
 assert.equal(calls.released,1);
});

test('Windows wrappers are batch files that start java.exe and node.exe directly',()=>{
 const argv=installer.jdtlsArgv('C:\\T\\java-25\\bin\\java.exe','C:\\T\\jdtls\\plugins\\org.eclipse.equinox.launcher_1.jar','C:\\T\\jdtls\\config_win');
 const body=installer.cmdWrapper({JAVA_HOME:'C:\\T\\java-25'},argv);
 assert.ok(body.startsWith('@echo off\r\nsetlocal\r\nset "JAVA_HOME=C:\\T\\java-25"\r\n"C:\\T\\java-25\\bin\\java.exe" -Declipse.application='),body);
 assert.ok(body.trimEnd().endsWith('-jar "C:\\T\\jdtls\\plugins\\org.eclipse.equinox.launcher_1.jar" -configuration "C:\\T\\jdtls\\config_win" %*'),body);
 assert.throws(()=>installer.cmdWrapper({},['C:\\100%\\java.exe']),/Unsupported character/);
 assert.equal(installer.jdtlsConfig('windows','x64'),'config_win');
 assert.equal(installer.jdtlsConfig('macos','aarch64'),'config_mac_arm');
 assert.equal(installer.jdtlsConfig('linux','x64'),'config_linux');
 assert.equal(installer.toolPath('windows','C:\\Users\\me\\AppData\\Local\\Hato\\language-tools','bin/jdtls.cmd'),'C:\\Users\\me\\AppData\\Local\\Hato\\language-tools\\bin\\jdtls.cmd');
 assert.equal(installer.launcherJar(['org.eclipse.equinox.launcher.win32.win32.x86_64_1.2.jar','org.eclipse.equinox.launcher_1.7.jar']),'org.eclipse.equinox.launcher_1.7.jar');
 assert.equal(installer.majorVersion('java version "1.8.0_402"'),8);
 assert.equal(installer.majorVersion('v22.11.0'),22);
});

test('npm servers download the official checksummed Node.js archive for the machine when PATH has none recent enough',async()=>{
 assert.equal(installer.nodeArchiveSuffix({os:'windows',arch:'x64'}),'win-x64.zip');
 assert.equal(installer.nodeArchiveSuffix({os:'mac',arch:'aarch64'}),'darwin-arm64.tar.gz');
 assert.equal(installer.nodeArchiveSuffix({os:'linux',arch:'x64'}),'linux-x64.tar.gz');
 assert.deepEqual(installer.pickNodeArchive('e'.repeat(64)+'  node-v24.1.0-win-x64.zip\n'+'d'.repeat(64)+'  node-v24.1.0-win-x64.7z\n','win-x64.zip'),{file:'node-v24.1.0-win-x64.zip',sha256:'e'.repeat(64)});
 assert.throws(()=>installer.pickNodeArchive('','linux-x64.tar.gz'),/No matching/);
 const have=new Set();
 const wrapperPath='C:\\T\\bin\\typescript-language-server.cmd';
 const state={
  find:(kind,value)=>kind==='node'&&value==='node'?{path:'C:\\old\\node.exe',version:'v18.0.0'}
   :kind==='node'&&value==='@/node/node.exe'&&have.has('node')?{path:'C:\\T\\node\\node.exe',version:'v24.1.0'}
   :kind==='file'&&value==='@/node/node_modules/npm/bin/npm-cli.js'&&have.has('node')?{path:'C:\\T\\node\\node_modules\\npm\\bin\\npm-cli.js'}
   :kind==='file'&&value==='npm'?{path:'C:\\old\\npm.cmd'}
   :kind==='file'&&value===wrapperPath&&have.has('wrapper')?{path:value}:null,
  list:p=>p==='typescript/node_modules/typescript-language-server/lib'&&have.has('npm')?['cli.mjs']:null,
  installed:p=>have.add(p),
  wrote:p=>{if(p.startsWith('bin/'))have.add('wrapper');},
  run:()=>{have.add('npm');return {code:0,stdout:'added 3 packages',stderr:''};},
  fetch:()=>'e'.repeat(64)+'  node-v24.1.0-win-x64.zip\n',
 };
 const {io,calls}=fakeIo({os:'windows',uname:'Windows AMD64',root:'C:\\T',state});
 const req={action:'install',server:'typescript-language-server',executable:'typescript-language-server',setup:{kind:'npm',packages:['typescript-language-server@4','typescript@5'],nodeMajor:24}};
 const result=await installer.installDependencies(io,req,'local');
 assert.equal(result.ready,true,JSON.stringify(result));
 assert.equal(result.executable,wrapperPath);
 assert.deepEqual(calls.installs,[{path:'node',url:'https://nodejs.org/download/release/latest-v24.x/node-v24.1.0-win-x64.zip',sha256:'e'.repeat(64),flatten:true}]);
 assert.equal(calls.runs[0].executable,'C:\\T\\node\\node.exe');
 assert.deepEqual(calls.runs[0].args.slice(0,4),['C:\\T\\node\\node_modules\\npm\\bin\\npm-cli.js','install','--prefix','C:\\T\\typescript']);
 const body=calls.writes['bin/typescript-language-server.cmd'].text;
 assert.ok(body.includes('set "PATH=C:\\T\\node;%PATH%"')&&body.includes('"C:\\T\\node\\node.exe" "C:\\T\\typescript\\node_modules\\typescript-language-server\\lib\\cli.mjs" %*'),body);
});

test('checks are read-only, and unsupported machines are refused before anything is downloaded',async()=>{
 const state={find:()=>null,list:()=>null,installed:()=>assert.fail('nothing may be installed'),fetch:()=>assert.fail('nothing may be fetched')};
 let {io,calls}=fakeIo({state});
 const check=await installer.checkDependencies(io,{action:'check',server:'jdtls',executable:'jdtls',setup});
 assert.equal(check.ready,false);assert.equal(check.supported,true);assert.equal(calls.probes[0].HATO_MKDIR,undefined);
 assert.deepEqual(check.components.map(c=>c.label),['JDK 21+ (language server)','jdtls']);
 ({io}=fakeIo({uname:'Windows ARM64',os:'windows',state}));
 await assert.rejects(installer.installDependencies(io,{action:'install',server:'jdtls',executable:'jdtls',setup},'local'),/x64 only/);
 ({io}=fakeIo({uname:'Linux x86_64',state}));
 const musl=io.probe;io.probe=async env=>{const r=await musl(env);return {...r,stdout:r.stdout.replace('libc'+T+'glibc','libc'+T+'musl')};};
 await assert.rejects(installer.installDependencies(io,{action:'install',server:'jdtls',executable:'jdtls',setup},'local'),/glibc/);
});

for(const location of ['local','ssh'])test(`dependency actions run on the ${location} workspace, report progress, and configure the verified executable`,async()=>{
 const {LanguageDependencies}=await load('dependencies.ts');
 const workspace={id:'dependencies-'+location,name:'Example',location,machineId:location==='ssh'?'ssh:fixture':'local',rootAbsolutePath:'/project with spaces',os:'linux',...(location==='ssh'?{ssh:{profileId:'fixture',host:'host',user:'dev',port:22}}:{})};
 let selected=workspace;
 const runs=[],writes=[],configured=[],published=[],grants=[];
 let finish,installed=false;
 const ctx={modules:{call:async(id,method,a)=>{
  if(id==='workspace')return workspace;
  if(method==='scoped.resolve')return null;
  if(method==='scoped.set'){writes.push(a);return {rev:1,applied:true};}
  throw Error(method);
 }},host:{
  env:{info:()=>({platform:'linux'})},
  ssh:{connect:async()=>({connection:'ssh-connection',machineId:'ssh:fixture'})},
  capabilities:{request:async spec=>{assert.equal(spec.target.kind,location);grants.push(spec);return {grant:'g-'+spec.kind};},release:async()=>{}},
  process:{run:async(grant,request)=>{
   const install=request.env?.HATO_MKDIR==='1';runs.push({grant,request,install});
   if(install)await new Promise(resolve=>{finish=resolve;});
   const probes=(request.env?.HATO_PROBE||'').split('\n').map(l=>l.split(T));
   const found=probes.filter(([k,v])=>(k==='java'&&v==='java')||(installed&&k==='file'&&v==='/managed/bin/jdtls'))
    .map(([k,v])=>[k,v,v==='java'?'/usr/bin/java':v,v==='java'?'openjdk version "21.0.1"':'']);
   return {code:0,stdout:'login shell banner\n'+probeOut('/managed',found),stderr:''};
  }},
  net:{fetch:async()=>assert.fail('java is already installed')},
  fs:{list:async(g,p)=>({entries:(p.endsWith('/plugins')?['org.eclipse.equinox.launcher_1.jar']:['config.ini']).map(name=>({name}))}),
   installArchive:async()=>{},mkdir:async()=>{},writeAtomic:async(g,p)=>{if(p==='bin/jdtls')installed=true;}},
 }};
 const server={id:'jdtls',executable:'jdtls',dependencySetup:setup};
 const manager=new LanguageDependencies(ctx,()=>[server],()=>selected,()=>published.push(manager.fields(server)),async(...args)=>configured.push(args));
 assert.equal(manager.fields(server)[1].disabled,false);
 assert.ok(!/Python/.test(manager.fields(server)[1].description));
 assert.equal((await manager.action('jdtls','checkDependencies')).ready,false);
 assert.equal(runs[0].request.executable,'/bin/sh');
 assert.equal(writes.length,0,'check must not mutate the executable preference');
 assert.ok(!grants.some(g=>g.kind==='fs'),'check needs no file grant');
 const install=manager.action('jdtls','installDependencies');
 await new Promise(r=>setImmediate(r));
 assert.equal(manager.busy,true);assert.ok(manager.fields(server).every(f=>f.disabled));
 await assert.rejects(manager.action('jdtls','installDependencies'),/already running/);
 // Installation stays bound to the captured workspace when the user changes selection.
 selected={...workspace,id:'other',name:'Other'};
 assert.ok(manager.fields(server)[0].description.includes('Other'));
 finish();await install;
 assert.deepEqual(grants.filter(g=>g.kind==='fs').map(g=>[g.root,g.write]),[['/managed',true]]);
 assert.equal(writes[0].scope,'workspace:'+workspace.id);assert.equal(writes[0].value,'/managed/bin/jdtls');
 assert.equal(configured[0][0].id,workspace.id);assert.equal(manager.busy,false);
 for(const run of runs){assert.equal(run.request.target.kind,location);assert.equal(run.request.loginShell,location==='ssh');assert.equal(run.request.cwd,workspace.rootAbsolutePath);}
 selected=workspace;
 assert.ok(manager.fields(server)[0].description.startsWith('Ready'));
 assert.equal(manager.fields(server)[1].disabled,true);
 manager.invalidate('jdtls',workspace.id);
 assert.equal(manager.fields(server)[1].disabled,false,'editing an executable clears the old Ready state');
});

test('dependency installer errors clear busy state and never persist a failing executable',async()=>{
 const {LanguageDependencies}=await load('dependencies.ts');
 const ws={id:'failed-install',name:'Failed',location:'local',machineId:'local',rootAbsolutePath:'/fixture',os:'linux'};
 const server={id:'jdtls',executable:'jdtls',dependencySetup:setup};
 let writes=0;
 const ctx={modules:{call:async(id,method)=>{if(id==='workspace')return ws;if(method==='scoped.set')writes++;return null;}},host:{
  env:{info:()=>({platform:'linux'})},
  capabilities:{request:async()=>({grant:'g'}),release:async()=>{}},
  process:{run:async()=>({code:0,stdout:probeOut('/managed'),stderr:''})},
  fs:{list:async()=>{throw Object.assign(new Error('no such file'),{code:'ENOENT'});},
   installArchive:async()=>{throw Object.assign(new Error('checksum mismatch for download.eclipse.org/x'),{code:'EINSTALL'});}}}};
 const manager=new LanguageDependencies(ctx,()=>[server],()=>ws,()=>{},async()=>assert.fail('must not configure failed installs'));
 await assert.rejects(manager.action('jdtls','installDependencies'),/checksum/);
 assert.equal(writes,0);assert.equal(manager.busy,false);assert.equal(manager.fields(server)[1].disabled,false);
 assert.ok(manager.fields(server)[0].description.includes('checksum'));
});
