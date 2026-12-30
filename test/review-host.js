'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { repository, script, until, extension } = require('./helpers');

const PROJECT = 'fs/lustre-release';

// The whole extension with stand-ins for lreview, gerrit and an agent. What the
// stand-in for `lreview post` is asked to send is written down, never sent.
async function setup(t) {
  const repo = await repository(t), root = repo.git('rev-parse', '--show-toplevel');
  repo.git('remote', 'add', 'origin', `https://review.whamcloud.com/${PROJECT}`);
  const head = await repo.commit('start\n', 'LU-1 local work');
  const file = name => path.join(repo.directory, name);
  const world = async state => fs.writeFile(file('world.json'), JSON.stringify({ gerrit: 'connected', results: {}, refused: [], ...state }));
  await world({});
  const read = `const fs=require('fs'),path=require('path'),args=process.argv.slice(2),world=JSON.parse(fs.readFileSync(${JSON.stringify(file('world.json'))},'utf8'));`;
  const gerritPath = await script(repo.directory, 'gerrit', `${read}
    if(args[0]==='--version'){console.log('gerrit 0.2.45');process.exit(0);}
    if(args[0]==='check'){console.log(JSON.stringify({status:world.gerrit,message:'made up',authenticated:world.gerrit==='connected'}));process.exit(world.gerrit==='connected'?0:1);}
    const number=args[0]==='info'&&Number(/(\\d+)$/.exec(args[1])[1]);
    if(!number)process.exit(4);
    if(world.infoDelay)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,world.infoDelay);
    if(world.unknown===number)process.exit(3);
    const ps=world.ps?.[number]||1;
    console.log(JSON.stringify({change_number:number,project:${JSON.stringify(PROJECT)},branch:'master',status:'NEW',subject:'LU-'+number+' change',owner:'Someone',current_patchset:ps,patchsets:[{number:1},{number:ps}],current_revision:${JSON.stringify(head)}}));
  `);
  const auggiePath = await script(repo.directory, 'auggie', `
    if(process.argv[2]==='--version')console.log('1.2.2');
    else if(process.argv.slice(2).join(' ')==='auth status')console.log('Logged in.');
    else if(process.argv.slice(2).join(' ')==='model list --json')console.log(JSON.stringify({defaultModelId:'test',models:[{id:'test',selectableEffortLevels:[]}]}));
    else process.exit(2);
  `);
  const lreviewPath = await script(repo.directory, 'lreview', `${read}
    if(args.includes('--version')){console.log('lreview 0.7.1');process.exit(0);}
    if(args.join(' ')==='run --help'){console.log('--lenses [--lens-plan {auto,one,all}]');process.exit(0);}
    const dest=args[args.indexOf('--results-dir')+1],summaryFile=path.join(dest,'summary.json');
    if(args[0]==='post'){
      const summary=JSON.parse(fs.readFileSync(summaryFile,'utf8'));
      fs.appendFileSync(${JSON.stringify(file('posted.jsonl'))},JSON.stringify(args.filter(arg=>arg!==dest))+'\\n');
      if(world.slow)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,world.slow);
      if(world.refused.includes(Number(args[1]))){console.error('GERRIT_PASS=made-up');process.exit(1);}
      summary[args[1]].posted=true;fs.writeFileSync(summaryFile,JSON.stringify(summary));process.exit(0);
    }
    if(args.includes('--post'))process.exit(4);
    fs.mkdirSync(path.join(dest,'markdown'),{recursive:true});
    // The local commits and the patches of one batch come one after the other.
    const summary=fs.existsSync(summaryFile)?JSON.parse(fs.readFileSync(summaryFile,'utf8')):{},entry=(key,name,value)=>{
      if(['clean','findings'].includes(value.status)){value.markdown='markdown/'+name+'.md';fs.writeFileSync(path.join(dest,value.markdown),'# Review');}
      if(value.status==='findings'){value.json=name+'.json';fs.writeFileSync(path.join(dest,value.json),JSON.stringify({message:'Assessment',comments:{'file.c':[{line:1,message:'(defect) Check this'}]}}));}
      summary[key]=value;if(value.status==='failed')process.exitCode=1;
    };
    for(const arg of args){
      const patch=/\\/\\+\\/(\\d+)\\/(\\d+)$/.exec(arg);
      if(patch)entry(patch[1],patch[1]+'_ps'+patch[2],{sha:${JSON.stringify(head)},local:false,number:Number(patch[1]),patchset:Number(patch[2]),repository:${JSON.stringify(PROJECT)},base_url:'https://review.whamcloud.com',mode:'full',status:world.results[patch[1]]||'clean',...world.entry?.[patch[1]]});
      else if(/^[a-f0-9]{40}$/.test(arg))entry(arg,arg,{sha:arg,local:true,status:'clean'});
    }
    const end=()=>{fs.writeFileSync(summaryFile,JSON.stringify(summary));process.exit();};
    console.log('run started');
    if(world.wait)process.on('SIGINT',()=>{process.exitCode=130;end();}),setInterval(()=>{},1000);else setTimeout(end,world.delay||0);
  `);
  const posted = async () => (await fs.readFile(file('posted.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(JSON.parse);
  const saved = new Map([['agent', 'auggie'], ['model:auggie', { id: 'test', name: 'Test', efforts: [] }], ['autoOpenReports', false]]);
  const activate = async (storage, answer, settings) => {
    const host = await extension(t, { directory: repo.directory, root, head, saved, storage, answer, settings: { gerritPath, auggiePath, lreviewPath, ...settings } });
    await until(() => host.last().connections?.find(entry => entry.agent === 'auggie')?.status === 'connected' && host.last().gerrit?.status === 'connected');
    // Reviews the patches, and the local commit too when asked, to the end of the batch.
    const review = async (numbers, { local = false, during = async () => {} } = {}) => {
      const { api, errors, receive, last } = host;
      await receive({ type: 'selection', repository: last().repositoryId, sha: head, checked: local });
      for (const number of numbers) await receive({ type: 'addGerritPatch', url: `https://review.whamcloud.com/${number}/1` });
      const before = last().statsRun?.id;
      await receive({ type: 'run' });
      const { id } = last().statsRun;
      assert.notEqual(id, before, errors.join('\n'));
      await during(id);
      await until(() => ['completed', 'failed', 'cancelled'].includes(api.getReview(id).status));
      return id;
    };
    return { ...host, review };
  };
  return { PROJECT, repo, head, world, posted, saved, activate, file, registry: async () => JSON.parse(await fs.readFile(path.join(repo.directory, 'global', 'publications.json'), 'utf8')).publications };
}

module.exports = { setup };
