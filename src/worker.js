// Mancraft multiplayer server (Cloudflare Worker + Durable Objects).
// Survival rules are enforced here (requests + item ledger), see the "game rules" section below.
// - Firebase sign-in required (ID token), names: letters and _ (1-12), max 20 players per lobby
// - Chat (1.5s cooldown), per-account saves (position, inventory, skin)
// - Per-lobby world seed; on join only NEARBY world edits are sent, the rest is sent per chunk column on request ("need")
// - /lobbies?mode=open|peace lists lobbies with players (used by the Play button)
const MAX=20,NEAR=8,SAFE_CH=1,RESET_MS=5*864e5,NAME=/^[A-Za-z_]{1,12}$/,JWK='https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const REACH=12; // block reach (blocks)
const LIM={p:[20,30],b:[25,50],need:[5,10],inv:[6,12],ch:[6,12],sk:[.5,3],tpr:[1,2],tpa:[2,4],bs:[12,20],brk:[12,24],hit:[2.6,4],eat:[1.2,2],sd:[4,8],respawn:[1,2],mobs:[8,16],mh:[2.6,4],dreq:[1,3],ds:[8,16],pick:[4,8]}; // per message type: [refill per second, burst]
function bucket(c,k,rate,burst){const n=Date.now(),b=c.bk||(c.bk={}),s=b[k]||(b[k]={t:n,v:burst});s.v=Math.min(burst,s.v+(n-s.t)*rate/1000);s.t=n;if(s.v<1)return false;s.v--;return true}
const RANKS=['player','bt','yt','mod','admin','owner'],STAFF=new Set(['mod','admin','owner']),STAFF_LEVEL={mod:1,admin:2,owner:3},CAPES=['beta','discord']; // Client displays non-player ranks and CAPES.
const canModerate=(actor,target)=>actor=='owner'||(STAFF_LEVEL[actor]||0)>(STAFF_LEVEL[target]||0);
async function loadProfile(uid,tok,env){try{
  const r=await fetch('https://firestore.googleapis.com/v1/projects/'+env.FIREBASE_PROJECT_ID+'/databases/(default)/documents/players/'+uid+'/profile/main',{headers:{Authorization:'Bearer '+tok}});
  if(!r.ok)return{rank:'',capes:[]};const f=(await r.json()).fields||{};
  const rank=f.rank&&f.rank.stringValue,capes=((f.capes&&f.capes.arrayValue&&f.capes.arrayValue.values)||[]).map(v=>v.stringValue);
  return{rank:['bt','yt'].includes(rank)?rank:'',capes:capes.filter(c=>CAPES.includes(c))}}catch(e){return{rank:'',capes:[]}}}
const okCape=(c,v)=>typeof v=='string'&&c.capes.includes(v)?v:'';
const CORS={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Authorization, Content-Type'};
const b64=b=>b.replace(/-/g,'+').replace(/_/g,'/'),u8=b=>Uint8Array.from(atob(b64(b)),c=>c.charCodeAt(0));
const num=(v,a,b)=>Number.isFinite(v)&&v>=a&&v<=b;
async function verify(tok,env){try{
  const[h,p,sg]=String(tok).split('.'),hd=JSON.parse(atob(b64(h))),pl=JSON.parse(atob(b64(p))),P=env.FIREBASE_PROJECT_ID;
  if(hd.alg!='RS256'||pl.aud!=P||pl.iss!='https://securetoken.google.com/'+P||pl.exp<Date.now()/1e3||!pl.sub)return null;
  const k=(await(await fetch(JWK,{cf:{cacheTtl:3600}})).json()).keys.find(x=>x.kid==hd.kid);if(!k)return null;
  const key=await crypto.subtle.importKey('jwk',k,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
  return await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,u8(sg),new TextEncoder().encode(h+'.'+p))?pl.sub:null}catch(e){return null}}
async function createPlayer(env,{uid,username}){
  const cleanName=typeof username=='string'?username.trim():'';
  if(typeof uid!='string'||!uid||!NAME.test(cleanName))return{error:'Username must be 1-12 letters or underscores.',status:400};
  const existing=await env.DB.prepare('SELECT firebase_uid, username FROM players WHERE firebase_uid = ?').bind(uid).first();
  if(existing)return{id:existing.firebase_uid,username:existing.username,status:200};
  try{
    await env.DB.prepare('INSERT INTO players (firebase_uid, username, created_at) VALUES (?, ?, ?)').bind(uid,cleanName,Date.now()).run();
    return{id:uid,username:cleanName,status:201};
  }catch(err){
    const byUid=await env.DB.prepare('SELECT firebase_uid, username FROM players WHERE firebase_uid = ?').bind(uid).first();
    if(byUid)return{id:byUid.firebase_uid,username:byUid.username,status:200};
    const byName=await env.DB.prepare('SELECT firebase_uid FROM players WHERE username = ? COLLATE NOCASE').bind(cleanName).first();
    if(byName)return{error:'Username already taken',status:409};
    throw err;
  }}
async function pushMod(env,q){
  try{
    const r=await env.REG.get(env.REG.idFromName('main')).fetch('https://registry/names');
    if(!r.ok)throw new Error('Registry returned '+r.status);
    const data=await r.json();if(!Array.isArray(data.names))throw new Error('Registry returned invalid lobby names');
    let updated=0,failed=0;
    await Promise.all(data.names.map(async name=>{
      try{
        const response=await env.LOBBY.get(env.LOBBY.idFromName(name)).fetch('https://lobby/mod?'+q.toString());
        if(!response.ok)throw new Error('Lobby returned '+response.status);
        const result=await response.json();if(Number.isFinite(result.updated))updated+=result.updated;
      }catch(e){failed++;console.error('[mod] lobby push failed',name,e)}
    }));
    return{updated,failed};
  }catch(e){console.error('[mod] push failed',e);return{updated:0,failed:1}}
}
const apiJson=(body,status)=>new Response(JSON.stringify(body),{status,headers:{...CORS,'Content-Type':'application/json','Cache-Control':'no-store'}});
const okSkin=s=>s&&((Number.isInteger(s.p)&&s.p>=0&&s.p<100)||(typeof s.u=='string'&&s.u.startsWith('data:image/png;base64,')&&s.u.length<60000))?(s.u?{u:s.u}:{p:s.p}):null;
const okInv=a=>Array.isArray(a)&&a.length==46?a.map(v=>Array.isArray(v)&&Number.isInteger(v[0])&&v[0]>0&&v[0]<1000&&Number.isInteger(v[1])&&v[1]>0?[v[0],Math.min(v[1],999)]:0):null;
const pub=o=>({id:o.id,name:o.name,skin:o.skin,x:o.x,y:o.y,z:o.z,yaw:o.yaw,pitch:o.pitch,h:o.h,c:o.c,k:o.kills||0,rank:o.rank||'',cape:o.cape||''});
const okChest=a=>Array.isArray(a)&&a.length==36?a.map(v=>v&&Number.isInteger(v.id)&&v.id>0&&v.id<1000&&Number.isInteger(v.n)&&v.n>0?{id:v.id,n:Math.min(v.n,999)}:null):null;
const colKey=k=>{const p=k.split(',');return(Number(p[0])>>5)+','+(Number(p[2])>>5)};

export default{async fetch(req,env){const u=new URL(req.url);
  if(req.method=='OPTIONS'&&(u.pathname=='/lobbies'||u.pathname=='/ws'||u.pathname=='/api/player'||u.pathname=='/api/modlog'||u.pathname.startsWith('/api/players')))return new Response(null,{headers:CORS});
  if(u.pathname=='/api/player'){
    if(req.method!='POST')return apiJson({error:'Method not allowed'},405);
    const auth=/^Bearer\s+(.+)$/i.exec(req.headers.get('Authorization')||''),uid=auth?await verify(auth[1],env):null;
    if(!uid)return apiJson({error:'Sign in to register a player name'},401);
    const len=Number(req.headers.get('Content-Length')||0);if(len>2048)return apiJson({error:'Request is too large'},413);
    let body;try{const raw=await req.text();if(raw.length>2048)return apiJson({error:'Request is too large'},413);body=JSON.parse(raw)}catch(e){return apiJson({error:'Invalid JSON body'},400)}
    try{const result=await createPlayer(env,{uid,username:body&&body.username});return apiJson(result,result.status)}
    catch(e){console.error('[players] registration failed',e);return apiJson({error:'Could not register player name'},500)}
  }
  if(u.pathname=='/lobbies'){const mode=u.searchParams.get('mode')=='peace'?'peace':'open';
    const r=await env.REG.get(env.REG.idFromName('main')).fetch('https://registry/list?mode='+mode);
    return new Response(r.body,{headers:{...CORS,'content-type':'application/json'}})}
  if(u.pathname=='/api/modlog'){
    if(req.method!='GET')return apiJson({error:'Method not allowed'},405);
    const auth=/^Bearer\s+(.+)$/i.exec(req.headers.get('Authorization')||''),uid=auth?await verify(auth[1],env):null;
    if(!uid)return apiJson({error:'Sign in first'},401);
    try{
      const me=await env.DB.prepare('SELECT rank FROM players WHERE firebase_uid = ?').bind(uid).first();
      if(!me||!STAFF.has(me.rank))return apiJson({error:'Not allowed'},403);
      const requestedLimit=Number(u.searchParams.get('limit'))||50;
      const limit=Math.min(Math.max(Math.floor(requestedLimit),1),200);
      const player=u.searchParams.get('player');
      const sql='SELECT m.*, p.username FROM moderation_log m LEFT JOIN players p ON p.firebase_uid = m.player_uid'+
        (player?' WHERE p.username = ? COLLATE NOCASE':'')+' ORDER BY m.created_at DESC LIMIT ?';
      const stmt=env.DB.prepare(sql);
      const {results}=await (player?stmt.bind(player,limit):stmt.bind(limit)).all();
      return apiJson({entries:results},200);
    }catch(e){console.error('[moderation] log failed',e);return apiJson({error:'Could not read the log'},500)}
  }
  if(u.pathname.startsWith('/api/players')){
    const seg=u.pathname.split('/').filter(Boolean),now=Date.now();
    const COLS='firebase_uid, username, rank, is_banned, banned_until, is_muted, muted_until, created_at';
    if(req.method=='GET'&&seg.length==2){
      const auth=/^Bearer\s+(.+)$/i.exec(req.headers.get('Authorization')||''),uid=auth?await verify(auth[1],env):null;
      if(!uid)return apiJson({error:'Sign in first'},401);
      try{
        const me=await env.DB.prepare('SELECT username, rank FROM players WHERE firebase_uid = ?').bind(uid).first();
        if(!me||!STAFF.has(me.rank))return apiJson({error:'Not allowed'},403);
        const q=(u.searchParams.get('q')||'').trim().replace(/[%_]/g,'');
        const pageParam=u.searchParams.get('page');
        if(!q&&pageParam===null)return apiJson({uid,username:me.username,rank:me.rank||'player'},200);
        const per=Math.min(Math.max(Math.floor(Number(u.searchParams.get('per'))||25),1),100);
        const page=Math.min(Math.max(Math.floor(Number(pageParam)||1),1),Math.floor(Number.MAX_SAFE_INTEGER/per));
        const offset=(page-1)*per;
        const where=q?' WHERE username LIKE ?':'',args=q?[q+'%']:[];
        const [rows,total]=await env.DB.batch([
          env.DB.prepare('SELECT '+COLS+' FROM players'+where+' ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(...args,per,offset),
          env.DB.prepare('SELECT COUNT(*) AS n FROM players'+where).bind(...args)
        ]);
        const list=(rows.results||[]).map(p=>({...p,
          banned:p.is_banned===1&&(p.banned_until===null||p.banned_until>now),
          muted:p.is_muted===1&&(p.muted_until===null||p.muted_until>now)}));
        return apiJson({players:list,page,per,total:(total.results&&total.results[0]&&total.results[0].n)||0},200);
      }catch(e){console.error('[moderation] list failed',e);return apiJson({error:'Could not list players'},500)}
    }
    if(req.method=='GET'&&seg.length==3){
      const auth=/^Bearer\s+(.+)$/i.exec(req.headers.get('Authorization')||''),uid=auth?await verify(auth[1],env):null;
      if(!uid)return apiJson({error:'Sign in first'},401);
      let target;try{target=decodeURIComponent(seg[2])}catch(e){return apiJson({error:'Invalid player name'},400)}
      try{
        const me=await env.DB.prepare('SELECT rank FROM players WHERE firebase_uid = ?').bind(uid).first();
        if(!me||!STAFF.has(me.rank))return apiJson({error:'Not allowed'},403);
        const p=await env.DB.prepare('SELECT '+COLS+' FROM players WHERE username = ? COLLATE NOCASE').bind(target).first();
        if(!p)return apiJson({error:'No such player'},404);
        return apiJson({id:p.firebase_uid,username:p.username,rank:p.rank||'player',
          banned:p.is_banned===1&&(p.banned_until===null||p.banned_until>now),
          muted:p.is_muted===1&&(p.muted_until===null||p.muted_until>now)},200);
      }catch(e){console.error('[moderation] player lookup failed',e);return apiJson({error:'Could not look up player'},500)}
    }
    if(req.method=='POST'&&seg.length==4){
      const auth=/^Bearer\s+(.+)$/i.exec(req.headers.get('Authorization')||''),uid=auth?await verify(auth[1],env):null;
      if(!uid)return apiJson({error:'Sign in first'},401);
      const action=seg[3];
      if(!['ban','unban','mute','unmute','rank'].includes(action))return apiJson({error:'Unknown action'},404);
      const len=Number(req.headers.get('Content-Length')||0);if(len>1024)return apiJson({error:'Request is too large'},413);
      let raw,body;
      try{raw=await req.text();if(raw.length>1024)return apiJson({error:'Request is too large'},413);body=raw?JSON.parse(raw):{}}
      catch(e){return apiJson({error:'Invalid JSON body'},400)}
      if(!body||typeof body!='object'||Array.isArray(body))return apiJson({error:'Expected a JSON object'},400);
      let target;try{target=decodeURIComponent(seg[2])}catch(e){return apiJson({error:'Invalid player name'},400)}
      const reason=typeof body.reason=='string'?body.reason.replace(/[\u0000-\u001f]/g,'').trim().slice(0,200)||null:null;
      let requestedUntil=null;
      if(body.until!==undefined&&body.until!==null){
        if(!Number.isSafeInteger(body.until)||body.until<=now)return apiJson({error:'Expiration must be a future timestamp in milliseconds'},400);
        requestedUntil=body.until;
      }
      try{
        const me=await env.DB.prepare('SELECT rank FROM players WHERE firebase_uid = ?').bind(uid).first();
        if(!me||!STAFF.has(me.rank))return apiJson({error:'Not allowed'},403);
        const t=await env.DB.prepare('SELECT firebase_uid, username, rank FROM players WHERE firebase_uid = ? OR username = ? COLLATE NOCASE').bind(target,target).first();
        if(!t)return apiJson({error:'No such player'},404);
        if(t.firebase_uid===uid)return apiJson({error:'You cannot moderate yourself'},400);
        if(!canModerate(me.rank,t.rank))return apiJson({error:'Your rank cannot moderate this player'},403);
        let sql,args,until=null,oldRank=null,newRank=null;
        if(action=='rank'){
          const rank=String(body.rank||'');
          if(!RANKS.includes(rank))return apiJson({error:'Unknown rank'},400);
          if(me.rank=='mod')return apiJson({error:'Moderators cannot change ranks'},403);
          if(STAFF_LEVEL[rank]&&me.rank!='owner'&&STAFF_LEVEL[rank]>=(STAFF_LEVEL[me.rank]||0))
            return apiJson({error:'You cannot grant this rank'},403);
          oldRank=t.rank||'player';newRank=rank;
          sql='UPDATE players SET rank = ? WHERE firebase_uid = ?';args=[rank,t.firebase_uid];
        }else if(action=='ban'||action=='mute'){
          until=requestedUntil;
          const col=action=='ban'?'is_banned':'is_muted',rc=action=='ban'?'ban_reason':'mute_reason',uc=action=='ban'?'banned_until':'muted_until';
          sql=`UPDATE players SET ${col} = 1, ${rc} = ?, ${uc} = ? WHERE firebase_uid = ?`;args=[reason,until,t.firebase_uid];
        }else{
          const col=action=='unban'?'is_banned':'is_muted',rc=action=='unban'?'ban_reason':'mute_reason',uc=action=='unban'?'banned_until':'muted_until';
          sql=`UPDATE players SET ${col} = 0, ${rc} = NULL, ${uc} = NULL WHERE firebase_uid = ?`;args=[t.firebase_uid];
        }
        await env.DB.batch([
          env.DB.prepare(sql).bind(...args),
          env.DB.prepare('INSERT INTO moderation_log (id, player_uid, action, reason, actor_uid, expires_at, old_rank, new_rank, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .bind(crypto.randomUUID(),t.firebase_uid,action,reason,uid,until,oldRank,newRank,now)
        ]);
        let live={updated:0,failed:0};
        if(action!='unban'){
          const q=new URLSearchParams({uid:t.firebase_uid});
          if(action=='ban')q.set('ban','1');
          else if(action=='mute'){q.set('mute','1');if(until!==null)q.set('until',String(until))}
          else if(action=='unmute')q.set('mute','0');
          else if(action=='rank')q.set('rank',String(body.rank));
          live=await pushMod(env,q);
        }
        return apiJson({ok:true,action,player:t.username,live},200);
      }catch(e){console.error('[moderation] action failed',e);return apiJson({error:'Moderation action failed'},500)}
    }
    return apiJson({error:'Not found'},404);
  }
  if(u.pathname=='/ws'){
    const lobby=(u.searchParams.get('lobby')||'').slice(0,32);
    if(req.headers.get('Upgrade')!='websocket')return new Response('WebSocket upgrade required',{status:426,headers:CORS});
    if(!lobby)return new Response('Lobby is required',{status:400,headers:CORS});
    const mode=u.searchParams.get('mode')=='peace'?'peace':'open';
    return env.LOBBY.get(env.LOBBY.idFromName(mode+':'+lobby)).fetch(req)}
  return env.ASSETS.fetch(req)}};

// Keeps a list of lobbies that currently have players (in memory; lobbies re-report every 60s).
export class Registry{
  constructor(){this.m=new Map()}
  async fetch(req){const u=new URL(req.url),now=Date.now();
    if(u.pathname=='/report'){const j=await req.json(),k=j.mode+':'+j.name;if(j.count>0)this.m.set(k,{name:j.name,mode:j.mode,count:j.count,t:now});else this.m.delete(k);return new Response('ok')}
    if(u.pathname=='/names'){const out=[];for(const[k,v]of this.m){if(now-v.t>150000){this.m.delete(k);continue}out.push(k)}return Response.json({names:out})}
    const mode=u.searchParams.get('mode'),L=[];
    for(const[k,v]of this.m){if(now-v.t>150000){this.m.delete(k);continue}if(v.mode==mode)L.push({name:v.name,count:v.count})}
    return Response.json({max:MAX,lobbies:L})}}

/* ===== generated from index.html (block kinds, hardness, tools, recipes, food, weapons) - regenerate when those change ===== */
const GD={"kinds":{"1":"cube","2":"cube","3":"cube","4":"cube","5":"cube","6":"cube","7":"cube","8":"leaf","9":"plant","10":"plant","11":"plant","12":"cube","13":"cube","14":"liquid","15":"item","16":"item","17":"cube","18":"cube","19":"leaf","20":"plant","29":"cube","30":"cube","31":"item","32":"item","33":"item","34":"item","35":"item","36":"item","37":"cube","38":"cube","39":"item","40":"item","41":"item","42":"item","43":"item","44":"cube","45":"cube","46":"leaf","47":"cube","48":"item","49":"item","50":"cube","51":"ladder","52":"trap","53":"trap","54":"plant","55":"cube","56":"item","57":"cube","58":"cube","59":"cube","68":"plant","69":"item","70":"plant","71":"plant","72":"plant","73":"plant","74":"plant","75":"plant","76":"plant","77":"plant","78":"plant","79":"plant","80":"plant","83":"plant","84":"plant","85":"item","86":"item","87":"item","88":"lava","89":"item","90":"cube","91":"cube","92":"cube","93":"leaf","94":"cube","95":"cube","96":"cube","97":"cube","98":"leaf","99":"leaf","100":"item","101":"item","102":"item","103":"item","104":"item","105":"item","106":"item","107":"trap","108":"trap","109":"trap","110":"trap","111":"trap","112":"trap","113":"ladder","114":"ladder","124":"cube","125":"cube","126":"cube","127":"cube","128":"cube","129":"cube","130":"cube","131":"cube","132":"cube","133":"cube","134":"cube","135":"cube","136":"cube","137":"cube","138":"cube","139":"cube","140":"cube","141":"cube","142":"cube","143":"cube","144":"cube","145":"cube","146":"cube","147":"cube","148":"cube","149":"cube","150":"cube","151":"cube","152":"cube","153":"cube","154":"cube","155":"cube","156":"cube","157":"cube","158":"cube","159":"cube","160":"cube","161":"cube","115":"ladder","162":"plant","163":"item","164":"item","165":"item","166":"item","167":"item","168":"item","169":"item","170":"item","171":"item","172":"item","60":"door","61":"door","62":"door","63":"door","64":"door","65":"door","66":"door","67":"door","116":"door","117":"door","118":"door","119":"door","120":"door","121":"door","122":"door","123":"door","173":"item","174":"item","175":"item","176":"item","177":"item","178":"item","179":"item","180":"item","181":"item","182":"item","183":"item","184":"item","185":"item","186":"item","187":"item","188":"item"},"HD":{"1":0.6,"2":0.5,"3":1.5,"4":1.5,"5":6,"6":2,"7":2,"8":0.2,"12":0.5,"13":0.3,"17":2,"18":2,"19":0.2,"29":2.5,"30":3.5,"37":2,"38":2.5,"44":3.5,"45":2,"46":0.3,"47":2.5,"50":0.5,"51":0.4,"52":2,"53":2,"55":3,"57":4,"58":4,"59":4,"60":3,"61":3,"62":3,"63":3,"64":3,"65":3,"66":3,"67":3,"90":1.5,"91":2,"92":2,"93":0.2,"94":5,"95":3,"96":2,"97":2,"98":0.2,"99":0.2,"107":2,"108":2,"109":2,"110":2,"111":2,"112":2,"113":0.4,"114":0.4,"115":0.4,"116":3,"117":3,"118":3,"119":3,"120":3,"121":3,"122":3,"123":3,"124":0.4,"125":1.5,"126":4,"127":12,"128":0.8,"129":0.8,"130":0.8,"131":0.8,"132":0.8,"133":0.8,"134":0.8,"135":0.8,"136":0.8,"137":0.8,"138":0.8,"139":0.8,"140":0.8,"141":0.8,"142":0.8,"143":0.8,"144":1.8,"145":1.8,"146":1.8,"147":1.8,"148":1.8,"149":1.8,"150":1.8,"151":1.8,"152":1.8,"153":1.8,"154":1.8,"155":1.8,"156":1.8,"157":1.8,"158":1.8,"159":1.8,"160":0.6,"161":1.5},"TL":{"1":"s","2":"s","3":"p","4":"p","5":"p","6":"a","7":"a","8":"h","12":"s","13":"s","17":"a","18":"a","19":"h","29":"a","30":"p","37":"p","38":"p","44":"p","45":"p","47":"a","50":"p","51":"a","52":"a","53":"a","55":"p","57":"p","58":"p","59":"p","60":"a","61":"a","62":"a","63":"a","64":"a","65":"a","66":"a","67":"a","90":"a","91":"a","92":"a","93":"h","94":"p","95":"p","96":"a","97":"a","98":"h","99":"h","107":"a","108":"a","109":"a","110":"a","111":"a","112":"a","113":"a","114":"a","115":"a","116":"a","117":"a","118":"a","119":"a","120":"a","121":"a","122":"a","123":"a","124":"a","125":"p","126":"p","127":"p","128":"h","129":"h","130":"h","131":"h","132":"h","133":"h","134":"h","135":"h","136":"h","137":"h","138":"h","139":"h","140":"h","141":"h","142":"h","143":"h","144":"p","145":"p","146":"p","147":"p","148":"p","149":"p","150":"p","151":"p","152":"p","153":"p","154":"p","155":"p","156":"p","157":"p","158":"p","159":"p","160":"s","161":"p"},"TOOLS":{"31":["p",2.5],"32":["a",2.5],"33":["s",2.5],"34":["p",4],"35":["a",4],"36":["s",4],"41":["p",6],"42":["s",6],"43":["a",6],"85":["p",7],"86":["a",7],"87":["s",7],"101":["p",8],"102":["a",8],"103":["s",8],"104":["h",5]},"RECIPES":[{"r":[["P",2]],"o":[166,1],"t":1},{"r":[["S",2],["P",1]],"o":[167,1],"t":1},{"r":[[40,2],["P",1]],"o":[168,1],"t":1},{"r":[[56,2],["P",1]],"o":[169,1],"t":1},{"r":[[100,2],["P",1]],"o":[170,1],"t":1},{"r":[["P",3],[69,3]],"o":[171,1],"t":1},{"r":[[40,1],["P",1]],"o":[172,4],"t":1},{"r":[[39,1],["P",1]],"o":[162,4]},{"r":[[6,1]],"o":[7,4]},{"r":[[17,1]],"o":[18,4]},{"r":[["P",4]],"o":[29,1]},{"r":[["S",8]],"o":[30,1],"t":1},{"r":[["P",4]],"o":[31,1],"t":1},{"r":[["P",4]],"o":[32,1],"t":1},{"r":[["P",2]],"o":[33,1],"t":1},{"r":[["S",3],["P",1]],"o":[34,1],"t":1},{"r":[["S",3],["P",1]],"o":[35,1],"t":1},{"r":[["S",1],["P",1]],"o":[36,1],"t":1},{"r":[[40,3],["P",1]],"o":[41,1],"t":1},{"r":[[40,1],["P",1]],"o":[42,1],"t":1},{"r":[[40,3],["P",1]],"o":[43,1],"t":1},{"r":[["P",8]],"o":[47,1],"t":1},{"r":[[7,6]],"o":[48,1],"t":1},{"r":[[18,6]],"o":[49,1],"t":1},{"r":[["P",6]],"o":[52,2],"t":1},{"r":[["P",7]],"o":[51,3],"t":1},{"r":[[40,9]],"o":[57,1]},{"r":[[57,1]],"o":[40,9]},{"r":[[56,9]],"o":[58,1]},{"r":[[58,1]],"o":[56,9]},{"r":[[39,9]],"o":[59,1]},{"r":[[59,1]],"o":[39,9]},{"r":[[56,3],["P",1]],"o":[85,1],"t":1},{"r":[[56,3],["P",1]],"o":[86,1],"t":1},{"r":[[56,1],["P",1]],"o":[87,1],"t":1},{"r":[[91,1]],"o":[92,4]},{"r":[[96,1]],"o":[97,4]},{"r":[["P",6],[69,3]],"o":[90,1],"t":1},{"r":[[92,6]],"o":[105,1],"t":1},{"r":[[97,6]],"o":[106,1],"t":1},{"r":[[18,6]],"o":[107,2],"t":1},{"r":[[92,6]],"o":[109,2],"t":1},{"r":[[97,6]],"o":[111,2],"t":1},{"r":[[18,7]],"o":[113,3],"t":1},{"r":[[92,7]],"o":[114,3],"t":1},{"r":[[97,7]],"o":[115,3],"t":1},{"r":[[100,9]],"o":[94,1]},{"r":[[94,1]],"o":[100,9]},{"r":[[100,3],["P",1]],"o":[101,1],"t":1},{"r":[[100,3],["P",1]],"o":[102,1],"t":1},{"r":[[100,1],["P",1]],"o":[103,1],"t":1},{"r":[[40,2]],"o":[104,1],"t":1},{"r":[[127,4],[100,1]],"o":[126,1],"t":1},{"r":[["P",5]],"o":[173,1],"t":1},{"r":[["P",8]],"o":[174,1],"t":1},{"r":[["P",7]],"o":[175,1],"t":1},{"r":[["P",4]],"o":[176,1],"t":1},{"r":[[40,5]],"o":[177,1],"t":1},{"r":[[40,8]],"o":[178,1],"t":1},{"r":[[40,7]],"o":[179,1],"t":1},{"r":[[40,4]],"o":[180,1],"t":1},{"r":[[56,5]],"o":[181,1],"t":1},{"r":[[56,8]],"o":[182,1],"t":1},{"r":[[56,7]],"o":[183,1],"t":1},{"r":[[56,4]],"o":[184,1],"t":1},{"r":[[100,5]],"o":[185,1],"t":1},{"r":[[100,8]],"o":[186,1],"t":1},{"r":[[100,7]],"o":[187,1],"t":1},{"r":[[100,4]],"o":[188,1],"t":1}],"GRP":{"P":[7,18,92,97],"S":[3,4,45]},"FOOD":{"163":{"hp":13,"hg":26},"164":{"hp":6,"hg":13},"165":{"hp":27,"hg":43}},"SWORD":{"166":14,"167":18,"168":22,"169":26,"170":30},"FIST":5,"FUEL":{"6":20,"7":5,"8":2,"17":20,"18":5,"19":2,"39":40,"91":20,"92":5,"93":2,"96":20,"97":5,"98":2,"99":2},"SMELT":{"12":46,"38":40,"45":3,"55":56,"164":165},"TOPOF":{"79":80,"81":82,"83":84},"UPPER":{"80":79,"82":81,"84":83},"ARMOR_RECIPES":[{"r":[["P",5]],"o":[173,1],"t":1},{"r":[["P",8]],"o":[174,1],"t":1},{"r":[["P",7]],"o":[175,1],"t":1},{"r":[["P",4]],"o":[176,1],"t":1},{"r":[[40,5]],"o":[177,1],"t":1},{"r":[[40,8]],"o":[178,1],"t":1},{"r":[[40,7]],"o":[179,1],"t":1},{"r":[[40,4]],"o":[180,1],"t":1},{"r":[[56,5]],"o":[181,1],"t":1},{"r":[[56,8]],"o":[182,1],"t":1},{"r":[[56,7]],"o":[183,1],"t":1},{"r":[[56,4]],"o":[184,1],"t":1},{"r":[[100,5]],"o":[185,1],"t":1},{"r":[[100,8]],"o":[186,1],"t":1},{"r":[[100,7]],"o":[187,1],"t":1},{"r":[[100,4]],"o":[188,1],"t":1}]};
/* ===== terrain generator: identical to the client, so the server knows which block is really there ===== */
function makeGen(){const BL=new Proxy({},{get:(o,k)=>({k:GD.kinds[k]||"cube"})}),FLW=[10,11,68,70,71,72,73,74,75,76,77,78,79,83],TOPOF=GD.TOPOF;
const LMIN=3,LMAX=7;
const PC=new Map();
function poolOK(cx,cz,R,px,pz){const k=cx+','+cz;let v=PC.get(k);if(v!==undefined)return v;v=true;
 for(const[ox,oz]of[[0,0],[R*.7,0],[-R*.7,0],[0,R*.7],[0,-R*.7],[R*1.8,0],[-R*1.8,0],[0,R*1.8],[0,-R*1.8]]){const x=Math.floor(px+ox),z=Math.floor(pz+oz),h=H(x,z);for(let y=h-3;y>=h-24&&v;y-=3)if(cave(x,y,z))v=false;if(!v)break}
 PC.set(k,v);return v}
function lavaInfo(wx,wz,bd){if(bd!=0&&bd!=3)return 0;const cx=Math.floor(wx/48),cz=Math.floor(wz/48);if(h2(cx,cz,131)>(bd==3?.06:.03))return 0;
 const R=LMIN+h2(cx,cz,134)*(LMAX-LMIN),px=cx*48+10+h2(cx,cz,132)*28,pz=cz*48+10+h2(cx,cz,133)*28,dx=wx-px,dz=wz-pz,d=Math.hypot(dx,dz)+(vn(wx/4,wz/4,135)-.5)*2;
 if(d>=R+1.8||!poolOK(cx,cz,R,px,pz))return 0;return d<R?1:2}
const lavaCol=(wx,wz,bd)=>lavaInfo(wx,wz,bd)>0;
const rimB=(x,y,z)=>{const r=h2(x+y*7,z+y*13,52);return r<.4?3:r<.7?45:125};
const MC=new Map();
function mouthOf(cx,cz){const k=cx+','+cz;if(MC.has(k))return MC.get(k);let m=null;
 if(h2(cx,cz,141)<.6){const x=cx*56+8+Math.floor(h2(cx,cz,142)*40),z=cz*56+8+Math.floor(h2(cx,cz,143)*40),h=H(x,z);
  if(h>WL+3&&h<WL+26){let best=0,bd=null;for(const[a,b]of[[1,0],[-1,0],[0,1],[0,-1]]){const r=H(x+a*10,z+b*10)-h;if(r>best){best=r;bd=[a,b]}}
   if(best>=10)m={x,z,y:h,dx:bd[0],dz:bd[1],len:56+Math.floor(h2(cx,cz,144)*34),r:3+h2(cx,cz,145)*.7}}}
 MC.set(k,m);return m}
function flw(wx,wz,bd){if(lavaCol(wx,wz,bd))return 0;const r=h2(wx,wz,5),pl=bd==0||bd==8,f=vn(wx/9,wz/9,7)>.6?(pl?.04:.015):(pl?.008:.003);return r<.14?9:r<.14+f?FLW[(h2(wz,wx,6)*FLW.length)|0]:((bd==1||bd==6||bd==7)&&r>.985?54:0)}
const BIO_CHERRY=.62,BIO_BIRCH=.38,BIO_AUTUMN=.59,OFF=50,WL=85,W0=35,BN=['Plains','Forest','Snowy','Desert','Pine','GrassField','Birch','Autumn','Cherry'];
let SEEDX=0;
const h2=(x,z,s)=>{let n=Math.imul(x,374761393)^Math.imul(z,668265263)^Math.imul(s,1274126177);if(SEEDX){n=Math.imul(n^SEEDX,2246822519);n^=n>>>15}n=Math.imul(n^n>>>13,1274126177);return((n^n>>>16)>>>0)/4294967296};
/* value noise with a small direct-mapped cache of lattice corners (neighbouring samples almost always fall in the same cell) - same results as before, far fewer hashes */
const VCI=new Int32Array(512),VCJ=new Int32Array(512),VCS=new Int32Array(512),VCK=new Uint8Array(512),VCV=new Float64Array(2048);
const vn=(x,z,s)=>{const i=Math.floor(x),j=Math.floor(z),a=x-i,b=z-j,u=a*a*(3-2*a),v=b*b*(3-2*b),q=s&511,o=q*4;
 if(!VCK[q]||VCI[q]!=i||VCJ[q]!=j||VCS[q]!=s){VCK[q]=1;VCI[q]=i;VCJ[q]=j;VCS[q]=s;VCV[o]=h2(i,j,s);VCV[o+1]=h2(i+1,j,s);VCV[o+2]=h2(i,j+1,s);VCV[o+3]=h2(i+1,j+1,s)}
 return VCV[o]+(VCV[o+1]-VCV[o])*u+((VCV[o+2]+(VCV[o+3]-VCV[o+2])*u)-(VCV[o]+(VCV[o+1]-VCV[o])*u))*v};
const fbm=(x,z,s)=>{let v=0,a=.5,n=0;for(let o=0;o<4;o++){v+=a*vn(x,z,s+o*17);n+=a;x*=2;z*=2;a/=2}return v/n};
const sm=(a,b,x)=>{x=Math.max(0,Math.min(1,(x-a)/(b-a)));return x*x*(3-2*x)};
const hh3=(x,y,z,s)=>h2(x+Math.imul(y,1619),z+Math.imul(y,31337),s),lp=(p,q,t)=>p+(q-p)*t;
const vn3=(x,y,z,s)=>{const i=Math.floor(x),j=Math.floor(y),k=Math.floor(z),a=x-i,b=y-j,c=z-k,u=a*a*(3-2*a),v=b*b*(3-2*b),w=c*c*(3-2*c);
 return lp(lp(lp(hh3(i,j,k,s),hh3(i+1,j,k,s),u),lp(hh3(i,j+1,k,s),hh3(i+1,j+1,k,s),u),v),lp(lp(hh3(i,j,k+1,s),hh3(i+1,j,k+1,s),u),lp(hh3(i,j+1,k+1,s),hh3(i+1,j+1,k+1,s),u),v),w)};
const CMAX=112;
const cave=(x,y,z)=>{if(y>CMAX)return false;const g=Math.min(1,Math.max(0,(CMAX-y)/(CMAX-8))),f=Math.min(1,(CMAX-y)/14),t=(.044+.045*g)*f*.55;return(Math.abs(vn3(x/42,y/38,z/42,201)-.5)<t&&Math.abs(vn3(x/42+31,y/38,z/42-17,202)-.5)<t)||vn3(x/46,y/26,z/46,203)>.95-.05*g+(1-f)*.2};
function mkField(ox,oy,oz,sx,sy,sz,offx,offz,sd){
 const i0=Math.floor(ox/sx+offx),NI=Math.floor((ox+31)/sx+offx)+2-i0,j0=Math.floor(oy/sy),NJ=Math.floor((oy+31)/sy)+2-j0,k0=Math.floor(oz/sz+offz),NK=Math.floor((oz+31)/sz+offz)+2-k0,G=new Float64Array(NI*NJ*NK);
 for(let jj=0;jj<NJ;jj++)for(let kk=0;kk<NK;kk++)for(let ii=0;ii<NI;ii++)G[(jj*NK+kk)*NI+ii]=hh3(i0+ii,j0+jj,k0+kk,sd);
 return(x,y,z)=>{const fx=x/sx+offx,fy=y/sy,fz=z/sz+offz,i=Math.floor(fx),j=Math.floor(fy),k=Math.floor(fz),a=fx-i,b=fy-j,c=fz-k,u=a*a*(3-2*a),v=b*b*(3-2*b),w=c*c*(3-2*c),
  o=((j-j0)*NK+(k-k0))*NI+(i-i0),o2=o+NI*NK,o3=o+NI,o4=o2+NI;
  return lp(lp(lp(G[o],G[o+1],u),lp(G[o2],G[o2+1],u),v),lp(lp(G[o3],G[o3+1],u),lp(G[o4],G[o4+1],u),v),w)}}
function mkCave(ox,oy,oz){const fa=mkField(ox,oy,oz,42,38,42,0,0,201),fb=mkField(ox,oy,oz,42,38,42,31,-17,202),fc=mkField(ox,oy,oz,46,26,46,0,0,203);
 return(x,y,z)=>{if(y>CMAX)return false;const g=Math.min(1,Math.max(0,(CMAX-y)/(CMAX-8))),f=Math.min(1,(CMAX-y)/14),t=(.044+.045*g)*f*.55;return(Math.abs(fa(x,y,z)-.5)<t&&Math.abs(fb(x,y,z)-.5)<t)||fc(x,y,z)>.95-.05*g+(1-f)*.2}}
let LB=0;
const wq=(x,z,s)=>vn(x/210,z/210,s)*.7+vn(x/105,z/105,s+100)*.3;
const H=(x,z)=>{
 const c=fbm(x/260,z/260,1)-.5,m=fbm(x/70,z/70,2),r=1-Math.abs(2*fbm(x/150,z/150,3)-1),
  qx=x+(wq(x,z,81)-.5)*120+(vn(x/22,z/22,83)-.5)*14+(vn(x/9,z/9,85)-.5)*5,qz=z+(wq(x,z,82)-.5)*120+(vn(x/22,z/22,84)-.5)*14+(vn(x/9,z/9,86)-.5)*5,
  tp=((vn(qx/500,qz/500,21)*.8+vn(qx/250,qz/250,38)*.2)-.5)*2.0,wt=(fbm(qx/300,qz/300,31)-.5)*2.6,fv=fbm(qx/250,qz/250,111),
  ds=sm(.14,.22,tp),sw=sm(-.44,-.54,tp),k=sm(.12,-.3,wt)*(1-ds)*(1-sw),
  mt=Math.max(0,Math.min(1,(c+.02)*8))*r**6*34;
 let h=34+4*k+c*(100-40*k)+m*(14-4*k)+mt;
 h+=sw*((fbm(x/90,z/90,71)-.5)*60+10)+(vn(x/6,z/6,91)-.5)*8+(vn(x/16,z/16,92)-.5)*10+(fbm(x/45,z/45,93)-.5)*16+(fbm(x/28,z/28,94)-.5)*14;
 h+=(44+c*12+m*3+(fbm(x/90,z/90,61)-.5)*12+(1-Math.abs(2*fbm((x*.8+z*.6)/50,(z*.8-x*.6)/20,64)-1))**2*3+(vn(x/12,z/12,62)-.5)-h)*ds;
 h+=(42+c*14+m*4+(fbm(x/80,z/80,112)-.5)*12-h)*sm(.56,.64,fv)*(1-ds)*(1-sw);
 if(h<W0+12){h=W0+12-(W0+12-h)*.45;h=Math.max(h,W0+4)}
 let rq=0;{const rv=Math.abs(2*(vn(qx/260+5,qz/260,51)*.8+vn(qx/130,qz/130,52)*.2)-1),ln=fbm(x/70,z/70,41),
  q=sm(.07*(.55+.9*vn(qx/70,qz/70,153)),0,rv+(vn(x/5,z/5,154)-.5)*.025)*(1-sm(W0+8,W0+22,h))*(1-ds),tg=W0-1-vn(qx/45,qz/45,155)*3;rq=q;if(h>tg)h-=(h-tg)*q;h+=(vn(x/3,z/3,156)-.5)*10*q*(1-q)}
 
 LB=tp<-.52?2:tp>.26?3:tp<-.18&&wt>-.1?4:fv>.6?5:wt>.12?1:0;
 if(LB<2){const bv=fbm(qx/210,qz/210,411),av=fbm(qx/210,qz/210,431);LB=bv>BIO_CHERRY?8:bv<BIO_BIRCH?6:av>BIO_AUTUMN?7:LB}
 return Math.min(118,Math.floor(h))+OFF};
const cols=new Map(),chunks=new Map();
function* colG(cx,cz){const c={h:new Int16Array(1024),b:new Uint8Array(1024)};
 for(let z=0;z<32;z++){for(let x=0;x<32;x++){c.h[z*32+x]=H(cx*32+x,cz*32+z);c.b[z*32+x]=LB}if((z&3)==3)yield}
 c.mn=Math.min(...c.h);cols.set(cx+','+cz,c);return c}
const COLG=new Map(),GEN=new Map();
function colH(cx,cz){const k=cx+','+cz;let c=cols.get(k);if(!c){let g=COLG.get(k);if(!g)g=colG(cx,cz);let r;do{r=g.next()}while(!r.done);COLG.delete(k);c=r.value}return c}
function* genG(cx,cy,cz){
 const d=new Uint8Array(32768),ox=cx*32,oy=cy*32,oz=cz*32,{h:hs,b:bs}=colH(cx,cz);let cvf=null;
 for(let z=0;z<32;z++){if((z&1)==1)yield;for(let x=0;x<32;x++){
  const i=z*32+x,h=hs[i],bd=bs[i],wx=ox+x,wz=oz+z,sn=bd==2,peak=h>80+OFF,hi=h>70+OFF,sand=(bd==3||h<=WL+1)&&!sn,lc=h>WL+2&&h<WL+28?lavaInfo(wx,wz,bd):0,lav=lc==1,rim=lc==2;
  const top=peak||(sn&&h>WL)?13:sand?12:sn?2:hi?3:1,under=peak?3:sand?12:sn?(hi?3:2):hi?3:2,cm=h>WL+2&&vn(wx/26,wz/26,99)>.8?h:h-3;
  const cac=bd==3&&top==12&&h>WL+1&&!lc&&h2(wx,wz,41)<.003&&h2(wx+1,wz,41)>=.003&&h2(wx-1,wz,41)>=.003&&h2(wx,wz+1,41)>=.003&&h2(wx,wz-1,41)>=.003&&!(cm==h&&cave(wx,h,wz))?1+((h2(wx,wz,42)*3)|0):0;
  for(let y=0;y<32;y++){const wy=oy+y;let b=0;
   if(wy<=h){if(wy==0||(wy==1&&h2(wx,wz,4)<.5))b=5;else if(wy==h)b=lav?88:rim?rimB(wx,wy,wz):top;else if(lav&&wy==h-1)b=88;else if(rim&&wy>h-3)b=rimB(wx,wy,wz);else if(wy>h-4)b=under;else{b=3;const o=h2(wx+wy*131,wz+wy*17,301);if(o<.014)b=37;else if(o>.9995&&wy<45)b=95;else if(o>.9985&&wy<80)b=55;else if(o>.9955&&wy<98)b=38}if(wy>4&&wy<=cm&&(cvf||(cvf=mkCave(ox,oy,oz)))(wx,wy,wz))b=wy<=14?88:0}
   else if(cac&&wy<=h+cac)b=124;
   else if(wy<=WL)b=sn&&wy==WL?50:14;
   else if(wy==h+1&&top==13&&sn&&!peak&&h2(wx,wz,15)<.03&&!(cm==h&&cave(wx,h,wz)))b=20;
   else if(wy==h+1&&top==1&&!(cm==h&&cave(wx,h,wz)))b=flw(wx,wz,bd);
   else if(wy==h+2&&top==1&&!(cm==h&&cave(wx,h,wz))&&TOPOF[flw(wx,wz,bd)])b=TOPOF[flw(wx,wz,bd)];
   d[(y*32+z)*32+x]=b}}}
 const S=(x,y,z,b,ow)=>{const lx=x-ox,ly=y-oy,lz=z-oz;if(lx<0||lx>31||ly<0||ly>31||lz<0||lz>31)return;const i=(ly*32+lz)*32+lx;if(ow||!d[i]||BL[d[i]].k=='plant')d[i]=b};
 for(let tz=oz-3;tz<oz+35;tz++){if(((tz-oz)&7)==5)yield;for(let tx=ox-3;tx<ox+35;tx++){
  const v=h2(tx,tz,11);if(v>.025)continue;
  let near=0;for(let a=-2;a<=2&&!near;a++)for(let b=-2;b<=2;b++)if((a||b)&&h2(tx+a,tz+b,11)<v){near=1;break}
  if(near)continue;
  const th=H(tx,tz),bd=LB;if(bd==3||th<=WL+1||th>68+OFF||lavaCol(tx,tz,bd)||h2(tx,tz,14)>[.12,1,.25,0,1,.04,1,1,.6][bd]||(th>WL+2&&vn(tx/26,tz/26,99)>.74&&cave(tx,th,tz)))continue;
  if(bd==2||bd==4){const hh=6+(h2(tx,tz,12)*4|0),pt=th+hh;
   for(let y=th+3;y<=pt+1;y++){const d0=pt+1-y,r=Math.min(3,(d0+1)>>1);for(let dx=-r;dx<=r;dx++)for(let dz=-r;dz<=r;dz++){if(r>1&&Math.abs(dx)==r&&Math.abs(dz)==r)continue;S(tx+dx,y,tz+dz,19)}}
   for(let y=th+1;y<=pt;y++)S(tx,y,tz,17,1);continue}
  const top=th+(bd==6?5:4)+(h2(tx,tz,12)*3|0),wd=bd==6?96:bd==8?91:6,lf=bd==6?98:bd==7?(h2(tx,tz,16)<.2?8:99):bd==8?93:8;
  for(let dy=-2;dy<=1;dy++){const r=bd==8?(dy<0?3:2):dy<0?2:1;for(let dx=-r;dx<=r;dx++)for(let dz=-r;dz<=r;dz++){
   if(Math.abs(dx)==r&&Math.abs(dz)==r&&(dy>0||h2(tx+dx,tz+dz+dy*31,13)<.5))continue;S(tx+dx,top+dy,tz+dz,lf)}}
  for(let y=th+1;y<=top;y++)S(tx,y,tz,wd,1)}}
 for(let mz=Math.floor((oz-100)/56);mz<=Math.floor((oz+132)/56);mz++)for(let mx=Math.floor((ox-100)/56);mx<=Math.floor((ox+132)/56);mx++){const m=mouthOf(mx,mz);if(!m)continue;
  for(let t=0;t<m.len;t++){const r=m.r*(t<8?1+.2*(8-t)/8:1),px=m.x+m.dx*t,py=m.y+.9+r/1.1402-t*.24,pz=m.z+m.dz*t;
   if(px+r<ox||px-r>ox+32||pz+r<oz||pz-r>oz+32||py+r<oy||py-r>oy+32)continue;
   for(let X=Math.max(ox,Math.floor(px-r));X<=Math.min(ox+31,Math.ceil(px+r));X++)for(let Z=Math.max(oz,Math.floor(pz-r));Z<=Math.min(oz+31,Math.ceil(pz+r));Z++)for(let Y=Math.max(oy,Math.floor(py-r),5);Y<=Math.min(oy+31,Math.ceil(py+r));Y++)
    if((X-px)**2+(Y-py)**2*1.3+(Z-pz)**2<=r*r){const i=((Y-oy)*32+(Z-oz))*32+(X-ox);if(d[i]&&d[i]!=5&&d[i]!=14&&d[i]!=88)d[i]=0}}}
 return d}
function gen(cx,cy,cz){const g=genG(cx,cy,cz);let r;do{r=g.next()}while(!r.done);return r.value}
return{gen,height:H,setSeed(s){SEEDX=s?(Math.imul(s,0x9E3779B1)|0)||1:0;VCK.fill(0);COLG.clear();GEN.clear();cols.clear();chunks.clear();MC.clear();PC.clear()},trim(){if(cols.size>1500)cols.clear();if(MC.size>5000)MC.clear();if(PC.size>5000)PC.clear();if(COLG.size>200)COLG.clear()}}}
// ===================== game rules (server side) =====================
// The server is authoritative for everything that matters in survival ("peace") lobbies:
//  - blocks are only removed through a request ("brk"); the server checks reach, claims, the real block (it runs the same terrain generator as the client),
//    the mining time for the held tool and decides the drops (a pickaxe is needed to get anything from stone / ores)
//  - placing consumes the item from the server's copy of the inventory, buckets / doors / plants are checked too
//  - the inventory is an "item ledger": the client still sends snapshots, but items can only appear from server granted loot, crafting / smelting
//    recipes, chest transfers or things the player put down earlier (dropped, furnace). Anything else is removed again and counted as a strike
//  - hits (PvP), eating, armor, damage, respawn, teleport requests, claimstones and skin changes are requests that are validated here
const BREACH=8,HITREACH=5.4,GRACE=6000,TLT={p:'stone',a:'wood',s:'dirt',h:'leaf'};
const KIND=id=>GD.kinds[id]||'cube';
const DOORW=[{item:48,base:60},{item:49,base:64},{item:105,base:116},{item:106,base:120}],DITEMBASE={};DOORW.forEach(d=>DITEMBASE[d.item]=d.base);
const DBASE=b=>{for(const d of DOORW)if(b>=d.base&&b<d.base+4)return d.base;return -1};
const TOPEN={52:53,107:108,109:110,111:112},TCL={};for(const k in TOPEN)TCL[TOPEN[k]]=+k;
const TOPOF=GD.TOPOF,UPPER=GD.UPPER;
const ARMOR={};[[173,[1,3,2,1]],[177,[2,6,5,2]],[181,[2,5,3,1]],[185,[3,8,6,3]]].forEach(([b,d])=>d.forEach((v,p)=>ARMOR[b+p]={p,d:v}));
const ARMOR_RECIPES=GD.ARMOR_RECIPES;
const zeroAr=()=>[0,0,0,0];
const okAr=a=>{if(!Array.isArray(a)||a.length!=4)return null;const r=[];for(let i=0;i<4;i++){const v=a[i];if(!v){r.push(0);continue}if(!Array.isArray(v)||!ARMOR[v[0]]||ARMOR[v[0]].p!=i||v[1]!==1)return null;r.push([v[0],1])}return r};
const tot=(inv,ar)=>{const t={};for(const s of inv)if(s)t[s[0]]=(t[s[0]]||0)+s[1];if(ar)for(const s of ar)if(s)t[s[0]]=(t[s[0]]||0)+s[1];return t};
const be32=(r,i)=>((r.charCodeAt(i)<<24)|(r.charCodeAt(i+1)<<16)|(r.charCodeAt(i+2)<<8)|r.charCodeAt(i+3))>>>0;
function pngOK(u){try{const h=u.slice(22,54);if(!/^[A-Za-z0-9+/]{32}$/.test(h))return false;const r=atob(h),sig=[137,80,78,71,13,10,26,10];for(let i=0;i<8;i++)if(r.charCodeAt(i)!==sig[i])return false;
  if(r.slice(12,16)!='IHDR')return false;const w=be32(r,16),h2=be32(r,20);return w>=16&&w<=1024&&(h2==w||h2*2==w)}catch(e){return false}}

// ---- data (defaults generated from index.html, overridden by items.json / blocks.json / recipes.json like in the client) ----
const clone=o=>JSON.parse(JSON.stringify(o));
function defaultData(){return{HD:clone(GD.HD),TL:clone(GD.TL),TOOLS:clone(GD.TOOLS),RECIPES:clone(GD.RECIPES),GRP:clone(GD.GRP),SMELT:clone(GD.SMELT),FUEL:clone(GD.FUEL),FOOD:clone(GD.FOOD),SWORD:clone(GD.SWORD),FIST:GD.FIST,DROPD:{},BTYPE:{},ISPD:{},IDATA:{},MS:{}}}
function applyData(D,items,blocks,recipes){const nm=(v,d)=>typeof v=='number'&&isFinite(v)?v:d,str=v=>typeof v=='string'?v:'',has=id=>GD.kinds[id]!==undefined;
  if(items&&Array.isArray(items.items))for(const e of items.items){const id=Math.floor(nm(e&&e.id,-1));if(!has(id))continue;D.IDATA[id]={toolType:str(e.toolType)};D.MS[id]=Math.max(1,Math.min(999,Math.floor(nm(e.maxStack,1))));
    if(e.breakSpeed&&typeof e.breakSpeed=='object'){const sp={};for(const k in e.breakSpeed)sp[k]=Math.max(0,nm(e.breakSpeed[k],1));D.ISPD[id]=sp}}
  if(blocks&&Array.isArray(blocks.blocks))for(const e of blocks.blocks){const id=Math.floor(nm(e&&e.id,-1));if(!has(id))continue;const h=nm(e.hardness,-1);if(h>=0)D.HD[id]=h;
    if(str(e.type))D.BTYPE[id]=str(e.type).toLowerCase();
    if('drops' in e){const d=e.drops;if(d===null)D.DROPD[id]=null;else if(d&&typeof d=='object'&&has(Math.floor(nm(d.id,-1))))D.DROPD[id]={id:Math.floor(nm(d.id,-1)),count:Math.max(1,Math.floor(nm(d.count,1))),tool:str(d.requiresTool)}}}
  if(recipes&&typeof recipes=='object'){
    if(recipes.groups&&typeof recipes.groups=='object')for(const g in recipes.groups){const o=recipes.groups[g],ids=Array.isArray(o&&o.ids)?o.ids.map(Number).filter(has):[];if(!ids.length)continue;D.GRP[g=='planks'?'P':g=='stone'?'S':g]=ids}
    if(Array.isArray(recipes.recipes)){const out=[];for(const r of recipes.recipes){try{const st=r.station=='crafting_table'?1:r.station=='hand'?0:-1,res=r.result,rid=Math.floor(nm(res&&res.id,-1));
        if(st<0||!has(rid)||!Array.isArray(r.ingredients)||!r.ingredients.length)throw 0;
        const ing=r.ingredients.map(g=>{const n=Math.floor(nm(g.count,0));if(n<1)throw 0;if(g.group!==undefined){const code=g.group=='planks'?'P':g.group=='stone'?'S':String(g.group);if(!D.GRP[code])throw 0;return[code,n]}const id=Math.floor(nm(g.id,-1));if(!has(id))throw 0;return[id,n]});
        const q={r:ing,o:[rid,Math.max(1,Math.floor(nm(res.count,1)))]};if(st)q.t=1;out.push(q)}catch(e){}}
      if(out.length){D.RECIPES.length=0;D.RECIPES.push(...out)}}
    const sm=recipes.smelting;if(sm&&typeof sm=='object'){
      if(Array.isArray(sm.recipes)){const o={};for(const r of sm.recipes){const i=Math.floor(nm(r&&r.input&&r.input.id,-1)),t=Math.floor(nm(r&&r.result&&r.result.id,-1));if(has(i)&&has(t))o[i]=t}if(Object.keys(o).length)D.SMELT=o}
      if(Array.isArray(sm.fuels)){const o={};for(const f of sm.fuels){const i=Math.floor(nm(f&&f.id,-1)),t=nm(f&&f.burnSeconds,0);if(has(i)&&t>0)o[i]=t}if(Object.keys(o).length)D.FUEL=o}}}
  for(const q of ARMOR_RECIPES)if(!D.RECIPES.some(r=>r.o[0]==q.o[0]))D.RECIPES.push(clone(q));
  return D}
let DCACHE={t:0,D:null};
async function getData(env,origin){const n=Date.now();if(DCACHE.D&&n-DCACHE.t<600000)return DCACHE.D;
  const get=async f=>{try{if(!env.ASSETS||!origin)return null;const r=await env.ASSETS.fetch(new Request(origin+'/'+f));if(!r.ok)return null;return await r.json()}catch(e){return null}};
  const D=defaultData();try{const[a,b,c]=await Promise.all([get('items.json'),get('blocks.json'),get('recipes.json')]);applyData(D,a,b,c)}catch(e){applyData(D,null,null,null)}
  DCACHE={t:n,D};return D}

const isPick=(D,id)=>!!id&&((D.TOOLS[id]&&D.TOOLS[id][0]=='p')||/pick/i.test((D.IDATA[id]&&D.IDATA[id].toolType)||''));
const toolMul=(D,b,tid)=>{if(!tid)return 1;const sp=D.ISPD[tid];if(sp){const k=D.BTYPE[b]||TLT[D.TL[b]]||(KIND(b)=='plant'?'plant':'normal'),n=sp.normal==null?1:sp.normal;return k=='normal'||k=='liquid'||k=='glass'?n:n*(sp[k]==null?1:sp[k])}const t=D.TOOLS[tid];return t&&t[0]==D.TL[b]?t[1]:1};
/* what a block gives when it is broken with tool `tid` (0 = bare hand) */
function lootFor(D,b,tid,rnd){let id,n=1;const dr=D.DROPD[b];
  if(dr!==undefined){if(!dr)return[];if(dr.tool&&!((tid&&D.IDATA[tid]&&D.IDATA[tid].toolType==dr.tool)||(dr.tool=='shears'&&tid==104)))return[];id=dr.id;n=dr.count}
  else{if((b==9&&tid!=104)||b==5)return[];id=b==37?39:b==95?100:b==44?30:b==3||b==4?45:b==68?69:TCL[b]||b}
  if(D.TL[b]=='p'&&!isPick(D,tid))return[]; // stone, ores, furnaces ...: nothing without a pickaxe
  const out=[[id,n]];if((b==8||b==99)&&rnd()<.25)out.push([163,1]);return out}
/* every block that goes away together with the one that was broken + everything it drops */
function breakPlan(D,W,x,y,z,tid,rnd){const b=W.get(x,y,z),rm=[[x,y,z]];let loot=[];
  if(b==8||b==99){loot=lootFor(D,b,tid,rnd)}
  const base=DBASE(b);
  if(base>=0){const lo=b%2==0?y:y-1;return{b,rm:[[x,lo,z],[x,lo+1,z]],loot:[[DOORW.find(d=>d.base==base).item,1]]}}
  if(UPPER[b]){rm.push([x,y-1,z]);return{b,rm,loot:lootFor(D,UPPER[b],tid,rnd)}}
  if(TOPOF[b]){rm.push([x,y+1,z]);return{b,rm,loot:lootFor(D,b,tid,rnd)}}
  if(!(b==8||b==99))loot=lootFor(D,b,tid,rnd);
  const u=W.get(x,y+1,z);if(u&&KIND(u)=='plant'){rm.push([x,y+1,z]);loot=loot.concat(lootFor(D,u,tid,rnd));if(TOPOF[u])rm.push([x,y+2,z])}
  return{b,rm,loot}}
const mergeLoot=l=>{const m={};for(const[id,n]of l)m[id]=(m[id]||0)+n;return Object.entries(m).map(([k,v])=>[+k,v])};

// ---- terrain access (generated blocks + player edits) ----
class World{constructor(seed,edits){this.g=makeGen();this.g.setSeed(seed);this.edits=edits;this.ch=new Map()}
  base(x,y,z){if(y<0||y>191)return 0;const k=(x>>5)+','+(y>>5)+','+(z>>5);let c=this.ch.get(k);if(!c){c=this.g.gen(x>>5,y>>5,z>>5);this.ch.set(k,c);if(this.ch.size>96)this.ch.delete(this.ch.keys().next().value);this.g.trim()}return c[((y&31)*32+(z&31))*32+(x&31)]}
  get(x,y,z){const e=this.edits[x+','+y+','+z];return e?e[0]:this.base(x,y,z)}}

export class Lobby{
  constructor(st,env){this.st=st;this.env=env;this.S=new Map();this.P=new Map();this.n=1;this.dirty=false;this.col=new Map();this.info=null;this.tps=new Map();this.D=null;this.mobOwner=0;this.mobs=new Map();this.drops=new Map();this.dropSeq=0;
    this.ready=st.blockConcurrencyWhile(async()=>{
      this.edits=(await st.storage.get('edits'))||{};this.chests=(await st.storage.get('chests'))||{};
      for(const k in this.edits)this.index(k);
      let seed=await st.storage.get('seed');
      if(seed===undefined){seed=Object.keys(this.edits).length?0:(crypto.getRandomValues(new Int32Array(1))[0]||1);await st.storage.put('seed',seed)} // old worlds (edits but no seed) keep the legacy seed 0
      this.seed=seed;this.W=new World(seed,this.edits);const savedSpawn=await st.storage.get('spawn');this.spawn=this.spawnCoords();
      if(!Array.isArray(savedSpawn)||savedSpawn[0]!==this.spawn[0]||savedSpawn[1]!==this.spawn[1])await st.storage.put('spawn',this.spawn);
      let lr=await st.storage.get('lastReset');if(lr===undefined){lr=Date.now();await st.storage.put('lastReset',lr)} // hidden: never sent to clients
      this.lastReset=lr;
      this.claims=new Map(Object.entries((await st.storage.get('claims'))||{}))});
    setInterval(()=>this.flush(),10000);setInterval(()=>this.report(),60000);setInterval(()=>this.tick(),1000)}
  surv(){return!!this.info&&this.info.mode=='peace'}
  spawnCoords(){let x=0;while(this.W.g.height(x,0)<=WL+1&&x<600)x+=4;return[x,0]}
  spawnPosition(){const[x,z]=this.spawn;return{x:x+.5,y:this.W.g.height(x,z)+3,z:z+.5}}
  safe(x,z){return!!this.spawn&&Math.abs((x>>5)-(this.spawn[0]>>5))<=SAFE_CH&&Math.abs((z>>5)-(this.spawn[1]>>5))<=SAFE_CH}
  // Every 5 days all player edits inside the reset area (32-block chunks -13..12, same as the client) are removed
  async maybeReset(){const now=Date.now();if(now-this.lastReset<RESET_MS)return;this.lastReset=now;await this.st.storage.put('lastReset',now);
    for(let cx=-13;cx<=12;cx++)for(let cz=-13;cz<=12;cz++){const k=cx+','+cz,s=this.col.get(k);if(!s)continue;for(const e of s)delete this.edits[e];this.col.delete(k)}
    for(const k of Object.keys(this.chests)){const p=k.split(',');if(!p.length||p.length<3)continue;const cx=Number(p[0])>>5,cz=Number(p[2])>>5;if(cx>=-13&&cx<=12&&cz>=-13&&cz<=12)delete this.chests[k]}
    {let cc=0;for(const col of [...this.claims.keys()]){const p=col.split(',').map(Number);if(p[0]>=-13&&p[0]<=12&&p[1]>=-13&&p[1]<=12){this.claims.delete(col);this.all({t:'unclaim',c:col});cc++}}if(cc)await this.saveClaims()}
    this.dirty=true;this.all({t:'reset'})}
  saveClaims(){return this.st.storage.put('claims',Object.fromEntries(this.claims))}
  deny(c,m){this.send(c,{t:'deny',m})}
  index(k){const c=colKey(k);let s=this.col.get(c);if(!s)this.col.set(c,s=new Set());s.add(k)}
  entriesFor(cols){const out=[];for(const[cx,cz]of cols){if(!Number.isInteger(cx)||!Number.isInteger(cz))continue;const s=this.col.get(cx+','+cz);if(!s)continue;for(const k of s){const v=this.edits[k];out.push([...k.split(',').map(Number),v[0],v[1]])}}return out}
  sendEdits(c,list){for(let i=0;i<list.length;i+=3000)this.send(c,{t:'edits',e:list.slice(i,i+3000)})}
  liveCount(){let n=0;for(const c of this.S.values())if(c.live)n++;return n}
  report(){if(!this.info)return;try{this.env.REG.get(this.env.REG.idFromName('main')).fetch('https://registry/report',{method:'POST',body:JSON.stringify({...this.info,count:this.liveCount()})})}catch(e){}}
  async flush(){await this.maybeReset();if(this.dirty){this.dirty=false;await this.st.storage.put({edits:this.edits,chests:this.chests})}
    for(const c of this.S.values())if(c.profileDirty)await this.saveP(c)}
  markProfileDirty(c){c.profileDirty=true;c.profileVersion=(c.profileVersion||0)+1}
  async saveP(c){if(!c.uid||!c.live||!c.profileDirty)return;const version=c.profileVersion||0;
    await this.st.storage.put('u:'+c.uid,{x:c.x,y:c.y,z:c.z,yaw:c.yaw,pitch:c.pitch,inv:c.inv,ar:c.ar,skin:c.skin});
    if((c.profileVersion||0)===version)c.profileDirty=false}
  modRequest(u){
    const uid=u.searchParams.get('uid'),ban=u.searchParams.get('ban'),mute=u.searchParams.get('mute'),muteUntil=u.searchParams.get('until'),rank=u.searchParams.get('rank');
    if(!uid)return Response.json({error:'Missing player UID'},{status:400});
    let updated=0;
    for(const c of [...this.S.values(),...this.P.values()]){
      if(c.uid!==uid)continue;
      updated++;
      if(ban=='1'){this.send(c,{t:'sys',m:'You were banned.'});try{c.ws.close(4007,'banned')}catch(e){console.warn('[mod] could not close banned player socket',e)}continue}
      if(mute!=null){c.muted=mute=='1';c.mutedUntil=c.muted&&muteUntil!==null?Number(muteUntil):null}
      if(rank!=null&&RANKS.includes(rank)&&rank!==c.rank){c.rank=rank;this.all({t:'sys',m:c.name+' is now '+rank})}
    }
    return Response.json({updated});
  }
  send(c,o){try{c.ws.send(JSON.stringify(o))}catch(e){}}
  all(o,except){for(const c of this.S.values())if(c!==except&&c.live)this.send(c,o)}
  arIds(c){return(c.ar||zeroAr()).map(s=>s?s[0]:0)}
  armorCast(c){const k=this.arIds(c).join();if(k!==c.arKey){c.arKey=k;this.all({t:'ar',id:c.id,a:this.arIds(c)},c)}}
  pub(o){return{...pub(o),ar:this.arIds(o)}}
  mobOwnerCast(){const owner=this.S.keys().next().value||0;if(owner!==this.mobOwner){this.mobOwner=owner;this.all({t:'mobOwner',id:owner})}
    for(const d of this.drops.values())if(!d.owner&&owner){d.owner=owner;this.all({t:'downer',id:d.id,owner})}}
  newDrop(owner,id,n,x,y,z,vx,vy,vz){const d={id:'d'+(++this.dropSeq),owner:owner||0,item:id,n,x,y,z,vx,vy,vz,born:Date.now(),updated:Date.now()};
    this.drops.set(d.id,d);this.all({t:'drop',...d});return d}
  removeDrop(id){if(!this.drops.delete(id))return;this.all({t:'dremove',id})}

  // ---------------- item ledger (survival) ----------------
  credit(c,id,n){const L=c.L;for(const o of[L.oweP,L.oweC]){const e=o[id];if(e&&n>0){const t=Math.min(e.n,n);e.n-=t;n-=t;if(!e.n)delete o[id]}}if(n>0)L.off[id]=Math.min(1e6,(L.off[id]||0)+n)}
  owe(o,id,n){const e=o[id]||(o[id]={n:0,t:Date.now()});e.n+=n}
  /* something needs `r` more items of id: use things the player put down, then recipes / smelting. Returns what is still unexplained. */
  explain(c,id,r){const L=c.L,D=this.D;
    for(let guard=0;r>0&&guard<8;guard++){let did=false;
      for(const q of D.RECIPES){if(q.o[0]!=id)continue;if(q.t&&!this.nearBlock(c,[29],9))continue;
        const k=q.o[1];let crafts=Math.ceil(r/k),mx=1e9;const take=[];
        for(const[key,n]of q.r){if(typeof key=='string'){let have=0;for(const g of D.GRP[key]||[])have+=L.off[g]||0;mx=Math.min(mx,Math.floor(have/n))}else mx=Math.min(mx,Math.floor((L.off[key]||0)/n))}
        crafts=Math.min(crafts,mx);if(crafts<1)continue;
        for(const[key,n]of q.r){let need=n*crafts;if(typeof key=='string'){for(const g of D.GRP[key]||[]){const t=Math.min(need,L.off[g]||0);if(t){L.off[g]-=t;need-=t}}}else L.off[key]-=need}
        const made=crafts*k;if(made>r){L.off[id]=(L.off[id]||0)+made-r}r-=Math.min(r,made);did=true;break}
      if(r<=0)break;
      for(const i in D.SMELT){if(D.SMELT[i]!=id)continue;const a=L.off[i]||0;if(a>0&&this.nearBlock(c,[30,44],9)){const t=Math.min(a,r);L.off[i]-=t;r-=t;did=true;if(r<=0)break}}
      if(!did)break}
    return r}
  nearBlock(c,ids,R){const cx=c.x>>5,cz=c.z>>5;for(let a=-1;a<=1;a++)for(let b=-1;b<=1;b++){const s=this.col.get((cx+a)+','+(cz+b));if(!s)continue;for(const k of s){const e=this.edits[k];if(!e||!ids.includes(e[0]))continue;const p=k.split(',');if((+p[0]+.5-c.x)**2+(+p[1]-c.y)**2+(+p[2]+.5-c.z)**2<=R*R)return true}}return false}
  usable(c,id){const L=c.L;return!!id&&(L.held[id]||0)-((L.oweP[id]&&L.oweP[id].n)||0)>0}
  slotItem(c,s){if(!Number.isInteger(s)||s<0||s>45||!c.inv)return 0;const v=c.inv[s];return v&&this.usable(c,v[0])?v[0]:0}
  ledger(c,a,ar){const changed=JSON.stringify(c.inv)!==JSON.stringify(a)||JSON.stringify(c.ar)!==JSON.stringify(ar),L=c.L,nt=tot(a,ar),ot=L.held,need={};
    for(const k of new Set([...Object.keys(nt),...Object.keys(ot)])){const id=+k,d=(nt[id]||0)-(ot[id]||0);
      if(d<0){let n=-d;const sp=Math.min(L.spend[id]||0,n);if(sp){L.spend[id]-=sp;n-=sp}if(n)this.credit(c,id,n)}else if(d>0)need[id]=d}
    for(const k in need){const id=+k;let r=need[k];const t=Math.min(L.off[id]||0,r);if(t){L.off[id]-=t;r-=t}if(r)r=this.explain(c,id,r);if(r)this.owe(L.oweP,id,r)}
    L.held=nt;c.inv=a;c.ar=ar;if(changed)this.markProfileDirty(c);this.audit(c);this.armorCast(c)}
  audit(c){const L=c.L,now=Date.now();
    for(const id in L.oweP){const e=L.oweP[id];if(now-e.t>GRACE){delete L.oweP[id];this.strike(c,'items');this.takeBack(c,+id,e.n)}}
    for(const id in L.oweC){const e=L.oweC[id];if(now-e.t>GRACE){delete L.oweC[id];this.strike(c,'chest');this.chestBack(c,+id,e.n)}}
    for(const id in L.spend){if(L.spendT&&L.spendT[id]&&now-L.spendT[id]>15000&&L.spend[id]>0){const n=L.spend[id];L.spend[id]=0;this.takeBack(c,+id,n,true)}}}
  strike(c,why){const L=c.L,n=Date.now();L.bad=(n-L.bt>600000?0:L.bad)+1;L.bt=n;console.log('[anti-cheat] '+c.name+' '+why+' strike '+L.bad);if(L.bad>=8)c.ws.close(4012,'inventory')}
  // remove n of an item the player was not allowed to have and tell the client the real inventory
  takeBack(c,id,n,spent){const inv=c.inv.map(v=>v?[v[0],v[1]]:0),ar=(c.ar||zeroAr()).map(v=>v?[v[0],v[1]]:0);
    for(let i=45;i>=0&&n>0;i--)if(inv[i]&&inv[i][0]==id){const t=Math.min(n,inv[i][1]);inv[i][1]-=t;n-=t;if(!inv[i][1])inv[i]=0}
    for(let i=0;i<4&&n>0;i++)if(ar[i]&&ar[i][0]==id){ar[i]=0;n--}
    c.inv=inv;c.ar=ar;c.L.held=tot(inv,ar);this.markProfileDirty(c);this.send(c,{t:'invset',a:inv,ar,m:spent?'Inventory updated by the server.':'Some items were removed (they could not be verified).'});this.armorCast(c)}
  chestBack(c,id,n){for(const k of Object.keys(this.chests)){const a=this.chests[k];let ch=false;for(let i=35;i>=0&&n>0;i--)if(a[i]&&a[i].id==id){const t=Math.min(n,a[i].n);a[i].n-=t;n-=t;if(!a[i].n)a[i]=null;ch=true}if(ch){this.dirty=true;this.all({t:'ch',k,a})}if(n<=0)break}}
  fullSync(c,m){this.send(c,{t:'invset',a:c.inv,ar:c.ar,m})}

  tick(){const now=Date.now();for(const c of this.S.values()){if(!c.live||!c.L)continue;if(this.surv())this.audit(c)}for(const[k,e]of this.tps)if(e<now)this.tps.delete(k);
    for(const[id,m]of this.mobs)if(m.deadAt?now-m.deadAt>1300:now-m.updated>6000){this.mobs.delete(id);this.all({t:'mremove',id})}
    for(const[id,d]of this.drops)if(now-d.born>300000)this.removeDrop(id)}
  resync(c,x,y,z){const e=this.edits[x+','+y+','+z],b=e?e[0]:this.W.get(x,y,z),o={t:'b',x,y,z,b};if(e&&e[1]!==undefined)o.d=e[1];this.send(c,o)}
  setBlock(x,y,z,b,d,except){const k=x+','+y+','+z;this.edits[k]=d===undefined?[b]:[b,d];if(b!=47&&this.chests[k])delete this.chests[k];this.index(k);this.dirty=true;const o={t:'b',x,y,z,b};if(d!==undefined)o.d=d;this.all(o,except)}
  // returns a message when the player may not change blocks here (spawn protection, claims of other players)
  guard(c,x,z,b){if(this.safe(x,z))return'This area is protected.';
    for(const v of this.claims.values())if(v.o!==c.uid&&Math.abs(x-v.x)<=32&&Math.abs(z-v.z)<=32)return b==126?'This area is owned by '+v.n+'.':'This area is claimed by '+v.n+'.';return''}
  near(c,x,y,z,R){return c.pk&&(x+.5-c.x)**2+(y+.5-c.y-1.6)**2+(z+.5-c.z)**2<=R*R}
  lineBlocked(ax,ay,az,bx,by,bz){const dx=bx-ax,dy=by-ay,dz=bz-az,n=Math.ceil(Math.hypot(dx,dy,dz)/.3);
    for(let i=1;i<n;i++){const t=i/n,b=this.W.get(Math.floor(ax+dx*t),Math.floor(ay+dy*t),Math.floor(az+dz*t));if(b&&(GD.kinds[b]||'cube')=='cube')return true}return false}
  bodyBlocked(x,y,z,h){
    for(let ix=Math.floor(x-.3);ix<=Math.floor(x+.3);ix++)for(let iy=Math.floor(y);iy<=Math.floor(y+h);iy++)for(let iz=Math.floor(z-.3);iz<=Math.floor(z+.3);iz++){
      const b=this.W.get(ix,iy,iz);if(!b)continue;const kind=KIND(b);if(kind=='cube'||kind=='leaf')return true;
      let box=null;
      if(TOPEN[b])box=[0,.8125,0,1,1,1];
      else if(TCL[b])continue;
      else{const base=DBASE(b);if(base<0)continue;const e=this.edits[ix+','+iy+','+iz],d=e&&Number.isFinite(e[1])?e[1]:0,o=(d+((b-base)%4>1?1:0))%4;
        box=[[0,0,0,1,1,.1875],[.8125,0,0,1,1,1],[0,0,.8125,1,1,1],[0,0,0,.1875,1,1]][o]}
      if(x+.3>ix+box[0]&&x-.3<ix+box[3]&&y+h>iy+box[1]&&y<iy+box[4]&&z+.3>iz+box[2]&&z-.3<iz+box[5])return true}
    return false}
  pathBlocked(ax,ay,az,bx,by,bz,h){const dx=bx-ax,dy=by-ay,dz=bz-az,n=Math.max(1,Math.ceil(Math.hypot(dx,dy,dz)/.35));
    for(let i=1;i<=n;i++){const t=i/n;if(this.bodyBlocked(ax+dx*t,ay+dy*t,az+dz*t,h))return true}return false}
  movementReject(c){
    const n=Date.now();c.strikes=n-(c.sT||0)>30000?1:(c.strikes||0)+1;c.sT=n;
    this.send(c,{t:'pfix',x:c.x,y:c.y,z:c.z});if(c.strikes>=6)c.ws.close(4010,'movement')}
  onClick(c){const n=Date.now(),a=c.clicks||(c.clicks=[]);while(a.length&&n-a[0]>=1000)a.shift();a.push(n);
    if(a.length>30)c.ws.close(4014,'click-rate')}
  spawnPoint(c){
    if(!this.spawn)return{x:c.x,y:c.y,z:c.z};
    const x=this.spawn[0]+.5,z=this.spawn[1]+.5;
    for(let y=190;y>=0;y--){const b=this.W.get(Math.floor(x),y,Math.floor(z));
      if(b&&(KIND(b)=='cube'||KIND(b)=='leaf')&&!this.bodyBlocked(x,y+1,z,1.8))return{x,y:y+1,z}}
    return{x,y:150,z}}
  validMobSpawn(c,v){if(Math.hypot(v.x-c.x,v.z-c.z)>56)return false;const fx=Math.floor(v.x),fz=Math.floor(v.z),fy=Math.floor(v.y);
    for(let x=fx-2;x<=fx+2;x++)for(let z=fz-2;z<=fz+2;z++)for(let y=fy-1;y<=fy;y++)
      if(this.W.get(x,y,z)==1&&this.W.get(x,y+1,z)==0&&this.W.get(x,y+2,z)==0)return true;return false}

  async fetch(req){await this.ready;const u=new URL(req.url);if(u.pathname=='/mod')return this.modRequest(u);
    this.info={name:(u.searchParams.get('lobby')||'').slice(0,32),mode:u.searchParams.get('mode')=='peace'?'peace':'open'};
    this.D=await getData(this.env,u.origin);
    const[a,b]=Object.values(new WebSocketPair());b.accept();
    const c={ws:b,id:this.n++,me:false,live:false,last:0,x:0,y:0,z:0,yaw:0,pitch:0,h:0,c:0,kills:0,hp:100,dead:false,clicks:[]};
    b.addEventListener('message',e=>this.msg(c,e.data));
    b.addEventListener('close',()=>this.drop(c));b.addEventListener('error',()=>this.drop(c));
    return new Response(null,{status:101,webSocket:a})}
  async drop(c){if(this.P.delete(c.id))return;if(!this.S.delete(c.id))return;if(c.live){await this.saveP(c);this.all({t:'leave',id:c.id});this.all({t:'sys',m:c.name+' left the game'});
    for(const[id,d]of this.drops)if(d.owner==c.id){d.owner=0;this.all({t:'downer',id,owner:0})}
    if(this.mobOwner==c.id){for(const[id]of this.mobs)this.all({t:'mremove',id});this.mobs.clear();this.mobOwner=0}
    this.mobOwnerCast();this.report()}}
  async hi(c,m){
    if(c.busy)return;c.busy=true;
    if(m.v!==5)return c.ws.close(4013,'update'); // old page: needs the new index.html
    c.uid=m.tok?await verify(m.tok,this.env):null;if(!c.uid)return c.ws.close(4005,'signin');
    let player;try{player=await this.env.DB.prepare('SELECT username, rank, is_banned, banned_until, is_muted, muted_until FROM players WHERE firebase_uid = ?').bind(c.uid).first()}
    catch(e){console.error('[players] lookup failed',e);return c.ws.close(1011,'database')}
    if(!player||!NAME.test(player.username||''))return c.ws.close(4006,'register');
    {const now=Date.now();
      if(player.is_banned===1&&(player.banned_until===null||player.banned_until>now))return c.ws.close(4007,'banned');
      c.muted=player.is_muted===1&&(player.muted_until===null||player.muted_until>now);c.mutedUntil=player.muted_until}
    c.name=player.username;
    await this.maybeReset();
    if(this.S.size+this.P.size>=MAX)return c.ws.close(4001,'full');
    for(const o of [...this.S.values(),...this.P.values()])if(o.name.toLowerCase()==c.name.toLowerCase())return c.ws.close(4002,'taken');
    c.skin=okSkin(m.skin)||{p:0};
    {const pr=await loadProfile(c.uid,m.tok,this.env);c.rank=(player.rank&&player.rank!=='player')?player.rank:(pr.rank||'player');c.capes=pr.capes;c.cape=okCape(c,m.cape)}
    c.me=true;this.P.set(c.id,c);
    const s=await this.st.storage.get('u:'+c.uid);let me=null,validProfilePos=false;
    const start=this.spawnPosition();Object.assign(c,start);
    if(s){validProfilePos=[s.x,s.y,s.z].every(Number.isFinite)&&num(s.x,-1e6,1e6)&&num(s.y,-100,400)&&num(s.z,-1e6,1e6)&&!this.bodyBlocked(s.x,s.y,s.z,1.8);
      me=validProfilePos?s:{...s,...start};c.skin=s.skin||c.skin;c.inv=okInv(s.inv)||Array(46).fill(0);c.ar=okAr(s.ar)||zeroAr();
      if(validProfilePos)Object.assign(c,{x:s.x,y:s.y,z:s.z,yaw:Number.isFinite(s.yaw)?s.yaw:0,pitch:Number.isFinite(s.pitch)?s.pitch:0})}
    else{c.inv=Array(46).fill(0);c.ar=zeroAr()}
    c.profileDirty=!s||!validProfilePos;c.profileVersion=0;
    c.L={held:tot(c.inv,c.ar),off:{},oweP:{},oweC:{},spend:{},spendT:{},bad:0,bt:0};c.arKey=this.arIds(c).join();
    const ncx=Math.floor((me&&Number.isFinite(me.x)?me.x:0)/32),ncz=Math.floor((me&&Number.isFinite(me.z)?me.z:0)/32);
    this.send(c,{t:'init',v:5,id:c.id,seed:this.seed,spawn:this.spawn,mobOwner:this.mobOwner,mobs:[...this.mobs.values()],drops:[...this.drops.values()],claims:[...this.claims.entries()].map(([k,v])=>({c:k,...v})),near:{cx:ncx,cz:ncz,r:NEAR},players:[...this.S.values()].filter(o=>o.live).map(o=>this.pub(o)),chests:this.chests,me:me&&{x:me.x,y:me.y,z:me.z,yaw:me.yaw,pitch:me.pitch,inv:c.inv,ar:c.ar,skin:me.skin}});
    const cols=[];for(let a=-NEAR;a<=NEAR;a++)for(let b=-NEAR;b<=NEAR;b++)cols.push([ncx+a,ncz+b]);
    this.sendEdits(c,this.entriesFor(cols));
    this.send(c,{t:'ready'})}

  async msg(c,raw){if(typeof raw!='string'||raw.length>70000)return;let m;try{m=JSON.parse(raw)}catch(e){return}if(typeof m!='object'||!m)return;
    {const L=LIM[m.t];if(L&&!bucket(c,m.t,L[0],L[1]))return}
    if(m.t=='hi'){if(!c.me)await this.hi(c,m);return}if(!c.me)return;
    if(m.t=='go'){if(!c.live&&this.P.delete(c.id)){this.S.set(c.id,c);c.live=true;c.pk=true;c.pt=Date.now();c.hCredit=.5;c.upCredit=.5;c.downCredit=.8;c.prot=Date.now()+4000;for(const d of this.drops.values())if(!d.owner)d.owner=c.id;this.mobOwnerCast();this.all({t:'join',p:this.pub(c)},c);this.all({t:'sys',m:c.name+' joined the game'},c);this.report()}return}
    if(m.t=='inv'){this.onInv(c,m);return}
    if(m.t=='spawn'){if(!this.spawn){this.spawn=this.spawnCoords();await this.st.storage.put('spawn',this.spawn)}return}
    if(m.t=='rt'){this.send(c,{t:'rt',ms:Math.max(0,RESET_MS-(Date.now()-this.lastReset))});return}
    if(m.t=='need'){if(Array.isArray(m.c))this.sendEdits(c,this.entriesFor(m.c.slice(0,64).filter(Array.isArray)));return}
    if(!c.live)return;
    switch(m.t){
    case'p':this.onPos(c,m);break;
    case'clk':this.onClick(c);break;
    case'bs':this.onMineStart(c,m);break;
    case'brk':await this.onBreak(c,m);break;
    case'b':await this.onBlock(c,m);break;
    case'sk':this.onSkin(c,m);break;
    case'ch':this.onChest(c,m);break;
    case'eat':this.onEat(c,m);break;
    case'sd':this.onSelfDamage(c,m);break;
    case'hit':this.onHit(c,m);break;
    case'respawn':this.onRespawn(c);break;
    case'mobs':this.onMobs(c,m);break;
    case'mh':this.onMobHit(c,m);break;
    case'dreq':this.onDropRequest(c,m);break;
    case'ds':this.onDropState(c,m);break;
    case'pick':this.onPickup(c,m);break;
    case'tpr':this.onTpr(c,m);break;
    case'tpa':this.onTpa(c,m);break;
    case'c':{const t=String(m.m||'').replace(/[\u0000-\u001f]/g,'').trim().slice(0,120),n=Date.now();if(!t||n-c.last<1500)return;c.last=n;
      if(c.muted&&(c.mutedUntil===null||c.mutedUntil>n)){this.send(c,{t:'sys',m:'You are muted.'});break}
      c.muted=false;c.mutedUntil=null;this.all({t:'c',id:c.id,name:c.name,m:t,rank:c.rank||''});break}
    }}

  onInv(c,m){const a=okInv(m.a);if(!a)return;const ar=m.ar===undefined?(c.ar||zeroAr()):okAr(m.ar);
    if(!ar){this.fullSync(c,'Invalid armor.');return}
    if(!this.surv()||!c.L){const changed=JSON.stringify(c.inv)!==JSON.stringify(a)||JSON.stringify(c.ar)!==JSON.stringify(ar);c.inv=a;c.ar=ar;if(c.L)c.L.held=tot(a,ar);if(changed)this.markProfileDirty(c);this.armorCast(c);return}
    this.ledger(c,a,ar)}
  onPos(c,m){const n=Date.now();
    if(![m.x,m.y,m.z,m.yaw,m.pitch].every(Number.isFinite)||!num(m.y,-100,400)||!num(m.x,-1e6,1e6)||!num(m.z,-1e6,1e6))return;
    if(c.dead)return; // dead players are frozen until they respawn
    const h=m.c?1.5:1.8,fly=this.info.mode=='open'&&m.f===1,tp=this.info.mode=='open'&&m.tp===1;
    let credit=null;
    if(!tp&&!c.tpPending){const dt=Math.max(.05,Math.min(5,(n-c.pt)/1e3)),dx=m.x-c.x,dy=m.y-c.y,dz=m.z-c.z,
        hd=Math.hypot(dx,dz),ud=Math.max(0,dy),dd=Math.max(0,-dy),maxH=fly?30:11.5,maxUp=fly?17:11.5,maxDown=fly?18:55,
        hb=(Number.isFinite(c.hCredit)?c.hCredit:.5)+maxH*dt,ub=(Number.isFinite(c.upCredit)?c.upCredit:.5)+maxUp*dt,
        db=(Number.isFinite(c.downCredit)?c.downCredit:.8)+maxDown*dt;
      if(hd>hb||ud>ub||dd>db){this.movementReject(c);return}
      if(this.pathBlocked(c.x,c.y,c.z,m.x,m.y,m.z,h)){this.movementReject(c);return}
      credit={h:Math.min(.5,hb-hd),u:Math.min(.5,ub-ud),d:Math.min(.8,db-dd)}}
    if(this.bodyBlocked(m.x,m.y,m.z,h)){
      if(!c.pk){const p=this.spawnPoint(c);Object.assign(c,p);this.send(c,{t:'pfix',...p});return}
      this.movementReject(c);return}
    const changed=!c.pk||c.x!==m.x||c.y!==m.y||c.z!==m.z||c.yaw!==m.yaw||c.pitch!==m.pitch;
    c.pk=true;c.pt=n;c.tpPending=false;
    if(credit)Object.assign(c,{hCredit:credit.h,upCredit:credit.u,downCredit:credit.d});else Object.assign(c,{hCredit:.5,upCredit:.5,downCredit:.8});
    Object.assign(c,{x:m.x,y:m.y,z:m.z,yaw:m.yaw,pitch:m.pitch,h:m.h|0,c:m.c?1:0});if(changed)this.markProfileDirty(c);this.all({t:'p',id:c.id,x:m.x,y:m.y,z:m.z,yaw:m.yaw,pitch:m.pitch,h:m.h|0,c:m.c?1:0,sw:m.sw?1:0,k:c.kills},c)}

  // ---------------- mining ----------------
  onMineStart(c,m){if(![m.x,m.y,m.z].every(Number.isInteger))return;c.mine={x:m.x,y:m.y,z:m.z,t:Date.now()}}
  brkNo(c,m,why){this.send(c,{t:'brk',q:m.q|0,ok:0,x:m.x,y:m.y,z:m.z,m:why});if(Number.isInteger(m.x)&&Number.isInteger(m.y)&&Number.isInteger(m.z))this.resync(c,m.x,m.y,m.z)}
  async onBreak(c,m){
    if(![m.x,m.y,m.z].every(Number.isInteger)||!num(m.y,0,191)||!num(m.x,-1e6,1e6)||!num(m.z,-1e6,1e6))return;
    if(c.dead)return this.brkNo(c,m,'You are dead.');
    if(!this.near(c,m.x,m.y,m.z,BREACH))return this.brkNo(c,m,'That block is too far away.');
    const why=this.guard(c,m.x,m.z,0);if(why)return this.brkNo(c,m,why);
    const D=this.D,surv=this.surv(),b=this.W.get(m.x,m.y,m.z);
    if(!b||b==14||b==88||(b==5&&surv))return this.brkNo(c,m,'');
    const tid=surv?this.slotItem(c,m.s):0;
    if(surv){const need=Math.max(.06,(D.HD[b]||0)*.5/toolMul(D,b,tid)),mn=c.mine,el=mn&&mn.x==m.x&&mn.y==m.y&&mn.z==m.z?(Date.now()-mn.t)/1e3:0;
      if(need>.3&&el<need*.7-.3)return this.brkNo(c,m,'Mining too fast.')}
    const plan=breakPlan(D,this.W,m.x,m.y,m.z,tid,Math.random);
    const loot=surv?mergeLoot(plan.loot):[],chestLoot=surv&&plan.b==47?(this.chests[m.x+','+m.y+','+m.z]||[]).filter(Boolean):[];
    for(const[x,y,z]of plan.rm){
      if(plan.b==126){const col=(x>>5)+','+(z>>5),cl=this.claims.get(col);if(cl&&cl.x==x&&cl.y==y&&cl.z==z){this.claims.delete(col);await this.saveClaims();this.all({t:'unclaim',c:col})}}
      this.setBlock(x,y,z,0,undefined,c)}
    for(const[id,n]of loot)this.newDrop(c.id,id,n,m.x+.5,m.y+.5,m.z+.5,(Math.random()-.5)*2,3,(Math.random()-.5)*2);
    for(const s of chestLoot)this.newDrop(c.id,s.id,s.n,m.x+.5,m.y+.5,m.z+.5,0,2,0);
    c.mine=null;this.send(c,{t:'brk',q:m.q|0,ok:1,x:m.x,y:m.y,z:m.z,b:plan.b,l:loot,r:plan.rm})}

  // ---------------- placing and other block changes ----------------
  async onBlock(c,m){
    if(!Number.isInteger(m.x)||!Number.isInteger(m.z)||!Number.isInteger(m.y)||!num(m.y,0,191)||!num(m.x,-1e6,1e6)||!num(m.z,-1e6,1e6)||!Number.isInteger(m.b)||!num(m.b,0,255))return;
    const no=why=>{if(why)this.deny(c,why);this.resync(c,m.x,m.y,m.z);if(this.surv())this.fullSync(c)};
    if(c.dead)return no('You are dead.');
    if(!this.near(c,m.x,m.y,m.z,REACH))return no('That block is too far away.');
    const why=this.guard(c,m.x,m.z,m.b);if(why){if(this.safe(m.x,m.z)){this.resync(c,m.x,m.y,m.z);if(this.surv())this.fullSync(c);return}return no(why)}
    const D=this.D,W=this.W,cur=W.get(m.x,m.y,m.z),surv=this.surv(),L=c.L;let spendId=0,grant=0;const now=Date.now();
    if(m.b==0){ // the only removal that is not a "brk" request: picking up water / lava with a bucket
      if(cur!=14&&cur!=88)return no('Break blocks by mining them.');
      if(surv){const id=this.slotItem(c,m.s);if(id!=15)return no('You need a bucket.');spendId=15;grant=cur==88?89:16}
    }else{
      const reaction=m.b==127&&cur==88&&[[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].some(n=>W.get(m.x+n[0],m.y+n[1],m.z+n[2])==14),
        door=cur&&DBASE(cur)>=0&&DBASE(m.b)==DBASE(cur),trap=cur&&(TOPEN[cur]==m.b||TCL[cur]==m.b),
        casc=m.c==1&&c.lp&&now-c.lp.t<2500&&c.lp.x==m.x&&c.lp.z==m.z&&Math.abs(c.lp.y-m.y)==1&&(cur==0||KIND(cur)=='plant');
      if(!(reaction||door||trap||casc)){
        const emptyOK=cur==0||cur==14||cur==88||KIND(cur)=='plant';if(!emptyOK)return no('');
        if(!surv){/* creative / open world: anything can be placed */}
        else{const id=this.slotItem(c,m.s);if(!id)return no('');const ik=KIND(id);let want;
          if(DITEMBASE[id])want=DITEMBASE[id];else if(id==16)want=14;else if(id==89)want=88;else if(ik=='item')return no('');else want=id;
          if(m.b!=want)return no('');
          if((id==16||id==89)&&(cur==14||cur==88))return no('');
          if(!(DITEMBASE[id]||id==16||id==89)&&!([[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].some(n=>W.get(m.x+n[0],m.y+n[1],m.z+n[2])))&&ik!='plant')return no('');
          spendId=id;if(id==16||id==89)grant=15}
        c.lp={x:m.x,y:m.y,z:m.z,t:now}}}
    // claimstone rules (unchanged)
    {const col=(m.x>>5)+','+(m.z>>5),cl=this.claims.get(col),same=cl&&cl.x==m.x&&cl.y==m.y&&cl.z==m.z;
     if(m.b==126&&!same){
       if(m.x>=-420&&m.x<=420&&m.z>=-420&&m.z<=420)return no('Cannot place a Claimstone inside the reset area (-420 to 420).');
       if(cl)return no('You already have a Claimstone in this chunk.');
       let n=0;for(const v of this.claims.values())if(v.o===c.uid)n++;if(n>=8)return no('You can place at most 8 Claimstones in this lobby.');
       this.claims.set(col,{o:c.uid,n:c.name,x:m.x,y:m.y,z:m.z});await this.saveClaims();this.all({t:'claim',c:col,o:c.uid,n:c.name,x:m.x,y:m.y,z:m.z})}
     else if(same&&m.b!=126){this.claims.delete(col);await this.saveClaims();this.all({t:'unclaim',c:col})}}
    if(spendId){L.spend[spendId]=(L.spend[spendId]||0)+1;L.spendT[spendId]=now;if(grant)L.off[grant]=(L.off[grant]||0)+1}
    const d=Number.isInteger(m.d)&&m.d>=0&&m.d<8&&m.b?m.d:undefined;this.setBlock(m.x,m.y,m.z,m.b,d,c)}

  // ---------------- chests ----------------
  onChest(c,m){if(typeof m.k!='string'||m.k.length>40||!/^-?\d+,\d+,-?\d+$/.test(m.k))return;const a=okChest(m.a);if(!a)return;
    const p=m.k.split(',').map(Number),e=this.edits[m.k];if(!e||e[0]!=47)return; // only real chests placed by players
    if(c.dead||!this.near(c,p[0],p[1],p[2],REACH))return;
    if(this.safe(p[0],p[2]))return;let pc=null;for(const v of this.claims.values())if(v.o!==c.uid&&Math.abs(p[0]-v.x)<=32&&Math.abs(p[2]-v.z)<=32){pc=v;break}
    if(pc){this.deny(c,'This area is claimed by '+pc.n+'.');return}
    if(this.surv()&&c.L){const o=tot((this.chests[m.k]||[]).map(s=>s?[s.id,s.n]:0)),n=tot(a.map(s=>s?[s.id,s.n]:0)),L=c.L;
      for(const k of new Set([...Object.keys(o),...Object.keys(n)])){const id=+k,d=(n[id]||0)-(o[id]||0);
        if(d<0)this.credit(c,id,-d);else if(d>0){let r=d;const t=Math.min(L.off[id]||0,r);if(t){L.off[id]-=t;r-=t}if(r)this.owe(L.oweC,id,r)}}}
    this.chests[m.k]=a;this.dirty=true;this.all({t:'ch',k:m.k,a},c)}

  // ---------------- skins, teleports, chat-like requests ----------------
  onSkin(c,m){const s=okSkin(m.skin);if(!s||(s.u&&!pngOK(s.u))){this.send(c,{t:'sk',ok:0,q:m.q|0,m:'That skin was rejected.'});return}
    const cape=okCape(c,m.cape),changed=JSON.stringify(c.skin)!==JSON.stringify(s);c.skin=s;c.cape=cape;if(changed)this.markProfileDirty(c);this.send(c,{t:'sk',ok:1,q:m.q|0,skin:s,cape:c.cape});this.all({t:'sk',id:c.id,skin:s,cape:c.cape},c)}
  onTpr(c,m){const t=this.S.get(m.to),n=Date.now();if(!t||!t.live||t===c||c.dead||t.dead)return;
    if(n-(c.lastTpr||0)<5000)return;if(this.surv()&&n-Math.max(c.combat||0,t.combat||0)<10000){this.deny(c,'You cannot teleport right after a fight.');return}
    c.lastTpr=n;this.tps.set(c.id+'>'+t.id,n+60000);this.send(t,{t:'tpr',from:c.id,name:c.name})}
  onTpa(c,m){const r=this.S.get(m.to);if(!r||!r.live||r===c)return;const key=r.id+'>'+c.id,exp=this.tps.get(key);if(!exp||exp<Date.now())return;this.tps.delete(key);
    if(!m.ok){this.send(r,{t:'tpa',from:c.id,name:c.name,ok:false});return}
    if(c.dead||r.dead)return;
    if(this.surv()&&Date.now()-Math.max(c.combat||0,r.combat||0)<10000){this.deny(c,'You cannot teleport right after a fight.');this.send(r,{t:'tpa',from:c.id,name:c.name,ok:false});return}
    // the server decides where the requester ends up: next to the player that accepted
    Object.assign(r,{x:c.x,y:c.y,z:c.z,pk:false,tpPending:true});this.markProfileDirty(r);
    this.send(r,{t:'tpa',from:c.id,name:c.name,ok:true});this.send(r,{t:'tp',x:c.x,y:c.y,z:c.z,yaw:c.yaw,name:c.name})}

  // ---------------- survival: eating, damage, PvP, respawn, mobs ----------------
  onMobs(c,m){if(!this.surv()||this.mobOwner!==c.id||!Array.isArray(m.a)||m.a.length>7)return;const now=Date.now(),seen=new Set(),a=[];
    let active=0,born=0;for(const e of this.mobs.values())if(e.owner==c.id&&!e.deadAt)active++;
    for(const v of m.a){if(!v||typeof v.id!='string'||!v.id.startsWith(c.id+':')||v.id.length>32||seen.has(v.id)||
      ![v.x,v.y,v.z,v.yaw,v.hp].every(Number.isFinite)||!num(v.x,-1e6,1e6)||!num(v.y,-100,400)||!num(v.z,-1e6,1e6)||!num(v.hp,0,40))continue;
      seen.add(v.id);const old=this.mobs.get(v.id);if(old&&old.deadAt)continue;
      if(old&&old.owner!=c.id)continue;
      if(!old&&(born>=3||active+born>=7||now-(c.mobSpawnAt||0)<1200||!this.validMobSpawn(c,v)))continue;
      if(!old)born++;
      const e={id:v.id,owner:c.id,x:v.x,y:v.y,z:v.z,yaw:v.yaw,hp:old?Math.min(old.hp,v.hp):v.hp,walk:v.walk?1:0,updated:now};
      this.mobs.set(e.id,e);a.push(e)}
    if(born)c.mobSpawnAt=now;
    for(const[id,e]of this.mobs)if(e.owner==c.id&&!seen.has(id)&&!e.deadAt){this.mobs.delete(id);this.all({t:'mremove',id})}
    this.all({t:'mobs',owner:c.id,a},c)}
  onMobHit(c,m){if(!this.surv()||c.dead||!c.pk||typeof m.id!='string')return;const e=this.mobs.get(m.id),now=Date.now();  if(!e||e.deadAt||
    (c.x-e.x)**2+(c.y+1-(e.y+.8))**2+(c.z-e.z)**2>5.4**2||
    this.lineBlocked(c.x,c.y+1.6,c.z,e.x,e.y+.8,e.z)||now-(e.hitAt||0)<350)return;
    const id=this.slotItem(c,m.s),base=(id&&this.D.SWORD[id])||this.D.FIST,dx=e.x-c.x,dz=e.z-c.z,dl=Math.hypot(dx,dz)||1;
    e.hp=Math.max(0,e.hp-base);e.hitAt=now;
    this.all({t:'mh',id:e.id,hp:e.hp,by:c.id,dx:dx/dl,dz:dz/dl});
    if(e.hp>0)return;
    e.deadAt=now;c.kills=Math.min(1e6,(c.kills||0)+1);this.all({t:'mkill',id:e.id,by:c.id,k:c.kills});
    this.all({t:'score',id:c.id,k:c.kills});
    const n=Math.floor(Math.random()*3);if(n)this.newDrop(c.id,164,n,e.x,e.y+.8,e.z,(Math.random()-.5)*2,3,(Math.random()-.5)*2)}
  onDropRequest(c,m){if(!c.inv||!Number.isInteger(m.s)||m.s<0||m.s>45)return;const s=c.inv[m.s];if(!s||!Array.isArray(s)||!Number.isInteger(s[0])||!Number.isInteger(s[1]))return;
    const n=m.all?s[1]:1,id=s[0],x=m.x,y=m.y,z=m.z,vx=m.vx,vy=m.vy,vz=m.vz;
    if(![x,y,z,vx,vy,vz].every(Number.isFinite)||Math.hypot(x-c.x,y-(c.y+1),z-c.z)>4||Math.hypot(vx,vy,vz)>16)return;
    const inv=c.inv.map(v=>v?[v[0],v[1]]:0);inv[m.s][1]-=n;if(!inv[m.s][1])inv[m.s]=0;c.inv=inv;this.markProfileDirty(c);
    if(c.L)c.L.held=tot(c.inv,c.ar);this.send(c,{t:'invset',a:c.inv,ar:c.ar});
    this.newDrop(c.id,id,n,x,y,z,vx,vy,vz)}
  onDropState(c,m){if(!Array.isArray(m.a)||m.a.length>64)return;const now=Date.now(),a=[];
    for(const v of m.a){const d=v&&this.drops.get(v.id);if(!d||d.owner!=c.id||![v.x,v.y,v.z,v.vx,v.vy,v.vz].every(Number.isFinite)||
        !num(v.x,-1e6,1e6)||!num(v.y,-100,400)||!num(v.z,-1e6,1e6)||Math.hypot(v.vx,v.vy,v.vz)>28)continue;
      const dt=Math.max(.1,Math.min(5,(now-d.updated)/1000));
      if(Math.hypot(v.x-d.x,v.y-d.y,v.z-d.z)>28*dt+5)continue;
      Object.assign(d,{x:v.x,y:v.y,z:v.z,vx:v.vx,vy:v.vy,vz:v.vz,updated:now});a.push({id:d.id,x:d.x,y:d.y,z:d.z,vx:d.vx,vy:d.vy,vz:d.vz})}
    if(a.length)this.all({t:'ds',a},c)}
  onPickup(c,m){if(c.dead||typeof m.id!='string')return;const d=this.drops.get(m.id),now=Date.now();
    if(!d||now-d.born<1200||(c.x-d.x)**2+(c.y+.9-d.y)**2+(c.z-d.z)**2>2.3){this.send(c,{t:'pickfail',id:m.id});return}
    const max=this.D.MS[d.item]||999,inv=c.inv.map(v=>v?[v[0],v[1]]:0);let room=0;
    for(const s of inv)if(s&&s[0]==d.item)room+=Math.max(0,max-s[1]);else if(!s)room+=max;
    const n=Math.min(d.n,room);if(!n){this.send(c,{t:'pickfail',id:m.id});return}
    let left=n;for(let i=0;i<inv.length&&left;i++)if(inv[i]&&inv[i][0]==d.item){const add=Math.min(left,Math.max(0,max-inv[i][1]));inv[i][1]+=add;left-=add}
    for(let i=0;i<inv.length&&left;i++)if(!inv[i]){const add=Math.min(left,max);inv[i]=[d.item,add];left-=add}
    c.inv=inv;if(c.L)c.L.held=tot(c.inv,c.ar);this.markProfileDirty(c);this.send(c,{t:'invset',a:c.inv,ar:c.ar});
    d.n-=n;if(d.n<=0)this.removeDrop(d.id);else this.all({t:'drop',...d})}
  onEat(c,m){if(!this.surv()||c.dead)return;const id=this.slotItem(c,m.s),f=id&&this.D.FOOD[id];if(!f)return;
    const L=c.L;L.spend[id]=(L.spend[id]||0)+1;L.spendT[id]=Date.now();c.hp=Math.min(100,c.hp+f.hp);this.send(c,{t:'hp',hp:c.hp})}
  onSelfDamage(c,m){if(!this.surv()||c.dead||!Number.isFinite(m.n)||m.n<=0)return;this.hurt(c,Math.min(100,m.n),null)}
  defense(t){let d=0;for(const s of t.ar||[])if(s&&ARMOR[s[0]]&&this.usable(t,s[0]))d+=ARMOR[s[0]].d;return d}
  hurt(t,dmg,by){if(t.dead)return;t.hp=Math.max(0,t.hp-dmg);
    this.all({t:'hurt',id:t.id},t);
    if(t.hp>0)return;t.dead=true;t.deadAt=Date.now();t.pk=false;this.send(t,{t:'died',by:by?by.id:0,name:by?by.name:''});
    this.all({t:'sys',m:by?t.name+' was slain by '+by.name:t.name+' died'});if(by){by.kills=Math.min(1e6,(by.kills||0)+1);this.all({t:'score',id:by.id,k:by.kills})}}
  onHit(c,m){if(!this.surv()||c.dead||!c.pk)return;const t=this.S.get(m.to),now=Date.now();if(!t||!t.live||t===c||t.dead)return;
    if(this.safe(c.x>>0,c.z>>0)||this.safe(t.x>>0,t.z>>0)){this.deny(c,'PvP is disabled at spawn.');return}
    if(now<(t.prot||0)||now<(c.prot||0))return;
    if((c.x-t.x)**2+(c.y+1.6-(t.y+.9))**2+(c.z-t.z)**2>HITREACH*HITREACH||
      this.lineBlocked(c.x,c.y+1.6,c.z,t.x,t.y+.9,t.z))return;
    const id=this.slotItem(c,m.s),D=this.D,base=(id&&D.SWORD[id])||D.FIST;
    const dmg=Math.max(1,Math.round(base*(1-Math.min(.8,this.defense(t)*.04))*10)/10);
    const dx=t.x-c.x,dz=t.z-c.z,dl=Math.hypot(dx,dz)||1;c.combat=t.combat=now;
    this.send(t,{t:'dmg',d:dmg,hp:Math.max(0,t.hp-dmg),by:c.id,name:c.name,k:[dx/dl*5,4,dz/dl*5]});
    this.hurt(t,dmg,c)}
  onRespawn(c){if(!this.surv())return;const now=Date.now();
    if(c.dead){const p=this.spawnPoint(c);Object.assign(c,p,{dead:false,hp:100,pk:false,tpPending:true,prot:now+4000});this.markProfileDirty(c);this.send(c,{t:'respawn',hp:100,...p})}}
}
