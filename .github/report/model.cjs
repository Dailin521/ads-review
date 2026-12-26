'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto');
// Only fields selected below may travel to the encrypted dashboard.
function prepare(src,base,series,key,period) {
  const alias = new Map(), ads = [], counters = {BR:0,PH:0};
  const knownCampaigns=new Map();
  assert(src.ads.length>=base.ads.length);
  for(const [campaign,names,titles] of series) {
    const subset=names.split('|').map(n=>src.ads.find(a=>a.name===n));
    assert(subset.every(Boolean),'Missing a historical ad, include archived rows');
    assert.equal(new Set(subset.map(a=>a.campaign)).size,1);
    knownCampaigns.set(subset[0].campaign,campaign);
    assert.equal(subset.length,titles.split('|').length);
    subset.forEach(({country,status,name:raw,id,campaign:actual},i)=>{
      const original=base.ads.find(a=>a.name===raw);
      assert(original&&original.campaign===actual&&(!original.id||!id||original.id===id),'Original ad mapping changed');
      assert.equal(country,campaign.startsWith('巴西')?'BR':'PH');
      assert(['active','inactive','archived','not_delivering'].includes(status));
      const name=country+'-'+String(++counters[country]).padStart(2,'0');
      alias.set(raw,name);
      ads.push({name,country,status,campaign,title:titles.split('|')[i]});
    });
  }
  assert.equal(alias.size,base.ads.length);
  const neutralId=(kind,label)=>crypto.createHmac('sha256',key).update('label/'+kind+'/'+label).digest('hex').slice(0,6).toUpperCase();
  for(const a of src.ads){
    if(alias.has(a.name))continue;
    assert(['BR','PH','CA'].includes(a.country)&&a.name&&a.campaign);
    assert(['active','inactive','archived','not_delivering'].includes(a.status));
    const code=neutralId('ad',a.name),name=a.country+'-'+code,market={BR:'巴西',PH:'菲律宾',CA:'加拿大'}[a.country];
    const campaign=knownCampaigns.get(a.campaign)||market+' · 系列 '+neutralId('campaign',a.campaign);
    assert(campaign.startsWith(market+' · '));
    alias.set(a.name,name);
    ads.push({name,country:a.country,status:a.status,campaign,title:'广告 '+code});
  }
  assert.equal(new Set(alias.values()).size,src.ads.length);
  const pending=new Set(src.ads.filter(a=>a.unverified===true).map(a=>alias.get(a.name)));
  for(const ad of ads)if(pending.has(ad.name))ad.unverified=true;
  const nameOf=r=>{assert(alias.has(r.name));return alias.get(r.name)};
  const nums=(r,fields)=>Object.fromEntries(fields.map(k=>{
    assert(Number.isFinite(r[k])||r[k]===null);return [k,r[k]];
  }));
  const dayRow=r=>{
    assert(/^\d{4}-\d{2}-\d{2}$/.test(r.date)&&r.date>=period.start&&r.date<=period.end);
    return {name:nameOf(r),date:r.date};
  };
  const fields=['spend','imp','clicks','inst'];
  const daily=src.daily.map(r=>({...dayRow(r),...nums(r,fields)}));
  const video=src.video.map(r=>({...dayRow(r),...(src.totals?nums(r,['avg','thru']):{}),...nums(r,['imp','plays','v3','p25','p50','p75','p95','p100'])}));
  function aggregate(input, dimensions) {
    const out=new Map();
    for(const r of input) {
      const tags={name:nameOf(r),...dimensions(r)},k=JSON.stringify(tags), sum=out.get(k)||tags;
      for(const [f,n] of Object.entries(nums(r,fields))) {
        sum[f]=n===null?(sum[f]??null):Number(((sum[f]||0)+n).toFixed(6));
      }
      out.set(k,sum);
    }
    return [...out.values()];
  }
  const channels=aggregate(src.channels,r=>{
    assert(['Facebook','Instagram','Audience Network','Threads','WhatsApp','Messenger','未分类'].includes(r.platform));
    assert(/^[a-zA-Z_0-9\u4e00-\u9fff 、()（）·-]{1,80}$/.test(r.placement));
    return {platform:r.platform,placement:r.placement};
  });
  const formats=aggregate(src.assets,r=>{
    const ar=r.file.startsWith('cropped_16X9')?'16x9':r.file.match(/_(9x16|1x1|4x5|16x9)\.mp4$/i)?.[1].toLowerCase();
    return {ratio:ar?ar.replace('x',':'):'未识别'};
  });
  const total=(arr,k)=>arr.reduce((s,r)=>s+(r[k]||0),0);
  const source=k=>src.sources.find(x=>x.key===k);
  for(const [k,rows] of [['AllDaily',daily],['VideoDaily',video],['Channels',channels]]){
    assert(rows.length&&total(rows,'imp')===source(k).imp,'Impression mismatch '+k);
    if(k!=='VideoDaily')assert(Math.abs(total(rows,'spend')-source(k).spend)<0.0051,'Spend mismatch '+k);
  }
  assert(ads.slice(0,base.ads.length).every(a=>daily.some(d=>d.name===a.name)),'Lost historical performance');
  const assetImp=source('Assets').imp;
  assert(Number.isSafeInteger(assetImp)&&assetImp>=total(formats,'imp'));
  const result={ads,daily,video,channels,formats,period,assetImp};
  if(src.totals){
    const totals=new Map(src.totals.map(r=>[nameOf(r),r]));
    assert(totals.size===src.totals.length);
    result.clips={};
    for(const {name} of ads){
      const parts=video.filter(v=>v.name===name);
      const clip={};
      for(const field of ['imp','plays','v3','p25','p50','p75','p95','p100']){
        clip[field]=parts.some(r=>r[field]!=null)?total(parts,field):null;
      }
      const extra=totals.get(name);
      clip.avg=extra?.avg??null;
      clip.thru=extra?.thru??null;
      assert([clip.avg,clip.thru].every(n=>n===null||(Number.isSafeInteger(n)&&n>=0)));
      result.clips[name]=clip;
    }
  }
  return result;
}
module.exports={prepare};

