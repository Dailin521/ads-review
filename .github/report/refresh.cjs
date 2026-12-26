'use strict';
const fs=require('node:fs'),crypto=require('node:crypto'),z=require('node:zlib'),vm=require('node:vm');
const {prepare}=require('./model.cjs');
const {fetchReport}=require('./meta.cjs');
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
const unpack=s=>JSON.parse(z.gunzipSync(Buffer.from(s,'base64')).toString('utf8'));
const safeJSON=o=>JSON.stringify(o).replaceAll('<','\\u003c');
function ensure(ok){if(!ok)throw Error('invalid input')}
function openPage(page,key,shellHash){
  const payload=page.match(/const payload='([A-Za-z0-9+/=]+)'/)?.[1];
  ensure(payload);
  const shell=page.replace(payload,'CIPHERTEXT');
  ensure(hash(shell)===shellHash);
  const box=Buffer.from(payload,'base64'),d=crypto.createDecipheriv('aes-256-gcm',key,box.subarray(0,12));
  d.setAuthTag(box.subarray(-16));
  const html=z.gunzipSync(Buffer.concat([d.update(box.subarray(12,-16)),d.final()])).toString('utf8');
  const readRow=prefix=>JSON.parse(html.split('\n').find(s=>s.startsWith(prefix)).split('}=').slice(1).join('}=').slice(0,-1));
  return {html,shell,report:readRow('const {ads,daily,'),pictures:readRow('const {covers,reuse}')};
}
function seal(html,shell,key){
  const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',key,iv);
  const payload=Buffer.concat([iv,c.update(z.gzipSync(html,{level:9})),c.final(),c.getAuthTag()]).toString('base64');
  return shell.replace('CIPHERTEXT',payload);
}
function render(layout,report,pictures){
  const {end}=report.period;
  const html=layout.replace('@@MONTH@@',end.slice(0,7).replace('-',' / '))
    .replace('@@THROUGH@@','统计至 '+end+(report.period.partial?'（当日未完结）':'（完整日）'))
    .replace('/* REPORT */',()=>safeJSON(report))
    .replace('/* COVERS */',()=>safeJSON(pictures));
  ensure(!/@@MONTH@@|@@THROUGH@@|\/\* (REPORT|COVERS) \*\/|<video|<iframe|https?:|file:|\.mp4|\.csv/.test(html));
  ensure(html.includes('统计至 '+end)&&html.includes('data:image/webp;base64,'));
  // Parse the client code without running it in a process with credentials.
  new vm.Script(html.split('<script>')[1].split('</script>')[0]);
  return html;
}
const sum=(rows,k)=>rows.reduce((a,b)=>a+(b[k]??0),0);
let stage='read the protected settings';
async function main(){
  const mode=process.env.MODE||'verify';
  ensure(['verify','check','publish','refresh-now','ensure'].includes(mode));
  const cfg=unpack(process.env.REPORT_SETTINGS),layout=unpack(process.env.REPORT_LAYOUT);
  const key=Buffer.from(process.env.REPORT_KEY,'base64url');
  ensure(key.length===32&&cfg.baseline.ads.length>0);
  stage='authenticate the existing encrypted page and its covers';
  const current=fs.readFileSync('index.html','utf8'),prev=openPage(current,key,cfg.shellHash);
  const old=prev.report,pictures=prev.pictures;
  ensure(old.daily.length&&old.ads.length>=cfg.baseline.ads.length);
  for(const ad of old.ads.slice(0,cfg.baseline.ads.length)){
    ensure(pictures.covers[pictures.reuse[ad.name]||ad.name]?.startsWith('data:image/webp;base64,'));
  }
  const through=old.period?.end||old.daily.map(r=>r.date).sort().at(-1);
  // A completed day supersedes a partial snapshot of that same day, never vice versa.
  const partial=mode==='check'||mode==='refresh-now';
  const end=new Date(Date.now()+9*3600000-(partial?0:86400000)).toISOString().slice(0,10);
  if(mode==='ensure'&&old.period?.start===cfg.start&&
      (through>end||(through===end&&old.period.partial===false))){
    // A prior job may have committed successfully but failed before Pages caught up.
    fs.writeFileSync('candidate.html',current,{flag:'wx'});
    console.log('Daily coverage verified. Reusing encrypted page without a Meta request.');
    return;
  }
  let report;
  if(mode==='verify'){
    // Exercise the new layout and the full authenticated round trip, without any publication.
    report={...old,assetImp:old.assetImp||sum(old.daily,'imp'),period:{start:cfg.start,end:through,partial:false}};
  }else{
    stage='read Meta Ads Insights';
    const token=process.env.META_ADS_TOKEN?.trim();
    if(!token){console.error('::error::Missing META_ADS_TOKEN. The existing page has not changed.');process.exitCode=1;return}
    ensure(end>=cfg.start);
    let raw;
    try{
      raw=await fetchReport({token,accountId:cfg.accountId,start:cfg.start,end,version:cfg.version,baseline:cfg.baseline,appId:cfg.appId,inspectGrant:mode==='check'});
    }catch(err){
      if(err.diagnostic)console.error('::error::Meta read check: '+err.diagnostic);
      if(err.message==='Meta authentication failed')console.error('::error::Check the Meta token and its expiry.');
      if(err.message==='Meta rejected a read request')console.error('::error::Check ads_read, asset assignment and supported Insights fields.');
      throw err;
    }
    stage='validate reporting scope, dates and metrics';
    const period={start:cfg.start,end,partial};
    stage='validate mapping and aggregated totals';
    report=prepare(raw,cfg.baseline,cfg.series,key,period);
    for(const item of cfg.baseline.reviewed||[]){
      ensure(report.ads.some(a=>a.name===item.alias&&a.country===item.country&&!a.unverified));
      ensure(/^data:image\/webp;base64,[a-zA-Z0-9+/=]+$/.test(item.cover));
      pictures.covers[item.alias]=item.cover;
      report.clips[item.alias].seconds=44;
    }
    stage='reconcile daily and video totals';
    const {daily,video,channels,formats}=report;
    ensure(daily.length&&sum(daily,'imp')>0&&sum(daily,'inst')>0&&sum(daily,'clicks')>0);
    ensure(sum(video,'imp')===sum(daily,'imp')&&sum(video,'plays')>0&&sum(video,'v3')>0);
    stage='reconcile placement totals';
    ensure(sum(channels,'imp')>0&&sum(channels,'spend')>0);
    ensure(Math.abs(sum(channels,'imp')-sum(daily,'imp'))<=Math.max(100,sum(daily,'imp')*.02));
    stage='verify that all previous dates and ads are covered';
    ensure(end>=through&&old.ads.every(a=>report.ads.some(b=>a.name===b.name)));
    for(const date of new Set(old.daily.filter(r=>r.imp>0).map(r=>r.date))){
      ensure(daily.some(r=>r.date===date&&r.imp>0));
    }
    const keys=new Set(daily.map(r=>r.name+'/'+r.date));
    ensure(old.daily.every(r=>!r.imp||keys.has(r.name+'/'+r.date)));
    stage='verify market coverage and playback data';
    for(const market of new Set(old.ads.map(a=>a.country))){
      const names=new Set(report.ads.filter(a=>a.country===market).map(a=>a.name));
      ensure(names.size&&daily.some(r=>names.has(r.name)&&r.imp>0));
    }
    ensure(Object.values(report.clips).some(c=>c.avg!=null&&c.thru!=null));
    // Retain only separate, explicitly dated panel observations from this same period.
    if(old.period.start===period.start && through===end && old.period.partial===partial){
      for(const [name,c] of Object.entries(old.clips||{})){
        const dest=report.clips[name];
        ensure(dest);
        if(c.seconds!=null)dest.seconds=c.seconds;
        if(dest.imp===c.imp && dest.plays===c.plays && report.ads.some(a=>a.name===name&&a.status==='archived')){
          dest.avg??=c.avg;
          dest.thru??=c.thru;
        }
        if(!c.curve||report.ads.some(a=>a.name===name&&a.unverified))continue;
        ensure(c.curve[0]===10000 && c.curve.every(n=>Number.isSafeInteger(n)&&n>=0&&n<=10000));
        for(const k of ['curve','curvePlays','metaHook','metaHold'])if(c[k]!=null)dest[k]=c[k];
        dest.panelSnapshot=true;
      }
    }
    console.log('Market coverage, daily history and playback verified.');
    if(old.formats?.length && !formats.length && old.period.start===period.start && through===end && old.period.partial===partial){
      report.formats=old.formats;
      report.assetImp=old.assetImp;
      report.period.formatSnapshot=true;
      console.warn('Same-period manual format snapshot retained and labelled.');
    }
    if(old.formats?.length)ensure(report.formats.length);
    if(!report.formats.length)console.warn('::warning::No attributable video format breakdown for this snapshot.');
    stage='check the output for private fields';
    const clean=safeJSON(report);
    for(const a of raw.ads){
      for(const s of [a.id,a.group,a.campaign,a.name]){
        if(s)ensure(!clean.includes(JSON.stringify(s)));
      }
    }
    ensure(!clean.includes(token)&&!clean.includes(cfg.accountId));
  }
  stage='rebuild and verify the encrypted page';
  const html=render(layout,report,pictures);
  const result=prev.html===html?current:seal(html,prev.shell,key);
  const proof=openPage(result,key,cfg.shellHash);
  ensure(proof.html===html&&proof.report.period.end===report.period.end);
  if(mode==='publish'||mode==='refresh-now'||mode==='ensure'){
    fs.writeFileSync('candidate.html',result,{flag:'wx'});
    console.log('Encrypted snapshot verified. Ready to deploy.');
  }else console.log(mode==='check'?'Meta read and rendering checks passed. No publication.':'Existing key, configuration, covers and renderer verified. No Meta call or publication.');
}
if(require.main===module)main().catch(()=>{console.error('::error::Could not '+stage+'.');process.exitCode=1});
module.exports={main,openPage,render,seal};
