'use strict';

// Read only. Never expose transport exceptions, Graph responses or pagination URLs to CI logs.
const {setTimeout: sleep} = require('node:timers/promises');
const statuses = ['ACTIVE','PAUSED','ARCHIVED','DELETED','CAMPAIGN_PAUSED','ADSET_PAUSED',
  'PENDING_REVIEW','DISAPPROVED','PREAPPROVED','PENDING_BILLING_INFO','IN_PROCESS','WITH_ISSUES'];
const progress = [25,50,75,95,100];
class SafeError extends Error {}
function check(ok, message = 'Malformed or incomplete Meta report') {
  if (!ok) throw new SafeError(message);
}
const validId = v => typeof v === 'string' && /^\d+$/.test(v);
const validDay = v => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
function amount(v, money = false) {
  check((typeof v === 'number' || typeof v === 'string') && /^\d+(\.\d+)?$/.test(v)
    && Number.isFinite(+v) && (money || Number.isSafeInteger(+v)), 'Invalid numeric metric');
  return +v;
}
function action(items, type) {
  if (items == null) return null;
  check(Array.isArray(items));
  const entries = type ? items.filter(i => i.action_type === type) : items;
  check(entries.length <= 1, 'Ambiguous action breakdown');
  return entries.length ? amount(entries[0].value) : null;
}
function metrics(row, name, asset = false) {
  const links = action(row.actions, 'link_click');
  return {name, imp:amount(row.impressions), spend:amount(row.spend,true),
    clicks:!asset && row.inline_link_clicks != null ? amount(row.inline_link_clicks) : links,
    inst:action(row.actions,'mobile_app_install')};
}

function graphClient(token, version) {
  let nextRequest = 0, requests = 0;
  async function get(edge, query) {
    check(++requests <= 40, 'Read budget reached at '+(query.time_increment?'daily':query.breakdowns||'summary')+'; no more requests');
    if (Date.now() < nextRequest) await sleep(nextRequest - Date.now());
    const url = new URL('https://graph.facebook.com/' + version + '/' + edge);
    url.search = new URLSearchParams({locale:'en_US',...query});
    let response, body;
    try {
      response = await fetch(url, {method:'GET', redirect:'error', signal:AbortSignal.timeout(45000),
        headers:{Authorization:'Bearer ' + token}});
      body = await response.json();
    } catch { /* Deliberately discard diagnostic text. */ }
    nextRequest = Date.now() + 3500;
    if (response?.ok && body && !body.error) return body;
    const code = body?.error?.code;
    const transient = !response || response.status === 429 || response.status >= 500 ||
      body?.error?.is_transient || [1,2,4,17,32,613,80000,80004].includes(code);
    const err = new SafeError(transient ? 'Meta temporarily unavailable or rate limited'
      : code === 190 ? 'Meta authentication failed' : 'Meta rejected a read request');

    err.unsupported = code===100 && !transient;
    const category = edge.endsWith('/ads') ? 'inventory' : edge.endsWith('/insights')
      ? query.breakdowns === 'country' ? 'countries' : query.breakdowns === 'video_asset' ? 'formats'
      : query.breakdowns ? 'placements' : 'daily' : 'account';
    const detail = [body?.error?.message,body?.error?.error_user_title,body?.error?.error_user_msg].join(' ');
    const hint = ['ads_read','ads_management','business_management','access level','app review',
      'effective_status','promoted_object','action_report_time','action_attribution_windows',
      'use_unified_attribution_setting','time_range','breakdowns','inline_link_clicks','video_asset',
      'impression_device','platform_position','filtering','unsupported get request','permission',
      'version','invalid parameter','too much data','appsecret_proof','development mode',
      'not authorized','not have access','access to','not granted','not been granted','ad account',
      'disabled','restricted','two-factor','identity','security','verify','blocked','business verification',
      'administrator','admin','developer','must be','requires','unavailable','not allowed','terms','policy',
      'token','session','application','account owner','invalid user','missing','cannot access','not permitted',
      'locked','checkpoint','temporarily','ip address','allowlist','whitelist','business','app','user','access',
      'consent','login','log in','authentication','authorized','data use','unusual','password','deactivated',
      'confirm','prohibited','rate limit','violation','enforce','feature','request','api','unsupported',
      '应用','访问','登录','授权','权限','广告','账号','账户','帐户','口令','用户','开发','认证','身份',
      '验证','限制','停用','禁用','错误','密码','安全','异常','锁定','审核','暂时','受限','封锁','屏蔽','过期']
      .filter(label=>detail.toLowerCase().includes(label));
    const num = n=>Number.isSafeInteger(n)&&n>=0&&n<100000000?n:'-';
    err.diagnostic = [category,num(response?.status),num(code),num(body?.error?.error_subcode),...hint].join(' ');
    throw err;
  }
  async function list(edge, query) {
    const rows = [], seen = new Set();
    let cursor = {};
    for (;;) {
      const page = await get(edge, {...query,limit:'500',...cursor});
      check(Array.isArray(page.data));
      rows.push(...page.data);
      if (!page.paging?.next) return rows;
      // Rebuild each request on the fixed Graph origin. Never replay next or its credentials.
      const after = page.paging.cursors?.after || new URL(page.paging.next).searchParams.get('after');
      check(typeof after === 'string' && after && !seen.has(after) && seen.size < 10000,
        'Missing or repeated Meta page cursor');
      seen.add(after);
      cursor = {after};
    }
  }
  return {get,list};
}

function scopedAds(rows, baseline, appId, start, end) {
  const known = new Map(), series = new Set(), selected = new Map(), names = new Set();
  const history = [...baseline.ads,...(baseline.approved || [])];
  const needed = new Set(history.map(r=>r.name));
  for (const ad of history) {
    const matches = rows.filter(r => ad.id ? r.id === ad.id :
      r.name === ad.name && r.adset?.name === ad.group && r.campaign?.name === ad.campaign);
    check(matches.length <= 1, 'Ambiguous baseline ad');
    if (!matches.length) {
      // The inventory edge can omit archived objects. Only allow IDs from the verified export.
      if (ad.status==='archived' && validId(ad.id)) {
        selected.set(ad.id,{...ad,old:ad});
        names.add(ad.name);
        needed.delete(ad.name);
      }
      continue;
    }
    const r = matches[0];
    check(validId(r.campaign?.id) && !known.has(r.id), 'Missing baseline campaign identity');
    // Keep the verified labels as report keys. A rename needs independent video evidence below.
    if (r.name!==ad.name || r.campaign.name!==ad.campaign) {
      check(validId(ad.id) && ad.id===r.id,'Unverified ad rename');
    }
    known.set(r.id,ad);
    series.add(r.campaign.id);
  }
  // Learn only from verified historical IDs. Never infer from a naming prefix.
  const anchors=rows.filter(r=>known.has(r.id)&&validId(r.adset?.promoted_object?.application_id));
  const apps=new Set(anchors.map(r=>r.adset.promoted_object.application_id));
  if(!appId && apps.size===1 && new Set(anchors.map(r=>r.campaign.id)).size>=2) appId=anchors[0].adset.promoted_object.application_id;
  const reviewed=new Set((baseline.reviewed||[]).map(a=>a.name));
  let extra=0,manual=0;
  for (const r of rows) {
    const old = known.get(r.id), game = r.adset?.promoted_object?.application_id;
    if (appId && game && String(game) !== appId) {
      check(!old, 'Application differs from baseline');
      continue;
    }
    if (!old && !series.has(r.campaign?.id)) {
      if(appId && String(game)===appId) extra++;
      else if(reviewed.has(r.name)) manual++;
      else continue;
    }
    check(validId(r.id) && validId(r.campaign?.id) && statuses.includes(r.effective_status));
    check([r.name,r.campaign.name,r.adset?.name].every(s=>typeof s==='string' && s.trim() && !/[<>\x00-\x1f]/.test(s)),
      'Invalid ad labels');
    // Historical and reviewed names have stable dashboard aliases. New IDs may share or change labels.
    const name=old?.name || (reviewed.has(r.name)?r.name:'ad-id/'+r.id);
    check(!selected.has(r.id),'Duplicate ad ID');
    check(!names.has(name),'Ambiguous reviewed or historical name');
    names.add(name);
    const s = r.effective_status;
    const status = ['ARCHIVED','DELETED'].includes(s) ? 'archived' : s === 'ACTIVE' ? 'active'
      : s.endsWith('PAUSED') ? 'inactive' : 'not_delivering';
    selected.set(r.id,{id:r.id,name,group:old?.group||r.adset.name,campaign:old?.campaign||r.campaign.name,status,old});
    if (old) needed.delete(old.name);
  }
  check(selected.size && !needed.size,'Baseline ads missing, including archived ads');
  console.log('New series by verified application: '+extra+'; by reviewed name: '+manual);
  return selected;
}

function verifyRenames(changed,assets,pairs,ads) {
  let pending=0;
  for(const ad of changed){
    const allowed=pairs[ad.id];
    const rows=assets.filter(r=>r.ad_id===ad.id && +r.impressions>0);
    const verified=Array.isArray(allowed)&&rows.length&&rows.every(({video_asset:v})=>{
      const ids=typeof v==='string'?[v]:[v?.id,v?.video_id];
      return ids.some(id=>validId(id)&&allowed.includes(id));
    });
    const record=ads.find(a=>a.id===ad.id);
    check(record,'Renamed ad absent from daily data');
    if(!verified){
      record.unverified=true;
      pending++;
    }
  }
  console.log('Renamed ads held out of creative rankings: '+pending);
}
async function read({token,accountId,start,end,version='v27.0',baseline,appId,inspectGrant}) {
  check(typeof token === 'string' && token && !/\s/.test(token) &&
    typeof accountId === 'string' && /^(act_)?\d+$/.test(accountId) &&
    (!appId || validId(appId)) && /^v?\d+\.\d+$/.test(version) && validDay(start) && validDay(end)
    && start <= end && Array.isArray(baseline?.ads), 'Invalid Meta report configuration');
  const account = 'act_' + accountId.replace(/^act_/,'');
  const api = graphClient(token,'v' + version.replace(/^v/,''));
  if (inspectGrant) {
    // Meta's debugger accepts the app developer's own user token. Never print its response.
    const info = (await api.get('debug_token',{input_token:token})).data;
    if (info?.is_valid && Array.isArray(info.scopes)) {
      check(info.scopes.includes('ads_read') && !info.scopes.some(s=>s==='ads_management'||s==='business_management'),
        'Unexpected permission scope');
      const expiries = [info.expires_at,info.data_access_expires_at].filter(n=>Number.isSafeInteger(n)&&n>0);
      if (expiries.length) {
        const days = (Math.min(...expiries)*1000-Date.now())/86400000;
        console.log('Read-only grant verified. Renewal window: '+(days<1?'today':days<7?'within a week':days<28?'within four weeks':'at least four weeks')+'.');
      } else console.log('Read-only grant verified. No fixed expiry reported.');
    } else check(false,'Cannot verify read-only scope');
    const permissions=await api.list('me/permissions',{fields:'permission,status'});
    console.log(permissions.some(p=>p.permission==='ads_read'&&p.status==='granted')?'Read permission confirmed.':'Read permission not confirmed.');
    check(permissions.some(p=>p.permission==='ads_read'&&p.status==='granted'),'Missing read grant');
    const accessible = await api.list('me/adaccounts',{fields:'id'});
    check(accessible.some(a=>a.id===account),'Target absent from accessible list');
    console.log('Target in accessible list.');

  }
  const meta = await api.get(account,{fields:'currency,timezone_name'});
  check(meta.currency === 'USD' && meta.timezone_name === 'Asia/Tokyo','Account currency or timezone mismatch');
  const inventory = await api.list(account + '/ads',{
    fields:'id,name,effective_status,campaign{id,name},adset{id,name,promoted_object}',
    // This edge rejects requests for deleted objects (1815001). Retain archived history.
    effective_status:JSON.stringify(statuses.filter(status=>status!=='DELETED'))
  });
  const scope = scopedAds(inventory,baseline,appId,start,end);
  const changed=inventory.filter(r=>{
    const old=scope.get(r.id)?.old;
    return old && (r.name!==old.name || r.campaign.name!==old.campaign);
  });
  if(changed.length)console.log('Label changes requiring asset verification: '+changed.length);
  const common = {level:'ad',time_range:JSON.stringify({since:start,until:end}),
    use_unified_attribution_setting:'true',action_report_time:'mixed'};
  const ids = [...scope.keys()];
  // An ad.id filter alone can hide historical delivery for entire campaigns.
  // Preserve the actual inventory states as well as archived and deleted delivery.
  const deliveryStatuses=[...new Set(['ACTIVE','PAUSED','ARCHIVED','DELETED','CAMPAIGN_PAUSED','ADSET_PAUSED',
    ...inventory.filter(r=>scope.has(r.id)).map(r=>r.effective_status)])];
  console.log('Scoped inventory size: '+ids.length);
  async function insights(query, reportIds=ids) {
    const rows = [];
    const kind = query.time_increment ? 'daily' : query.breakdowns || 'playback';
    const windows = [];
    // Bound the daily table by calendar month. Never sum averages from separate windows.
    if (query.time_increment) {
      for (let since=start; since<=end;) {
        const date = new Date(since);
        date.setUTCMonth(date.getUTCMonth()+1,1);
        const last = new Date(date.getTime()-86400000).toISOString().slice(0,10);
        windows.push({since,until:last<end?last:end});
        since=date.toISOString().slice(0,10);
      }
    } else windows.push({since:start,until:end});
    for (let i=0; i<reportIds.length; i+=75) {
      const value = reportIds.slice(i,i+75);
      const filtering = JSON.stringify([{field:'ad.id',operator:'IN',value},
        {field:'ad.effective_status',operator:'IN',value:deliveryStatuses}]);
      const page = [];
      for (const range of windows) {
        const part = await api.list(account+'/insights',{...common,...query,filtering,time_range:JSON.stringify(range)});
        check(part.every(r=>r.date_start>=range.since && r.date_stop<=range.until), 'Unexpected window in report');
        page.push(...part);
      }
      // A historical ad missing in the initial month also needs its full history
      // checked when the latest month has delivery. Replace, never append overlapping rows.
      const absent = value.filter(id=>{
        const previous=scope.get(id).old;
        if (!previous || query.breakdowns==='video_asset') return false;
        if (query.breakdowns==='country' && previous.status==='archived' && scope.get(id).status==='archived') return false;
        if (!query.time_increment && !query.breakdowns && previous.status==='archived') return false;
        return !page.some(r=>r.ad_id===id && r.date_start<=windows[0].until);
      });
      const replace = (list,subset)=>{
        check(list.every(r=>subset.includes(r.ad_id)),'Unexpected ad in historical report');
        for (const id of subset) {
          const own=list.filter(r=>r.ad_id===id);
          if (!own.length) continue;
          for (let j=page.length-1;j>=0;j--) if (page[j].ad_id===id) page.splice(j,1);
          page.push(...own);
        }
      };
      let missing=absent;
      // Request omitted historical IDs together before using individual fallbacks.
      if (absent.length>1) {
        const backup=JSON.stringify([{field:'ad.id',operator:'IN',value:absent}]);
        try {
          const found=await api.list(account+'/insights',{...common,...query,filtering:backup});
          replace(found,absent);
          missing=absent.filter(id=>!found.some(r=>r.ad_id===id && r.date_start<=windows[0].until));
        } catch(err) {
          if (!err.unsupported) throw err;
          console.warn('Historical fallback unavailable for '+kind);
        }
      }
      console.log('Read '+kind+' batch: '+page.length+' rows, '+absent.length+' missing, '+missing.length+' individual lookups pending');
      check(missing.length<=7,'Too many missing historical ads in '+kind+'; stopped before individual requests');
      for (const id of missing) {
        const own = await api.list(id+'/insights',{...common,...query});
        replace(own,[id]);
      }
      for (const r of page) {
        check(value.includes(r.ad_id), 'Unexpected ad in scoped query');
        if (query.time_increment) {
          check(validDay(r.date_start) && r.date_start === r.date_stop &&
            r.date_start >= start && r.date_start <= end, 'Unexpected daily range');
        } else check(r.date_start === start && r.date_stop === end, 'Unexpected report range');
        rows.push(r);
      }
    }
    return rows;
  }
  const fields = 'ad_id,impressions,spend,inline_link_clicks,actions';
  const allDaily = [], allVideo = [], ads = [], channels = [], assets = [], geo = [];
  const days = new Set(), included = new Set(), countries = new Map();
  for (const r of await insights({time_increment:'1', fields:[fields,'video_play_actions','video_avg_time_watched_actions','video_thruplay_watched_actions',
    ...progress.map(p=>'video_p'+p+'_watched_actions')].join(',')})) {
    const name = scope.get(r.ad_id).name, date = r.date_start, key = r.ad_id + '/' + date;
    check(!days.has(key),'Duplicate daily ad row');
    days.add(key);
    const m = metrics(r,name);
    if (!m.imp && !m.spend && !m.clicks && m.inst == null) continue;
    included.add(r.ad_id);
    allDaily.push({date,...m});
    if (m.imp) {
      const v = {name,date,imp:m.imp,plays:action(r.video_play_actions),v3:action(r.actions,'video_view')};
      for (const p of progress) v['p'+p] = action(r['video_p'+p+'_watched_actions']);
      v.avg=action(r.video_avg_time_watched_actions);
      v.thru=action(r.video_thruplay_watched_actions);
      allVideo.push(v);
    }
  }
  // New campaigns for the same app may run outside the three report markets.
  // Establish the country from delivery, never from an ad label or its largest share.
  const markets = new Set(['BR','PH','CA']), outside = new Set();
  for (const r of await insights({fields,breakdowns:'country'})) {
    if (!included.has(r.ad_id)) continue;
    const m = metrics(r,scope.get(r.ad_id).name);
    if (!m.imp && !m.spend && !m.clicks && !m.inst) continue;
    check(typeof r.country==='string' && /^[A-Z]{2}$/.test(r.country) && r.country!=='XX','Unattributed country in active delivery');
    check(!countries.has(r.ad_id),countries.get(r.ad_id)===r.country?'Duplicate country row':'Multiple delivery countries for one ad');
    countries.set(r.ad_id,r.country);
    if (markets.has(r.country)) geo.push({imp:m.imp,spend:m.spend});
    else {
      const item = scope.get(r.ad_id);
      check(!item.old,'Previously verified ad outside report markets');
      outside.add(item.name);
    }
  }
  if (outside.size) {
    for (const id of included) if (outside.has(scope.get(id).name)) included.delete(id);
    console.log('New ads outside report markets excluded: '+outside.size);
  }
  const daily = allDaily.filter(r=>!outside.has(r.name));
  const video = allVideo.filter(r=>!outside.has(r.name));
  check(daily.length && video.some(v=>v.plays != null), 'Missing ad or video metrics');
  for (const {old,...ad} of scope.values()) {
    if (!included.has(ad.id)) {
      check(!old,old?.status==='archived'?'Archived performance missing':'Historical ad data missing');
      continue;
    }
    const country = countries.get(ad.id) ?? (ad.status==='archived' && old?.status==='archived' ? old.country : null);
    check(country && (!old || old.country===country),'Missing or changed ad country');
    ads.push({...ad,country});
  }
  for(const item of baseline.reviewed||[]){
    check(ads.some(a=>a.name===item.name&&a.country===item.country),'Missing reviewed creative or unexpected country');
  }
  console.log('Daily rows and market attribution verified.');
  const totals = [];
  for (const r of await insights({fields:'ad_id,impressions,video_avg_time_watched_actions,video_thruplay_watched_actions'})) {
    if (included.has(r.ad_id)) totals.push({name:scope.get(r.ad_id).name,
      avg:action(r.video_avg_time_watched_actions),thru:action(r.video_thruplay_watched_actions)});
  }
  const dimensions = new Set();
  const placements = {
    feed:'动态',stream:'动态',profile_feed:'个人主页动态',facebook_profile_feed:'个人主页动态',
    instagram_profile_feed:'个人主页动态',instagram_stream:'动态',facebook_feed:'动态',
    story:'快拍',stories:'快拍',facebook_stories:'快拍',instagram_stories:'快拍',
    reels:'Reels',facebook_reels:'Facebook Reels',instagram_reels:'Instagram Reels',
    marketplace:'Marketplace',search:'搜索结果',instagram_search:'搜索结果',
    instagram_explore:'探索',instagram_explore_home:'探索首页',explore:'探索',
    facebook_reels_overlay:'Reels 叠加广告',instream_video:'视频插播位',
    rewarded_video:'激励视频',classic:'原生、横幅和插屏',threads_feed:'Threads 动态',
    whatsapp_status:'状态',notification:'通知',facebook_notifications:'通知'
  };
  const platforms = {unknown:'未分类',uncategorized:'未分类',facebook:'Facebook',instagram:'Instagram',audience_network:'Audience Network',
    messenger:'Messenger',threads:'Threads',whatsapp:'WhatsApp'};
  // Freeze the cohort at the daily read. Other ads can start delivering between queries.
  const cohort = ids.filter(id=>included.has(id));
  const breakdowns = 'publisher_platform,platform_position,impression_device';
  let incomplete = 0;
  for (const r of await insights({fields,breakdowns},cohort)) {
    check(included.has(r.ad_id),'Placement outside daily cohort');
    const dim = [r.ad_id,r.publisher_platform,r.platform_position,r.impression_device];
    const missing = v => v == null || v === '';
    check(dim.slice(1).every(v=>missing(v) || (typeof v==='string' && /^[a-zA-Z0-9_ -]{1,80}$/.test(v))),
      'Invalid placement or device');
    const platform = missing(r.publisher_platform) ? 'unknown' : r.publisher_platform;
    check(Object.hasOwn(platforms,platform),'Unknown publisher platform');
    const key = JSON.stringify(dim.map(v=>missing(v)?null:v));
    check(!dimensions.has(key),'Duplicate placement row');
    dimensions.add(key);
    // Keep the actual counts even if Meta didn't attribute a dimension.
    if (dim.slice(1).some(missing)) incomplete++;
    const position = r.platform_position;
    channels.push({...metrics(r,scope.get(r.ad_id).name), platform:platforms[platform],
      placement:missing(position) ? '未分类' : Object.hasOwn(placements,position) ? placements[position]
        : position.replaceAll('_',' '),device:missing(r.impression_device)?'unknown':r.impression_device});
  }
  if (incomplete) console.warn('Placement rows with unspecified dimensions: '+incomplete);
  const placed = new Set(channels.filter(r=>r.imp).map(r=>r.name));
  check(video.every(v=>placed.has(v.name)),'Missing placement data');

  console.log('Placement coverage verified.');
  // Dynamic video breakdowns have restricted metrics and may not be available at account level.
  const files = new Map((baseline.assets || []).map(r=>[r.id,r.file]));
  // One filtered breakdown per ID batch instead of a request per creative.
  let missing = 0;
  let assetRows;
  try {
    assetRows=await insights({fields:'ad_id,impressions,spend,actions',breakdowns:'video_asset'});
  } catch(err) {
    if(!err.unsupported) throw err;
    assetRows=[];
  }
  if(changed.length){
    const pairs=JSON.parse(process.env.REPORT_ASSET_PAIRS||'{}');
    verifyRenames(changed,assetRows,pairs,ads);
  }
  for (const r of assetRows) {
      if (!included.has(r.ad_id)) continue;
      const ad=scope.get(r.ad_id);
      const obj = r.video_asset;
      const id = typeof obj === 'string' ? obj : obj?.video_id || obj?.id;
      const file = files.get(id) || obj?.video_name || obj?.name || obj?.title;
      const ratio = typeof file === 'string' && (/^cropped_16x9_/i.test(file) ? '16x9'
        : file.match(/(?:^|[_ -])(9x16|4x5|1x1|16x9)(?:\.mp4)?$/i)?.[1].toLowerCase());
      if (!validId(id) || !ratio) {
        missing++;
        continue;
      }
      assets.push({...metrics(r,ad.name,true),id,file:'cover_'+ratio+'.mp4'});
  }
  if (missing || !assets.length) console.warn('Video format breakdown unavailable or partial. Unidentified assets excluded.');
  const sum = (rows,key) => rows.reduce((n,r)=>n+r[key],0);
  const sources = ['AllDaily','Campaigns','Groups','Geo','VideoDaily','Channels','Assets'].map(key=>{
    // Group and campaign totals derive from the daily rows. Assets use all impressions as denominator.
    const rows = key==='Channels' ? channels : key==='Geo' ? geo : daily;
    return {key,imp:sum(rows,'imp'),spend:+sum(rows,'spend').toFixed(6)};
  });
  return {ads,daily,video,totals,channels,assets,sources,period:{start,end}};
}

async function fetchReport(options) {
  try { return await read(options); }
  catch (e) {
    const safe = new Error(e instanceof SafeError ? e.message : 'Meta report unavailable');
    if (e instanceof SafeError) safe.diagnostic = e.diagnostic || e.message;
    safe.stack = safe.message;
    throw safe;
  }
}
module.exports = {fetchReport};
