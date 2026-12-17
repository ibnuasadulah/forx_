'use strict';
require('dotenv').config();
/* Server FOR-X: menyajikan folder ./public dan menyediakan /api (daftar, masuk, keluar, me).
   Tanpa dependensi npm. Data pengguna disimpan di ./data (JSON). Butuh Node.js 18 atau lebih baru. */
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto'),{promisify}=require('util');
const scrypt=promisify(crypto.scrypt);
const PORT=+process.env.PORT||3000,ROOT=path.join(__dirname,'public'),DATA=path.join(__dirname,'data');
/* TRUST_PROXY = jumlah proxy tepercaya di depan server (1 = Nginx atau Cloudflare saja; 2 = Cloudflare + Nginx). 0/kosong = tanpa proxy. */
const PROXY_HOPS=Math.min(5,Math.max(0,parseInt(process.env.TRUST_PROXY,10)||0)),TRUST_PROXY=PROXY_HOPS>0;
const SESSION_DAYS=14;
/* Alamat publik situs, dipakai membuat link di email reset. Jangan diambil dari header Host (bisa dipalsukan). */
const SITE_URL=(process.env.SITE_URL||`http://localhost:${PORT}`).replace(/\/+$/,'');
const SUPPORT_EMAIL=process.env.SUPPORT_EMAIL||'';   /* email dukungan yang tampil di halaman; wajib diisi di produksi */
/* Cookie Secure: COOKIE_SECURE=1 memaksa, COOKIE_SECURE=0 mematikan; kosong = otomatis aktif bila SITE_URL diawali https:// */
const SECURE=process.env.COOKIE_SECURE==='1'||(process.env.COOKIE_SECURE===undefined&&/^https:\/\//i.test(SITE_URL));
const RESET_MINUTES=60;   /* samakan dengan Supabase: Authentication > Providers > Email > "Email OTP Expiration" (default 3600 dtk) */
const STATE=require('./user-state');   /* data demo/jurnal per akun, sama di semua perangkat */
const MARKET=require('./market');   /* harga pasar nyata untuk terminal: Binance (kripto) + Twelve Data (forex, logam, saham AS) */
const SIGCH=require('./signal-channels');   /* kirim sinyal ke channel Telegram/Discord dari Panel Admin */
const QP=require('./quickpro-feed');   /* artikel otomatis dari QuickPro */
const {sendMail,resetEmail}=require('./mailer');   /* email reset kata sandi (Resend/Brevo; tanpa kunci -> dicetak ke konsol) */

/* ---------- Supabase Auth (server-side only) ----------
   Session cookie lokal tetap dipakai agar modul admin/chat lama tidak terputus.
   Kredensial Supabase tidak pernah dikirim ke browser. */
const { createClient } = require('@supabase/supabase-js');
let sbClients;
function supabaseAuth() {
 if (process.env.AUTH_PROVIDER === 'local') return null;
 if (sbClients) return sbClients;
 const url=process.env.SUPABASE_URL, publishable=process.env.SUPABASE_PUBLISHABLE_KEY, secret=process.env.SUPABASE_SECRET_KEY;
 if (!url || !publishable || !secret) throw new Error('Supabase Auth belum dikonfigurasi lengkap. Isi SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, dan SUPABASE_SECRET_KEY di .env. Jika memang ingin memakai JSON lokal untuk pengembangan, set AUTH_PROVIDER=local secara eksplisit.');
 const opt={auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}};
 /* 'public' dibuat baru tiap diakses: supabase-js menyimpan sesi hasil signIn/verifyOtp di memori klien,
    jadi satu klien bersama akan mencampur sesi antar pengguna. */
 sbClients={
  get public(){return createClient(url,publishable,opt)},
  admin:createClient(url,secret,opt)
 };
 return sbClients;
}
async function findSupabaseUser(admin,email) {
 const knownId=users[email]&&users[email].authId;
 if(knownId){const {data,error}=await admin.auth.admin.getUserById(knownId);
  if(!error&&data&&data.user&&String(data.user.email||'').toLowerCase()===email)return data.user}
 for(let page=1;page<=20;page++){
  const {data,error}=await admin.auth.admin.listUsers({page,perPage:500});
  if(error)throw new Error(error.message);
  const found=(data.users||[]).find(x=>String(x.email||'').toLowerCase()===email);
  if(found)return found;
  if(!data.users||data.users.length<500)break;
 }
 return null;
}
async function syncSupabaseProfile(admin,authUser,legacy={}) {
 const email=String(authUser.email||'').toLowerCase();
 const {data:oldProfile,error:readError}=await admin.from('profiles').select('role,name,full_name,phone').eq('id',authUser.id).maybeSingle();
 if(readError)throw new Error(readError.message);
 const local=users[email]||{};
 const role=(oldProfile&&oldProfile.role)||legacy.role||local.role||'member';
 const name=String(legacy.name||oldProfile?.name||authUser.user_metadata?.name||local.name||'').slice(0,120);
 const fullName=String(legacy.full_name||oldProfile?.full_name||authUser.user_metadata?.full_name||name).slice(0,120);
 const phone=String(legacy.phone||oldProfile?.phone||local.phone||'').slice(0,32)||null;
 const {error}=await admin.from('profiles').upsert({id:authUser.id,name,full_name:fullName,phone,role,updated_at:new Date().toISOString()},{onConflict:'id'});
 if(error)throw new Error(error.message);
 const old=users[email]||{};
 users[email]={...old,name,phone:phone||'',role,authId:authUser.id,created:old.created||authUser.created_at||new Date().toISOString()};
 saveUsers();
 return {...users[email],email};
}
/* Lupa kata sandi: buat token recovery lewat Supabase Admin, kirim link lewat mailer.js.
   Dipanggil di latar belakang agar waktu respons sama untuk email terdaftar maupun tidak (anti enumerasi akun). */
async function sendResetEmail(email) {
 const sb=supabaseAuth();
 if(!sb)return;   /* AUTH_PROVIDER=local: tidak ada reset lewat email */
 let authUser=await findSupabaseUser(sb.admin,email);
 if(!authUser){
  const legacy=users[email];
  if(!legacy)return;   /* email tidak terdaftar: diam saja */
  /* Akun lama (hanya di users.json): sambungkan ke Supabase dengan sandi acak; pengguna menetapkan sandi baru lewat link. */
  const {data:created,error:ce}=await sb.admin.auth.admin.createUser({email,password:crypto.randomBytes(24).toString('base64url'),email_confirm:true,user_metadata:{name:legacy.name||'',full_name:legacy.name||'',phone:legacy.phone||'',legacy_import:true}});
  if(ce||!created.user)throw new Error('createUser: '+(ce&&ce.message));
  authUser=created.user;
  await syncSupabaseProfile(sb.admin,authUser,{name:legacy.name,full_name:legacy.name,phone:legacy.phone,role:legacy.role||'member'});
 }
 const {data,error}=await sb.admin.auth.admin.generateLink({type:'recovery',email});
 if(error||!data||!data.properties||!data.properties.hashed_token)throw new Error('generateLink: '+(error&&error.message));
 /* Link ke halaman kita sendiri. Token baru dipakai (dikonsumsi) saat pengguna menekan "Simpan", bukan saat link dibuka,
    sehingga pemindai keamanan email yang membuka link otomatis tidak menghanguskannya. */
 const link=SITE_URL+'/reset-sandi.html?token_hash='+encodeURIComponent(data.properties.hashed_token);
 const m=resetEmail(link,RESET_MINUTES);
 await sendMail({to:email,subject:m.subject,html:m.html,text:m.text});
}
async function establishSupabaseSession(req,res,email,password) {
 const sb=supabaseAuth();
 const {data,error}=await sb.public.auth.signInWithPassword({email,password});
 if(error||!data.user) return {ok:false,code:error?.code||'',status:error?.status||0,error:error?.message||'Email atau kata sandi salah.'};
 const user=await syncSupabaseProfile(sb.admin,data.user);
 return {ok:true,user,cookie:startSession(req,res,email)};
}

fs.mkdirSync(DATA,{recursive:true});
const FU=path.join(DATA,'users.json'),FS=path.join(DATA,'sessions.json');
const load=(f,d)=>{try{return JSON.parse(fs.readFileSync(f,'utf8'))}catch(e){return d}};
const save=(f,o)=>{const t=f+'.tmp';fs.writeFileSync(t,JSON.stringify(o));fs.renameSync(t,f)};
let users=load(FU,{}),sess=load(FS,{});
let umt=0;const stU=()=>{try{return fs.statSync(FU).mtimeMs}catch(e){return 0}};umt=stU();
function syncUsers(){const m=stU();if(m!==umt){users=load(FU,{});umt=m}}   /* ikut membaca perubahan dari create-admin */
const saveUsers=()=>{save(FU,users);umt=stU()};          /* users[email], sess[sha256(token)] */
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');

/* ---------- Penyimpanan sesi login ----------
   SESSION_STORE=supabase: sesi disimpan di tabel public.user_sessions (jalankan supabase-sessions.sql).
   Objek `sess` tetap jadi cache di memori supaya currentUser() tetap sinkron dan cepat; setiap perubahan
   ditulis ke Supabase di latar belakang (hanya selisihnya). Saat server start, sesi dimuat ulang dari Supabase,
   jadi restart/redeploy tidak mengeluarkan user. Kosong = file lokal data/sessions.json seperti sebelumnya. */
const SESS_DB=process.env.SESSION_STORE==='supabase';
let sessSnap={},sessBusy=false,sessDirty=false,sessRetry=null;
async function initSessionStore(){
 if(!SESS_DB)return;
 const sb=supabaseAuth();
 if(!sb)throw new Error('SESSION_STORE=supabase butuh AUTH_PROVIDER=supabase.');
 const nowIso=new Date().toISOString(),fileSess=sess;
 await sb.admin.from('user_sessions').delete().lt('exp',nowIso);   /* bersihkan yang sudah kedaluwarsa */
 const {data,error}=await sb.admin.from('user_sessions').select('token_hash,email,ua,iat,exp').gt('exp',nowIso);
 if(error)throw new Error('tabel user_sessions: '+error.message);
 sess={};sessSnap={};
 for(const r of data){sess[r.token_hash]={email:r.email,ua:r.ua||'',iat:Date.parse(r.iat),exp:Date.parse(r.exp)};sessSnap[r.token_hash]=1}
 /* Pemindahan satu kali: bila tabel masih kosong dan masih ada data/sessions.json, ambil sesi yang belum kedaluwarsa. */
 if(!data.length&&fs.existsSync(FS)){
  let moved=0;for(const[k,v]of Object.entries(fileSess)){if(v&&v.email&&v.exp>Date.now()){sess[k]=v;moved++}}
  try{fs.renameSync(FS,FS+'.dipindah')}catch(e){}
  if(moved){console.log(`[SESI] ${moved} sesi dari sessions.json dipindahkan ke Supabase.`);saveSess()}
 }
 console.log(`[SESI] Disimpan di Supabase (${Object.keys(sess).length} sesi aktif dimuat).`);
}
function saveSess(){if(!SESS_DB){save(FS,sess);return}sessDirty=true;if(!sessBusy)sessFlush()}
async function sessFlush(){
 sessBusy=true;
 try{
  while(sessDirty){
   sessDirty=false;const sb=supabaseAuth(),adds=[],dels=[];
   for(const[k,v]of Object.entries(sess))if(!sessSnap[k])adds.push({token_hash:k,email:v.email,ua:v.ua||null,iat:new Date(v.iat||Date.now()).toISOString(),exp:new Date(v.exp).toISOString()});
   for(const k of Object.keys(sessSnap))if(!sess[k])dels.push(k);
   if(adds.length){const{error}=await sb.admin.from('user_sessions').upsert(adds,{onConflict:'token_hash'});if(error)throw new Error(error.message);for(const a of adds)sessSnap[a.token_hash]=1}
   if(dels.length){const{error}=await sb.admin.from('user_sessions').delete().in('token_hash',dels);if(error)throw new Error(error.message);for(const k of dels)delete sessSnap[k]}
  }
 }catch(e){
  console.error('[SESI] gagal menyimpan ke Supabase, dicoba lagi 5 detik:',e.message);
  if(!sessRetry){sessRetry=setTimeout(()=>{sessRetry=null;sessDirty=true;if(!sessBusy)sessFlush()},5000);sessRetry.unref()}
 }finally{sessBusy=false}
}

/* ---------- util ---------- */
const MIME={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.svg':'image/svg+xml','.ico':'image/x-icon','.gif':'image/gif','.woff':'font/woff','.woff2':'font/woff2','.txt':'text/plain; charset=utf-8','.mp4':'video/mp4','.webm':'video/webm'};
/* Header keamanan untuk semua respons.
   CSP: halaman masih memakai skrip/gaya inline, jadi 'unsafe-inline' dipertahankan; yang dikunci adalah asal skrip luar,
   plugin (object-src), <base>, form action, dan siapa yang boleh membingkai situs. Ke depan: pindahkan skrip inline ke file
   .js lalu buang 'unsafe-inline' dari script-src. Uji dulu dengan CSP_REPORT_ONLY=1 bila ragu. */
const CSP=["default-src 'self'",
 "script-src 'self' 'unsafe-inline' https://s3.tradingview.com https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com",
 "style-src 'self' 'unsafe-inline'","img-src 'self' data: blob: https:","font-src 'self' data:","media-src 'self'",
 "connect-src 'self'","frame-src https://s.tradingview.com https://www.tradingview.com https://s3.tradingview.com https://www.youtube.com https://www.youtube-nocookie.com",
 "object-src 'none'","base-uri 'self'","form-action 'self'","frame-ancestors 'self'"].join('; ');
const SEC={'X-Content-Type-Options':'nosniff','X-Frame-Options':'SAMEORIGIN','Referrer-Policy':'strict-origin-when-cross-origin',
 [process.env.CSP_REPORT_ONLY==='1'?'Content-Security-Policy-Report-Only':'Content-Security-Policy']:CSP,
 'Permissions-Policy':'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
 'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Resource-Policy':'same-origin','X-Permitted-Cross-Domain-Policies':'none',
 ...(SECURE?{'Strict-Transport-Security':'max-age=31536000; includeSubDomains'}:{})};
function send(res,code,body,headers){res.writeHead(code,{...SEC,...headers});res.end(body)}
const json=(res,code,obj,extra)=>send(res,code,JSON.stringify(obj),{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...extra});
/* Dengan proxy, ambil IP dari ujung KANAN daftar X-Forwarded-For (ditambahkan proxy kita). Ujung kiri bisa dipalsukan klien. */
const ipOf=req=>{if(TRUST_PROXY&&req.headers['x-forwarded-for']){const p=String(req.headers['x-forwarded-for']).split(',').map(x=>x.trim()).filter(Boolean);if(p.length)return p[Math.max(0,p.length-PROXY_HOPS)].slice(0,64)}return req.socket.remoteAddress};
function cookieOf(req,k){const m=(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(k+'='));return m?m.slice(k.length+1):''}
function readBody(req,max=10240){return new Promise((ok,no)=>{if(!/application\/json/i.test(req.headers['content-type']||''))return no({code:415,msg:'Permintaan tidak valid.'});
 let n=0,b=[];req.on('data',c=>{n+=c.length;if(n>max){no({code:413,msg:'Permintaan terlalu besar.'});req.destroy()}else b.push(c)});
 req.on('end',()=>{try{ok(JSON.parse(Buffer.concat(b).toString()||'{}'))}catch(e){no({code:400,msg:'Format data tidak valid.'})}});req.on('error',()=>no({code:400,msg:'Permintaan gagal.'}))})}

/* pembatas percobaan */
const hits=new Map();
function tooMany(key,max,ms){const now=Date.now(),h=hits.get(key);if(!h||now-h.t>ms){hits.set(key,{n:1,t:now});return false}h.n++;return h.n>max}
function resetHits(key){hits.delete(key)}
setInterval(()=>{const now=Date.now();for(const[k,v]of hits)if(now-v.t>36e5)hits.delete(k);for(const[k,v]of Object.entries(sess))if(v.exp<now)delete sess[k];saveSess()},6e5).unref();

/* ---------- auth ---------- */
const hashPw=async(pw,salt)=>(await scrypt(pw,salt,64)).toString('hex');
const DUMMY_SALT=crypto.randomBytes(16).toString('hex');
const vipOn=u=>true;   /* VIP gratis untuk semua anggota yang punya akun (tanpa pembayaran, tanpa masa berlaku) */
const publicUser=u=>({name:u.name,email:u.email,phone:u.phone,role:u.role||'member',created:u.created,vip_active:vipOn(u),vip_until:u.vipUntil||null});
function startSession(req,res,email,extra){try{welcomeBot(email)}catch(e){console.error('[welcome-bot]',e.message)}
 const tok=crypto.randomBytes(32).toString('hex');
 sess[sha(tok)]={email,exp:Date.now()+SESSION_DAYS*864e5,iat:Date.now(),ua:String(req.headers['user-agent']||'').slice(0,200)};saveSess();
 return {'Set-Cookie':`sid=${tok}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS*86400}${SECURE?'; Secure':''}`}}
function currentUser(req){const s=sess[sha(cookieOf(req,'sid'))];if(!s||s.exp<Date.now())return null;const u=users[s.email];return u?{...u,email:s.email}:null}

function uaName(ua){const b=/Edg\//.test(ua)?'Edge':/OPR\//.test(ua)?'Opera':/Firefox\//.test(ua)?'Firefox':/Chrome\//.test(ua)?'Chrome':/Safari\//.test(ua)?'Safari':'Browser';
 const o=/Windows/.test(ua)?'Windows':/Android/.test(ua)?'Android':/iPhone|iPad/.test(ua)?'iOS':/Mac OS/.test(ua)?'macOS':/Linux/.test(ua)?'Linux':'perangkat lain';return b+' di '+o}

/* Kalender ekonomi: jadwal dari feed JSON publik Forex Factory (gratis, minggu berjalan, di-cache 30 menit).
   Feed itu tidak memuat nilai "actual", jadi actual diambil dari actor Apify "trader-calendar-forexfactory-com"
   (berbayar per hasil). Hemat biaya: actor hanya dipanggil saat ada berita Sedang/Tinggi yang sudah rilis tetapi
   belum punya actual, dengan jeda minimum dan batas panggilan per hari. Tanpa APIFY_TOKEN kalender tetap jalan tanpa kolom Actual. */
const CAL_URL='https://nfs.faireconomy.media/ff_calendar_thisweek.json';let calC={t:0,items:[],ok:false};
const FACT=path.join(DATA,'cal-actual.json');
const ACT_ACTOR=String(process.env.APIFY_CAL_ACTOR||'pintostudio~trader-calendar-forexfactory-com').replace('/','~');
const ACT_GAP=Math.max(5,+process.env.APIFY_CAL_MIN_MINUTES||20)*6e4;   /* jeda minimum antar panggilan */
const ACT_MAXRUNS=process.env.APIFY_CAL_MAX_RUNS_PER_DAY===undefined?8:Math.max(0,+process.env.APIFY_CAL_MAX_RUNS_PER_DAY||0);   /* batas panggilan per hari (UTC) */
const ACT_IMP=String(process.env.APIFY_CAL_IMPACTS||'high,medium').toLowerCase().split(',').map(x=>x.trim()).filter(Boolean);
const ACT_CUR=(r=>/^all$/i.test(r)?[]:r.toUpperCase().split(',').map(x=>x.trim()).filter(Boolean))(String(process.env.APIFY_CAL_CURRENCIES||'USD'));   /* mata uang yang dicarikan actual; bawaan USD, 'ALL' = semua */
const apifyTok=()=>String(process.env.APIFY_TOKEN||'').trim();
let actS={map:{},last:0,day:'',runs:0};
try{const o=JSON.parse(fs.readFileSync(FACT,'utf8'));if(o&&typeof o==='object'){actS=Object.assign(actS,o);if(!actS.map||typeof actS.map!=='object')actS.map={}}}catch(e){}
let actBusy=false;
const calNorm=x=>String(x||'').toLowerCase().replace(/[^a-z0-9%.]+/g,' ').trim();
const calMin=iso=>Math.round(new Date(iso).getTime()/6e4);
const calKey=(cur,iso,title)=>{const m=calMin(iso);return isNaN(m)?'':String(cur||'').toUpperCase()+'|'+m+'|'+calNorm(title)};
async function calFeed(){
 if(Date.now()-calC.t<18e5&&calC.ok)return {ok:true,at:calC.t,items:calC.items};
 try{const r=await fetch(CAL_URL,{headers:{'User-Agent':'Mozilla/5.0 FOR-X'},signal:AbortSignal.timeout(8000)});
  if(!r.ok)throw new Error('HTTP '+r.status);const a=await r.json();if(!Array.isArray(a))throw new Error('format');
  calC={t:Date.now(),ok:true,items:a.slice(0,400).map(e=>({title:String(e.title||'').slice(0,120),country:String(e.country||'').slice(0,6),date:String(e.date||''),impact:String(e.impact||''),forecast:String(e.forecast||'').slice(0,20),previous:String(e.previous||'').slice(0,20)}))};
 }catch(e){calC.t=Date.now()-17e5;/* coba lagi dalam ~2 menit */if(!calC.items.length)return {ok:false,error:'Data kalender belum bisa diambil.'}}
 return {ok:true,at:calC.t,items:calC.items}}
/* berita Sedang/Tinggi yang sudah rilis (maks 6 jam lalu) dan belum punya actual (menyerah setelah 3 percobaan) */
function calPending(items){const now=Date.now();return items.filter(e=>{const t=Date.parse(e.date);
 if(isNaN(t)||t>now-6e4||t<now-6*36e5||!ACT_IMP.includes(String(e.impact).toLowerCase())||(ACT_CUR.length&&!ACT_CUR.includes(String(e.country).toUpperCase())))return false;
 const m=actS.map[calKey(e.country,e.date,e.title)];return !(m&&(m.a||m.n>=3))})}
async function calActuals(items){
 if(!apifyTok()||actBusy)return;
 const now=Date.now(),day=new Date().toISOString().slice(0,10);
 if(actS.day!==day){actS.day=day;actS.runs=0}
 if(actS.runs>=ACT_MAXRUNS||now-actS.last<ACT_GAP)return;
 const pend=calPending(items);if(!pend.length)return;
 actBusy=true;actS.last=now;actS.runs++;
 try{
  const first=new Date(Math.min(...pend.map(e=>Date.parse(e.date)))).toISOString().slice(0,10);
  const input={timezone:'UTC',impacts:ACT_IMP,...(ACT_CUR.length?{currencies:ACT_CUR}:{}),...(first===day?{period:'today'}:{period:'custom_range',startDate:first,endDate:day})};
  const r=await fetch('https://api.apify.com/v2/acts/'+encodeURIComponent(ACT_ACTOR)+'/run-sync-get-dataset-items',{method:'POST',
   headers:{'Content-Type':'application/json',Authorization:'Bearer '+apifyTok()},body:JSON.stringify(input),signal:AbortSignal.timeout(90000)});
  if(!r.ok)throw new Error('HTTP '+r.status);const rows=await r.json();if(!Array.isArray(rows))throw new Error('format');
  const idx={},byT={};
  for(const x of rows){const k=calKey(x.currency,x.timestamp,x.title);if(k)idx[k]=x;
   const g=String(x.currency||'').toUpperCase()+'|'+calMin(x.timestamp);(byT[g]=byT[g]||[]).push(x)}
  for(const e of pend){const k=calKey(e.country,e.date,e.title);let x=idx[k];
   if(!x){const c=byT[String(e.country).toUpperCase()+'|'+calMin(e.date)];if(c&&c.length===1)x=c[0]}   /* judul beda tulisan tapi waktu+mata uang cocok */
   const m=actS.map[k]||(actS.map[k]={a:'',v:'',n:0});
   const a=x&&x.actual!=null?String(x.actual).trim().slice(0,20):'';
   if(a){m.a=a;m.v=x.actualVsForecast==='better'||x.actualVsForecast==='worse'?x.actualVsForecast:''}else m.n++}
 }catch(e){console.warn('[KALENDER] gagal ambil actual:',e.message)}
 finally{actBusy=false;
  const old=Date.now()/6e4-14*1440;for(const k of Object.keys(actS.map)){if(+k.split('|')[1]<old)delete actS.map[k]}
  try{save(FACT,actS)}catch(e){}}}
async function calendar(){
 const r=await calFeed();if(!r.ok)return r;
 calActuals(r.items).catch(()=>{});   /* di latar belakang; hasilnya muncul pada pemuatan berikutnya */
 return {ok:true,at:r.at,actualOn:!!apifyTok(),items:r.items.map(e=>{const m=actS.map[calKey(e.country,e.date,e.title)];return {...e,actual:m&&m.a?m.a:'',avf:m&&m.a?m.v:''}})}}
/* Pesan kesalahan kata sandi dari Supabase (Inggris) -> Bahasa Indonesia */
const PW_RULE='Kata sandi minimal 8 karakter.';
/* Satu aturan kata sandi untuk daftar, ganti sandi, dan reset. Supabase (bcrypt) menolak sandi > 72 byte. */
const pwCheck=pw=>pw.length<8?'Kata sandi minimal 8 karakter.':Buffer.byteLength(pw)>72?'Kata sandi terlalu panjang (maksimal 72 karakter).':'';
function authErrId(e){const c=String((e&&e.code)||''),m=String((e&&e.message)||'').toLowerCase();
 if(c==='weak_password'||m.includes('password should')||m.includes('password is too')||m.includes('weak'))return PW_RULE;
 if(c==='user_already_exists'||m.includes('already registered'))return 'Email ini sudah terdaftar. Silakan masuk.';
 if(c==='email_address_invalid'||m.includes('invalid email'))return 'Alamat email tidak valid.';
 if(c==='over_email_send_rate_limit'||c==='over_request_rate_limit'||m.includes('rate limit'))return 'Terlalu banyak permintaan. Coba lagi beberapa menit lagi.';
 if(c==='signup_disabled')return 'Pendaftaran sedang dinonaktifkan.';
 return 'Pendaftaran belum berhasil. Silakan coba lagi.'}
async function api(req,res,url){
 const ep=url.pathname,ip=ipOf(req);
 try{
 syncUsers();
 if(ep==='/api/quickpro-articles'&&req.method==='GET')return json(res,200,await QP.getArticles());
 if(ep.startsWith('/api/channel/'))return await channelIngest(req,res,ep,ip);
 if(ep.startsWith('/api/admin/'))return await admin(req,res,url,ep,ip);
 if(ep.startsWith('/api/market/')){   /* hanya member yang sudah masuk; kunci Twelve Data tidak pernah keluar dari server */
  if(req.method!=='GET')return json(res,405,{ok:false,error:'Metode tidak didukung.'});
  if(!currentUser(req))return json(res,401,{ok:false,error:'Belum masuk.'});
  return await MARKET.handle(ep,url,json,res)}
 if(ep==='/api/signals'&&req.method==='GET'){
  if(!currentUser(req))return json(res,401,{ok:false,error:'Belum masuk.'});
  /* select('*') lalu dipilih: tetap jalan walau kolom entry_to belum ada (SQL migrasi belum dijalankan). Pesan channel dan log kirim tidak ikut ke member. */
  const {data,error}=await supabaseAuth().admin.from('signals').select('*').order('created',{ascending:false}).limit(50);
  if(error){console.error('[supabase signals GET]',error.message);return json(res,503,{ok:false,error:'Data sinyal dari database belum bisa dimuat.'})}
  return json(res,200,{ok:true,signals:(data||[]).map(g=>({id:g.id,pair:g.pair,side:g.side,tf:g.tf,entry:g.entry,entry_to:g.entry_to||'',sl:g.sl,tps:g.tps,note:g.note,status:g.status,created:g.created,updated:g.updated}))})
 }
 if(ep==='/api/events'&&req.method==='GET'){
  if(!currentUser(req))return json(res,401,{ok:false,error:'Belum masuk.'});
  const {data,error}=await supabaseAuth().admin.from('events').select('id,title,type,description,speaker,place,link,start_at,end_at,status,created,updated').order('start_at',{ascending:false}).limit(100);
  if(error){console.error('[supabase events GET]',error.message);return json(res,503,{ok:false,error:'Data event dari database belum bisa dimuat.'})}
  return json(res,200,{ok:true,events:(data||[]).map(eventFromDb)})
 }
 if(ep==='/api/news-usd'&&req.method==='GET'){const c=await calendar();if(!c.ok)return json(res,200,c);return json(res,200,{...c,items:c.items.filter(e=>e.country==='USD'&&e.impact==='High')})}
 if(ep==='/api/calendar'&&req.method==='GET'){if(!currentUser(req))return json(res,401,{ok:false,error:'Belum masuk.'});return json(res,200,await calendar())}
if(ep==='/api/support'&&req.method==='GET'){
  const u=currentUser(req);if(!u)return json(res,401,{ok:false,error:'Belum masuk.'});
  try{
   if(url.searchParams.get('peek'))return json(res,200,{ok:true,unread:await supUnread(u.email)});
   await supMarkRead(u.email,'admin');
   return json(res,200,{ok:true,messages:await supList(u.email)})
  }catch(e){console.error('[support GET]',e.message);return json(res,503,{ok:false,error:'Chat bantuan belum tersedia. Coba lagi nanti.'})}}
  if(ep==='/api/me'&&req.method==='GET'){const u=currentUser(req);return u?json(res,200,{ok:true,user:publicUser(u)}):json(res,401,{ok:false,error:'Belum masuk.'})}
 if(ep==='/api/sessions'&&req.method==='GET'){const u=currentUser(req);if(!u)return json(res,401,{ok:false,error:'Belum masuk.'});const cur=sha(cookieOf(req,'sid'));
  const list=Object.entries(sess).filter(([k,v])=>v.email===u.email&&v.exp>Date.now()).sort((a,b)=>(b[1].iat||0)-(a[1].iat||0)).map(([k,v])=>({id:k.slice(0,12),current:k===cur,device:uaName(v.ua||''),since:v.iat||null}));
  return json(res,200,{ok:true,sessions:list})}
 if(ep==='/api/state'){   /* data demo trading, jurnal, dll. milik akun yang sedang login (GET baca, POST simpan) */
  const u=currentUser(req);if(!u)return json(res,401,{ok:false,error:'Belum masuk.'});
  try{
   if(req.method==='GET')return json(res,200,{ok:true,now:Date.now(),items:await STATE.get(u.email)});
   if(req.method!=='POST')return json(res,405,{ok:false,error:'Metode tidak didukung.'});
   if(!sameOrigin(req))return json(res,403,{ok:false,error:'Asal permintaan tidak valid.'});
   if(tooMany('state:'+u.email,240,6e4))return json(res,429,{ok:false,error:'Terlalu sering. Coba sebentar lagi.'});
   const b=await readBody(req,1536*1024);
   const r=await STATE.put(u.email,b.items,b.base);
   if(r.conflicts)return json(res,409,{ok:false,conflicts:r.conflicts,error:'Data di server lebih baru.'});
   if(r.rejected)return json(res,409,{ok:false,conflicts:r.rejected,error:'Perubahan ditolak: jurnal dan saldo akun demo hanya bisa diubah oleh sistem atau admin.'});   /* browser memuat ulang data server */
   return json(res,200,{ok:true,saved:r.saved,merged:r.merged})
  }catch(e){if(e&&e.code&&e.msg)return json(res,e.code,{ok:false,error:e.msg});
   if(e&&e.code)return json(res,e.code,{ok:false,error:e.message});
   console.error('[state]',e&&e.message);return json(res,503,{ok:false,error:'Penyimpanan data belum bisa dipakai.'})}}
 if(ep.startsWith('/api/chat/'))return await chatApi(req,res,url,ep,ip);
 if(req.method!=='POST')return json(res,405,{ok:false,error:'Metode tidak didukung.'});
 if(!sameOrigin(req))return json(res,403,{ok:false,error:'Asal permintaan tidak valid.'});
 if(ep==='/api/logout'){const t=cookieOf(req,'sid');if(t){delete sess[sha(t)];saveSess()}
  return json(res,200,{ok:true},{'Set-Cookie':`sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${SECURE?'; Secure':''}`})}
 const b=await readBody(req);
 if((ep==='/api/register'||ep==='/api/login')&&!sameOrigin(req))return json(res,403,{ok:false,error:'Asal permintaan tidak valid.'});
if(ep==='/api/support'){
  if(!sameOrigin(req))return json(res,403,{ok:false,error:'Asal permintaan tidak valid.'});
  if(req.method!=='POST')return json(res,405,{ok:false,error:'Metode tidak didukung.'});
  const u=currentUser(req);if(!u)return json(res,401,{ok:false,error:'Silakan masuk terlebih dahulu.'});
  if(tooMany('sup|'+u.email,20,6e4))return json(res,429,{ok:false,error:'Terlalu cepat. Tunggu sebentar lalu kirim lagi.'});
  const text=supClean(b.text);if(!text)return json(res,400,{ok:false,error:'Tulis pesan terlebih dahulu.'});
  try{const m=await supAdd(u.email,'user',u.email,text);
   if(process.env.CONTACT_TO)sendMail({to:process.env.CONTACT_TO,subject:'[FOR-X] Chat bantuan baru dari '+(u.name||u.email),text:u.name+' <'+u.email+'>:\n\n'+text+'\n\nBalas di Panel Admin > Chat Bantuan.',html:'<p><b>'+String(u.name||'').replace(/[<>&]/g,'')+'</b> ('+u.email.replace(/[<>&]/g,'')+')</p><p style="white-space:pre-wrap">'+text.replace(/[<>&]/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]))+'</p><p>Balas di Panel Admin &gt; Chat Bantuan.</p>'}).catch(e=>console.error('[support-mail]',e&&e.message));
   return json(res,201,{ok:true,message:m})
  }catch(e){console.error('[support POST]',e.message);return json(res,503,{ok:false,error:'Pesan belum dapat dikirim. Coba lagi.'})}}
 if(ep==='/api/contact'){
  /* Formulir Hubungi Kami (kontak.html -> API.contact). Pesan disimpan di tabel Supabase contact_messages (lihat supabase-contact.sql),
     dan dikirim ke email CONTACT_TO (opsional, di .env) lewat mailer.js. */
  if(!sameOrigin(req))return json(res,403,{ok:false,error:'Asal permintaan tidak valid.'});
  if(req.method!=='POST')return json(res,405,{ok:false,error:'Metode tidak didukung.'});
  if(tooMany('contact|'+ip,5,6e5))return json(res,429,{ok:false,error:'Terlalu banyak pesan dari perangkat ini. Coba lagi dalam beberapa menit.'});
  if(b.website)return json(res,200,{ok:true});   /* kolom jebakan bot */
  const name=String(b.name||'').trim(),email=String(b.email||'').trim().toLowerCase(),message=String(b.message||'').trim(),topic=String(b.topic||'').trim().slice(0,60);
  if(name.length<2||name.length>60)return json(res,400,{ok:false,error:'Nama wajib diisi (2 sampai 60 karakter).'});
  if(!/^\S+@\S+\.\S+$/.test(email)||email.length>254)return json(res,400,{ok:false,error:'Masukkan alamat email yang valid.'});
  if(message.length<10)return json(res,400,{ok:false,error:'Pesan minimal 10 karakter.'});
  if(message.length>2000)return json(res,400,{ok:false,error:'Pesan maksimal 2000 karakter.'});
  const sb=supabaseAuth();
  if(sb){
   const {error}=await sb.admin.from('contact_messages').insert({name,email,topic,message,ip:String(ip||'').slice(0,64)});
   if(error){console.error('[contact-supabase]',error.code||'',error.message);return json(res,503,{ok:false,error:'Pesan belum dapat disimpan. Coba lagi atau hubungi kami lewat email.'})}
  }else{   /* mode lokal (AUTH_PROVIDER=local): simpan ke file JSON */
   const FC=FCONTACT,list=load(FC,[]);
   list.push({id:crypto.randomBytes(6).toString('hex'),name,email,topic,message,ip,t:Date.now(),read:false});
   try{save(FC,list.slice(-2000))}catch(e){console.error('[contact-save]',e.message);return json(res,503,{ok:false,error:'Pesan belum dapat disimpan. Coba lagi atau hubungi kami lewat email.'})}
  }
  if(process.env.CONTACT_TO){
   const eh=x=>String(x).replace(/[<>&"]/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;'}[c]));
   sendMail({to:process.env.CONTACT_TO,subject:'[FOR-X] Pesan baru: '+(topic||'Umum'),
    text:'Dari: '+name+' <'+email+'>\nTopik: '+topic+'\n\n'+message,
    html:'<p><b>Dari:</b> '+eh(name)+' &lt;'+eh(email)+'&gt;<br><b>Topik:</b> '+eh(topic)+'</p><p style="white-space:pre-wrap">'+eh(message)+'</p>'}).catch(e=>console.error('[contact-mail]',e&&e.message))}
  return json(res,201,{ok:true})}
 if(ep==='/api/register'){
  if(tooMany('reg|'+ip,10,36e5))return json(res,429,{ok:false,error:'Terlalu banyak pendaftaran dari perangkat ini. Coba lagi nanti.'});
  const name=String(b.name||'').trim(),email=String(b.email||'').trim().toLowerCase(),pw=String(b.password||''),phone=String(b.phone||'').replace(/[\s\-().]/g,'');
  if(name.length<2||name.length>60)return json(res,400,{ok:false,error:'Nama lengkap wajib diisi (2 sampai 60 karakter).'});
  if(!/^\S+@\S+\.\S+$/.test(email)||email.length>254)return json(res,400,{ok:false,error:'Alamat email tidak valid.'});
  if(!/^(\+?62|0)?8\d{7,13}$/.test(phone))return json(res,400,{ok:false,error:'Nomor telepon/WhatsApp tidak valid.'});
  {const pe=pwCheck(pw);if(pe)return json(res,400,{ok:false,error:pe})}
  if(b.terms!==true)return json(res,400,{ok:false,error:'Anda harus menyetujui Syarat & Ketentuan.'});
  const sb=supabaseAuth();
  if(sb){
   if(users[email])return json(res,409,{ok:false,error:'Email ini sudah terdaftar. Silakan masuk.'});
   const {data,error}=await sb.public.auth.signUp({email,password:pw,options:{emailRedirectTo:SITE_URL+'/masuk.html',data:{name,full_name:name,phone}}});
   if(error)return json(res,error.status||400,{ok:false,error:authErrId(error)});
   if(!data.user)return json(res,400,{ok:false,error:'Registrasi belum berhasil. Silakan coba lagi.'});
   /* Email sudah terdaftar & terkonfirmasi: Supabase mengembalikan pengguna palsu dengan identities kosong. Jangan buat profil untuknya. */
   if(Array.isArray(data.user.identities)&&data.user.identities.length===0)return json(res,409,{ok:false,error:'Email ini sudah terdaftar. Silakan masuk.'});
   const {error:profileError}=await sb.admin.from('profiles').upsert({id:data.user.id,name,full_name:name,phone,role:'member',updated_at:new Date().toISOString()},{onConflict:'id'});
   if(profileError){console.error('[supabase-register-profile]',profileError.message);return json(res,503,{ok:false,error:'Akun terbuat, tetapi profil belum tersimpan. Hubungi admin FOR-X.'});}
   users[email]={name,phone,role:'member',authId:data.user.id,created:new Date().toISOString()};saveUsers();
   if(data.session){const cookie=startSession(req,res,email);return json(res,201,{ok:true,user:publicUser({...users[email],email})},cookie)}
   return json(res,201,{ok:true,requiresEmailConfirmation:true,message:'Pendaftaran berhasil. Periksa email untuk konfirmasi sebelum masuk.'});
  }
  if(users[email])return json(res,409,{ok:false,error:'Email ini sudah terdaftar. Silakan masuk.'});
  const salt=crypto.randomBytes(16).toString('hex');
  users[email]={name,phone,salt,hash:await hashPw(pw,salt),role:'member',created:new Date().toISOString()};saveUsers();
  return json(res,201,{ok:true,user:publicUser({...users[email],email})},startSession(req,res,email))}
 if(ep==='/api/login'){
  const email=String(b.email||'').trim().toLowerCase(),pw=String(b.password||''),key='login|'+ip+'|'+email;
  if(!email||!pw||email.length>254||pw.length>128)return json(res,401,{ok:false,error:'Email atau kata sandi salah.'});
  if(tooMany('login-ip|'+ip,30,6e5)||tooMany(key,5,6e5))return json(res,429,{ok:false,error:'Terlalu banyak percobaan. Coba lagi dalam beberapa menit.'});
  const sb=supabaseAuth();
  if(sb){
   /* 1) coba langsung ke Supabase (tanpa memindai seluruh daftar pengguna) */
   const result=await establishSupabaseSession(req,res,email,pw);
   if(result.ok){resetHits(key);return json(res,200,{ok:true,user:publicUser(result.user)},result.cookie)}
   if(result.code==='email_not_confirmed')return json(res,403,{ok:false,code:'email_not_confirmed',error:'Email belum dikonfirmasi. Buka email konfirmasi dari FOR-X, lalu masuk kembali.'});
   if(result.code==='over_request_rate_limit'||result.status===429)return json(res,429,{ok:false,error:'Terlalu banyak percobaan. Coba lagi dalam beberapa menit.'});
   /* 2) akun lama (hanya di users.json, belum punya akun Auth): verifikasi hash scrypt lokal sekali, lalu buat akun Auth dengan sandi yang sama */
   const legacy=users[email];
   const wrong=()=>json(res,401,{ok:false,error:'Email atau kata sandi salah. Jika akun Anda dimigrasikan, gunakan "Lupa kata sandi?" untuk membuat sandi baru.'});
   if(!legacy||!legacy.salt||!legacy.hash||legacy.authId)return wrong();
   const h=await hashPw(pw.slice(0,128),legacy.salt);
   if(h.length!==legacy.hash.length||!crypto.timingSafeEqual(Buffer.from(h,'hex'),Buffer.from(legacy.hash,'hex')))return wrong();
   const {data:created,error:createError}=await sb.admin.auth.admin.createUser({email,password:pw,email_confirm:true,user_metadata:{name:legacy.name||'',full_name:legacy.name||'',phone:legacy.phone||'',legacy_import:true}});
   if(createError||!created.user){
    if(createError&&(createError.code==='email_exists'||/already (been )?registered/i.test(createError.message||'')))return wrong();   /* sudah ada di Auth dengan sandi lain */
    console.error('[supabase-legacy-upgrade]',createError?.message);
    return json(res,503,{ok:false,error:'Akun lama belum dapat disambungkan ke Supabase. Hubungi admin FOR-X.'})}
   try{await syncSupabaseProfile(sb.admin,created.user,{name:legacy.name,full_name:legacy.name,phone:legacy.phone,role:legacy.role||'member'});}catch(e){console.error('[supabase-legacy-profile]',e.message);return json(res,503,{ok:false,error:'Akun Auth terbuat, tetapi profil belum tersinkron. Hubungi admin FOR-X.'});}
   const r2=await establishSupabaseSession(req,res,email,pw);
   if(!r2.ok)return json(res,503,{ok:false,error:'Akun berhasil disambungkan, tetapi login belum selesai. Coba masuk kembali.'});
   resetHits(key);return json(res,200,{ok:true,user:publicUser(r2.user)},r2.cookie);
  }
  /* mode lokal (AUTH_PROVIDER=local) */
  const u=users[email],h=await hashPw(pw.slice(0,128),u&&u.salt?u.salt:DUMMY_SALT);
  if(!u||!u.hash||h.length!==u.hash.length||!crypto.timingSafeEqual(Buffer.from(h,'hex'),Buffer.from(u.hash,'hex')))return json(res,401,{ok:false,error:'Email atau kata sandi salah.'});
  resetHits(key);return json(res,200,{ok:true,user:publicUser({...u,email})},startSession(req,res,email))}
 if(ep==='/api/forgot-password'){
  if(!sameOrigin(req))return json(res,403,{ok:false,error:'Asal permintaan tidak valid.'});
  const email=String(b.email||'').trim().toLowerCase();
  if(!/^\S+@\S+\.\S+$/.test(email)||email.length>254)return json(res,400,{ok:false,error:'Masukkan alamat email yang valid.'});
  if(tooMany('forgot-ip|'+ip,10,36e5)||tooMany('forgot|'+email,3,36e5))return json(res,429,{ok:false,error:'Terlalu banyak permintaan. Coba lagi dalam satu jam.'});
  sendResetEmail(email).catch(e=>console.error('[forgot-password]',e&&e.message));
  /* Jawaban selalu sama, apa pun status emailnya, supaya tidak bisa dipakai menebak email yang terdaftar. */
  return json(res,200,{ok:true,message:'Jika email terdaftar, link reset kata sandi sudah dikirim. Periksa kotak masuk dan folder spam.'})}
 if(ep==='/api/reset-password'){
  if(!sameOrigin(req))return json(res,403,{ok:false,error:'Asal permintaan tidak valid.'});
  if(tooMany('reset|'+ip,10,6e5))return json(res,429,{ok:false,error:'Terlalu banyak percobaan. Coba lagi dalam beberapa menit.'});
  const th=String(b.token_hash||''),pw=String(b.password||'');
  const badLink={ok:false,code:'bad_link',error:'Link reset tidak valid atau sudah kedaluwarsa. Silakan minta link baru.'};
  if(!/^[A-Za-z0-9_-]{20,200}$/.test(th))return json(res,400,badLink);
  {const pe=pwCheck(pw);if(pe)return json(res,400,{ok:false,error:pe})}
  const sb=supabaseAuth();
  if(!sb)return json(res,503,{ok:false,error:'Reset kata sandi lewat email tidak tersedia.'});
  const {data:v,error:ve}=await sb.public.auth.verifyOtp({token_hash:th,type:'recovery'});   /* sekali pakai */
  if(ve||!v||!v.user)return json(res,400,badLink);
  const {error:ue}=await sb.admin.auth.admin.updateUserById(v.user.id,{password:pw});
  if(ue){console.error('[reset-password]',ue.code||'',ue.message);
   const why=ue.code==='same_password'?'Kata sandi baru tidak boleh sama dengan yang lama.':ue.code==='weak_password'?'Kata sandi terlalu lemah.':'Kata sandi belum dapat diperbarui.';
   return json(res,422,{ok:false,code:'update_failed',error:why+' Minta link reset baru lalu coba lagi.'})}
  const em=String(v.user.email||'').toLowerCase();
  /* cabut semua sesi lama: sesi Supabase + sesi cookie lokal + sandi hash lokal (jika ada) */
  if(v.session&&v.session.access_token){try{await sb.admin.auth.admin.signOut(v.session.access_token,'global')}catch(e){}}
  if(users[em]){users[em].salt=crypto.randomBytes(16).toString('hex');users[em].hash=await hashPw(pw,users[em].salt);saveUsers()}
  for(const k of Object.keys(sess))if(sess[k].email===em)delete sess[k];saveSess();
  resetHits('login|'+ip+'|'+em);
  return json(res,200,{ok:true})}
 if(ep==='/api/profile'||ep==='/api/password'||ep==='/api/logout-all'||ep==='/api/sessions/revoke'){
  const u=currentUser(req);if(!u)return json(res,401,{ok:false,error:'Sesi berakhir. Silakan masuk lagi.'});
  const rec=users[u.email];
  if(ep==='/api/profile'){
   const name=String(b.name||'').trim(),phone=String(b.phone||'').replace(/[\s\-().]/g,'');
   if(name.length<2||name.length>60)return json(res,400,{ok:false,error:'Nama lengkap wajib diisi (2 sampai 60 karakter).'});
   if(!/^(\+?62|0)?8\d{7,13}$/.test(phone))return json(res,400,{ok:false,error:'Nomor telepon/WhatsApp tidak valid.'});
   const sb=supabaseAuth();
   if(sb){const authUser=await findSupabaseUser(sb.admin,u.email);if(!authUser)return json(res,409,{ok:false,error:'Akun Auth belum ditemukan. Hubungi admin FOR-X.'});
    const {error}=await sb.admin.auth.admin.updateUserById(authUser.id,{user_metadata:{...(authUser.user_metadata||{}),name,full_name:name,phone}});
    if(error)return json(res,503,{ok:false,error:'Profil Auth tidak dapat diperbarui.'});
    const {error:pe}=await sb.admin.from('profiles').upsert({id:authUser.id,name,full_name:name,phone,role:rec.role||'member',updated_at:new Date().toISOString()},{onConflict:'id'});
    if(pe)return json(res,503,{ok:false,error:'Profil database tidak dapat diperbarui.'});
   }
   rec.name=name;rec.phone=phone;saveUsers();return json(res,200,{ok:true,user:publicUser({...rec,email:u.email})})}
  if(ep==='/api/password'){
   const cur=String(b.current||'').slice(0,128),pw=String(b.password||'');
   if(tooMany('pw|'+u.email,5,6e5))return json(res,429,{ok:false,error:'Terlalu banyak percobaan. Coba lagi dalam beberapa menit.'});
   {const pe=pwCheck(pw);if(pe)return json(res,400,{ok:false,error:pe})}
   if(pw===cur)return json(res,400,{ok:false,error:'Kata sandi baru tidak boleh sama dengan yang lama.'});
   const sb=supabaseAuth();
   if(sb){const {data:authData,error:signError}=await sb.public.auth.signInWithPassword({email:u.email,password:cur});
    if(signError||!authData.user)return json(res,401,{ok:false,error:'Kata sandi saat ini salah.'});
    const {error:updateError}=await sb.admin.auth.admin.updateUserById(authData.user.id,{password:pw});
    if(updateError)return json(res,updateError.code==='weak_password'||updateError.code==='same_password'?422:503,{ok:false,error:updateError.code==='weak_password'?PW_RULE:updateError.code==='same_password'?'Kata sandi baru tidak boleh sama dengan yang lama.':'Kata sandi tidak dapat diperbarui. Coba lagi.'});
   }else{
    const h=await hashPw(cur,rec.salt);if(!rec.hash||!crypto.timingSafeEqual(Buffer.from(h,'hex'),Buffer.from(rec.hash,'hex')))return json(res,401,{ok:false,error:'Kata sandi saat ini salah.'});
   }
   rec.salt=crypto.randomBytes(16).toString('hex');rec.hash=await hashPw(pw,rec.salt);saveUsers();
   const keep=sha(cookieOf(req,'sid'));for(const k of Object.keys(sess))if(sess[k].email===u.email&&k!==keep)delete sess[k];saveSess();
   resetHits('pw|'+u.email);return json(res,200,{ok:true})}
  if(ep==='/api/sessions/revoke'){const id=String(b.id||''),cur=sha(cookieOf(req,'sid'));
   if(!/^[0-9a-f]{12}$/.test(id))return json(res,400,{ok:false,error:'ID sesi tidak valid.'});
   const key=Object.keys(sess).find(k=>k.startsWith(id)&&sess[k].email===u.email&&k!==cur);
   if(!key)return json(res,404,{ok:false,error:'Sesi tidak ditemukan.'});delete sess[key];saveSess();return json(res,200,{ok:true})}
  for(const k of Object.keys(sess))if(sess[k].email===u.email)delete sess[k];saveSess();
  return json(res,200,{ok:true},{'Set-Cookie':`sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${SECURE?'; Secure':''}`})}
 return json(res,404,{ok:false,error:'Endpoint tidak ditemukan.'});
 }catch(e){if(e&&e.code&&e.msg)return json(res,e.code,{ok:false,error:e.msg});console.error(e);return json(res,500,{ok:false,error:'Terjadi kesalahan di server.'})}}

/* ---------- Supabase content adapters ---------- */
function eventFromDb(row){return {id:row.id,title:row.title,type:row.type,desc:row.description||'',speaker:row.speaker||'',place:row.place||'',link:row.link||'',start:row.start_at,end:row.end_at,status:row.status,created:row.created,updated:row.updated,by:row.created_by||''}}
function eventToDb(v){return {title:v.title,type:v.type,description:v.desc,speaker:v.speaker,place:v.place,link:v.link,start_at:v.start,end_at:v.end,status:v.status}}
function supabaseContent(){return supabaseAuth().admin}

/* ---------- sinyal VIP ---------- */
/* Admin membuat sinyal lewat panel admin; semua member yang sudah login membacanya lewat GET /api/signals. Data: data/signals.json */
const FSIG=path.join(DATA,'signals.json');
let signals=load(FSIG,[]);
const saveSignals=()=>save(FSIG,signals);
const SIG_STATUS=['aktif','tp','sl','batal'],SIG_TF=['','M5','M15','M30','H1','H4','D1'];
const sigPrice=v=>{const x=String(v??'').trim().replace(',','.');return /^\d{1,7}(\.\d{1,6})?$/.test(x)&&+x>0?x:null};
function parseSignal(b){
 const pair=String(b.pair||'').trim().toUpperCase().replace(/\s+/g,''),side=String(b.side||'').toUpperCase(),tf=String(b.tf||'').toUpperCase(),note=String(b.note||'').trim().slice(0,300);
 if(!/^[A-Z0-9\/._-]{3,12}$/.test(pair))return{error:'Pair tidak valid (contoh: XAUUSD atau EUR/USD).'};
 if(side!=='BUY'&&side!=='SELL')return{error:'Arah harus BUY atau SELL.'};
 if(!SIG_TF.includes(tf))return{error:'Timeframe tidak valid.'};
 const entry=sigPrice(b.entry),sl=sigPrice(b.sl);
 if(!entry)return{error:'Entry wajib diisi dengan angka yang valid.'};
 if(!sl)return{error:'Stop loss wajib diisi dengan angka yang valid.'};
 const raw=(Array.isArray(b.tps)?b.tps:[]).slice(0,3).map(x=>String(x??'').trim()).filter(Boolean),tps=raw.map(sigPrice);
 if(!tps.length||tps.some(x=>!x))return{error:'Isi minimal TP1 dengan angka yang valid.'};
 const rawTo=b.entry_to==null?'':String(b.entry_to).trim(),entryTo=rawTo?sigPrice(rawTo):null;   /* "Entry sampai": opsional, membentuk zona entry entry..entry_to */
 if(rawTo&&!entryTo)return{error:'Entry sampai harus berupa angka yang valid.'};
 const e=+entry,l=+sl,t=tps.map(Number),lo=entryTo?Math.min(e,+entryTo):e,hi=entryTo?Math.max(e,+entryTo):e;
 if(side==='BUY'&&!(l<lo&&t.every(x=>x>hi)))return{error:'Untuk BUY: stop loss harus di bawah zona entry dan semua TP di atas zona entry.'};
 if(side==='SELL'&&!(l>hi&&t.every(x=>x<lo)))return{error:'Untuk SELL: stop loss harus di atas zona entry dan semua TP di bawah zona entry.'};
 const status=b.status==null?null:String(b.status);
 if(status!==null&&!SIG_STATUS.includes(status))return{error:'Status tidak valid.'};
 const v={pair,side,tf,entry,sl,tps,note};if(entryTo)v.entry_to=entryTo;
 return{v,status}}
/* ---------- Channel penerima sinyal (webhook) ----------
   FOR-X Signal Provider mengirim sinyal ke situs ini lewat:  POST /api/channel/<SIGNAL_CHANNEL_ID>/signal
   Header: Authorization: Bearer <SIGNAL_CHANNEL_SECRET>   |   Content-Type: application/json
   Sinyal yang masuk divalidasi dengan parseSignal() yang sama dengan Panel Admin lalu langsung tampil di Sinyal VIP. */
const safeEq=(a,b)=>{const x=crypto.createHash('sha256').update(String(a)).digest(),y=crypto.createHash('sha256').update(String(b)).digest();return crypto.timingSafeEqual(x,y)};
const numOf=v=>{const m=String(v??'').replace(',','.').match(/\d+(\.\d+)?/);return m?m[0]:''};
const recentCh=new Map();
function fromChannelPayload(b){
 const g=(...k)=>{for(const x of k)if(b[x]!=null&&String(b[x]).trim()!=='')return b[x]};
 let note=String(g('note','notes','comment')||'').trim(),entry=g('entry','price','entry_price');
 const lo=g('entry_low','entryLow','entry_from'),hi=g('entry_high','entryHigh','entry_to');
 let range=null;
 if(lo!=null&&hi!=null)range=[numOf(lo),numOf(hi)];
 else if(typeof entry==='string'&&/\d\s*[-–—~]\s*\d/.test(entry)){const m=entry.replace(/,/g,'.').match(/\d+(\.\d+)?/g);if(m&&m.length>=2)range=[m[0],m[1]]}
 if(range&&range[0]&&range[1]){
  const dp=Math.max((range[0].split('.')[1]||'').length,(range[1].split('.')[1]||'').length);
  entry=((+range[0]+ +range[1])/2).toFixed(dp);
  note=('Zona entry '+range[0]+' - '+range[1]+(note?'. '+note:'')).slice(0,300)}
 let tps=Array.isArray(b.tps)?b.tps:Array.isArray(b.tp)?b.tp:[g('tp1','tp','take_profit'),g('tp2'),g('tp3')];
 tps=tps.map(x=>x==null?'':numOf(x)).filter(Boolean);
 const side=String(g('side','direction','action','type')||'').toUpperCase().includes('SELL')?'SELL':String(g('side','direction','action','type')||'').toUpperCase().includes('BUY')?'BUY':'';
 return{pair:g('pair','symbol','instrument'),side,tf:g('tf','timeframe')||'',entry:range?entry:numOf(entry),sl:numOf(g('sl','stop_loss','stoploss')),tps,note}}
async function channelIngest(req,res,ep,ip){
 const id=process.env.SIGNAL_CHANNEL_ID,secret=process.env.SIGNAL_CHANNEL_SECRET;
 const m=/^\/api\/channel\/([^\/]+)\/signal$/.exec(ep);
 if(!id||!secret||!m||!safeEq(decodeURIComponent(m[1]),id))return json(res,404,{ok:false,error:'Channel tidak ditemukan.'});
 if(req.method!=='POST')return json(res,405,{ok:false,error:'Gunakan POST.'});
 if(tooMany('chan|'+ip,60,6e4))return json(res,429,{ok:false,error:'Terlalu banyak permintaan.'});
 const auth=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'')||String(req.headers['x-channel-secret']||'');
 if(!auth||!safeEq(auth,secret)){return json(res,401,{ok:false,error:'Kunci channel tidak valid.'})}
 const b=await readBody(req);
 const r=parseSignal(fromChannelPayload(b));if(r.error)return json(res,400,{ok:false,error:r.error});
 const key=JSON.stringify(r.v),now=Date.now(),prev=recentCh.get(key);
 if(prev&&now-prev<12e4)return json(res,200,{ok:true,duplicate:true});   /* kirim ulang yang sama dalam 2 menit diabaikan */
 recentCh.set(key,now);for(const [k,t] of recentCh)if(now-t>12e4)recentCh.delete(k);
 const iso=new Date().toISOString(),row={id:crypto.randomBytes(6).toString('hex'),...r.v,status:'aktif',created:iso,updated:iso,created_by:'channel:'+id};
 const {data,error}=await supabaseContent().from('signals').insert(row).select('id,pair,side,tf,entry,sl,tps,note,status,created,updated').single();
 if(error){console.error('[channel signal INSERT]',error.message);recentCh.delete(key);return json(res,503,{ok:false,error:'Sinyal gagal disimpan.'})}
 return json(res,201,{ok:true,signal:data})}
/* pesan ramah bila tabel/kolom baru belum dibuat di Supabase (jalankan supabase-signal-channels.sql sekali) */
const migMsg=(e,fallback)=>{
 const raw=String(e&&(e.code||'')+' '+(e&&e.message||''));
 if(/PGRST20[45]|42P01|42703|schema cache|does not exist|Could not find/i.test(raw))return'Tabel/kolom channel belum ada di database. Jalankan file supabase-signal-channels.sql di Supabase SQL Editor (sekali saja), lalu coba lagi.';
 if(/42501|permission denied/i.test(raw))return'Akses ke tabel ditolak. Jalankan ulang supabase-signal-channels.sql (bagian GRANT) di Supabase SQL Editor, dan pastikan SUPABASE_SECRET_KEY di .env adalah secret/service_role key.';
 return fallback+(e&&e.message?' ['+(e.code?e.code+': ':'')+String(e.message).slice(0,160)+']':'')};
const chanIds=v=>[...new Set((Array.isArray(v)?v:[]).map(x=>String(x||'').trim()).filter(Boolean))].slice(0,30);
async function loadChannels(db,ids){   /* channel lengkap (dengan token) hanya untuk dipakai server */
 if(!ids.length)return{list:[]};
 const {data,error}=await db.from('signal_channels').select('*').in('id',ids);
 if(error)return{error};
 const by=Object.fromEntries((data||[]).map(c=>[c.id,c]));
 return{list:ids.map(i=>by[i]).filter(Boolean),missing:ids.filter(i=>!by[i])}}
const sentStat=l=>({okCount:(l||[]).filter(x=>x.ok).length,total:(l||[]).length});   /* bukan 'ok': kunci itu dipakai respons {ok:true} */

async function channelsAdmin(b,me,ip,res){
 const act=String(b.action||''),bad=m=>json(res,400,{ok:false,error:m}),db=supabaseContent();
 if(tooMany('sigch|'+me.email,30,6e4))return json(res,429,{ok:false,error:'Terlalu banyak permintaan. Coba sebentar lagi.'});
 if(act==='delete'){
  const id=String(b.id||'');if(!id)return bad('ID channel tidak valid.');
  const {data,error}=await db.from('signal_channels').delete().eq('id',id).select('id,kind,name,topic').maybeSingle();
  if(error){console.error('[supabase signal_channels DELETE]',error.message);return json(res,503,{ok:false,error:migMsg(error,'Channel gagal dihapus.')})}
  if(!data)return json(res,404,{ok:false,error:'Channel tidak ditemukan.'});
  logAdmin(me.email,'channel-delete',null,ip,{title:SIGCH.label(data)});return json(res,200,{ok:true})
 }
 if(act==='rename'){
  const name=String(b.name||'').replace(/\s+/g,' ').trim().slice(0,60);if(!name)return bad('Nama tidak boleh kosong.');
  const {data,error}=await db.from('signal_channels').update({name}).eq('id',String(b.id||'')).select('id,kind,name,target,topic').maybeSingle();
  if(error)return json(res,503,{ok:false,error:migMsg(error,'Nama gagal diubah.')});
  if(!data)return json(res,404,{ok:false,error:'Channel tidak ditemukan.'});
  return json(res,200,{ok:true,channel:SIGCH.publicChannel(data)})
 }
 if(act!=='add')return bad('Tindakan tidak valid.');
 const r=SIGCH.parseChannel(b);if(r.error)return bad(r.error);
 const v=r.v;
 if(v.kind==='telegram'&&!v.token){   /* pakai ulang token bot dari channel Telegram yang sudah tersimpan */
  const {data,error}=await db.from('signal_channels').select('token,kind').eq('id',String(b.copyFrom||'')).maybeSingle();
  if(error)return json(res,503,{ok:false,error:migMsg(error,'Channel gagal dibaca.')});
  if(!data||data.kind!=='telegram'||!data.token)return bad('Token bot wajib diisi.');
  v.token=data.token}
 const {data:all,error:le}=await db.from('signal_channels').select('id,kind,target,topic');
 if(le){console.error('[supabase signal_channels READ]',le.code,le.message);return json(res,503,{ok:false,error:migMsg(le,'Channel gagal dibaca.')})}
 if((all||[]).length>=30)return bad('Maksimal 30 channel.');
 if((all||[]).some(c=>c.kind===v.kind&&c.target===v.target&&(c.topic||'')===v.topic))return bad('Channel ini sudah ada.');
 const chk=await SIGCH.verify(v);if(!chk.ok)return bad(chk.error);
 if(v.kind==='discord'&&!v.name)return bad('Isi Nama channel. Webhook Discord hanya memberi nama webhook, bukan nama channel.');
 v.name=v.name||chk.title||'Telegram';
 const row={id:crypto.randomBytes(6).toString('hex'),...v,created:new Date().toISOString(),created_by:me.email};
 const {error}=await db.from('signal_channels').insert(row);
 if(error){console.error('[supabase signal_channels INSERT]',error.message);return json(res,503,{ok:false,error:migMsg(error,'Channel gagal disimpan.')})}
 logAdmin(me.email,'channel-add',null,ip,{title:SIGCH.label(row)});return json(res,201,{ok:true,channel:SIGCH.publicChannel(row)})
}

async function signalsAdmin(b,me,ip,res){
 const act=String(b.action||''),bad=m=>json(res,400,{ok:false,error:m}),db=supabaseContent();
 const msgOf=()=>String(b.message==null?'':b.message).replace(/\r/g,'').trim();
 const getSig=async()=>{const {data,error}=await db.from('signals').select('*').eq('id',String(b.id||'')).maybeSingle();return{data,error}};
 if(act==='delete'){
  const id=String(b.id||'');if(!id)return bad('ID sinyal tidak valid.');
  const cur=await getSig();
  if(cur.error){console.error('[supabase signals DELETE read]',cur.error.message);return json(res,503,{ok:false,error:'Sinyal gagal dibaca dari database.'})}
  if(!cur.data)return json(res,404,{ok:false,error:'Sinyal tidak ditemukan.'});
  let purged=0,purgeFail=0;
  if(b.purge){   /* hapus juga pesan di channel (bila channel & ID pesan masih ada; Telegram hanya mengizinkan < 48 jam) */
   const sent=(cur.data.sent||[]).filter(x=>x.ok&&x.mid),ch=await loadChannels(db,sent.map(x=>x.id));
   if(!ch.error)for(const c of ch.list){const x=sent.find(y=>y.id===c.id),r=await SIGCH.deleteOne(c,x.mid);r.ok?purged++:purgeFail++}
  }
  const {error}=await db.from('signals').delete().eq('id',id);
  if(error){console.error('[supabase signals DELETE]',error.message);return json(res,503,{ok:false,error:'Sinyal gagal dihapus dari database.'})}
  logAdmin(me.email,'signal-delete',null,ip,{pair:cur.data.pair,side:cur.data.side});return json(res,200,{ok:true,purged,purgeFail})
 }
 if(act==='recap'){   /* kirim teks rekap (otomatis atau kustom) ke channel terpilih; tidak disimpan sebagai sinyal */
  if(tooMany('sigsend|'+me.email,20,6e4))return json(res,429,{ok:false,error:'Terlalu banyak pengiriman. Coba sebentar lagi.'});
  const message=msgOf(),ids=chanIds(b.channels);
  if(!message)return bad('Isi rekap masih kosong.');if(message.length>3500)return bad('Rekap terlalu panjang (maks. 3500 karakter).');
  if(!ids.length)return bad('Pilih minimal satu channel.');
  const ch=await loadChannels(db,ids);if(ch.error)return json(res,503,{ok:false,error:migMsg(ch.error,'Channel gagal dibaca.')});
  if(ch.missing.length)return bad('Sebagian channel sudah dihapus. Muat ulang halaman.');
  const results=await SIGCH.fanOut(ch.list,message);
  logAdmin(me.email,'signal-recap',null,ip,{title:sentStat(results).okCount+'/'+results.length+' channel'});
  return json(res,200,{ok:true,results,...sentStat(results)})
 }
 if(act==='resend'){   /* kirim ulang ke channel yang gagal (atau channel yang dipilih) */
  if(tooMany('sigsend|'+me.email,20,6e4))return json(res,429,{ok:false,error:'Terlalu banyak pengiriman. Coba sebentar lagi.'});
  const cur=await getSig();if(cur.error)return json(res,503,{ok:false,error:'Sinyal gagal dibaca dari database.'});
  if(!cur.data)return json(res,404,{ok:false,error:'Sinyal tidak ditemukan.'});
  const sent=Array.isArray(cur.data.sent)?cur.data.sent:[],ids=chanIds(b.channels).length?chanIds(b.channels):sent.filter(x=>!x.ok).map(x=>x.id);
  if(!ids.length)return bad('Tidak ada channel yang perlu dikirim ulang.');
  const text=cur.data.message||'';if(!text)return bad('Sinyal ini tidak punya teks pesan untuk dikirim ulang.');
  const ch=await loadChannels(db,ids);if(ch.error)return json(res,503,{ok:false,error:migMsg(ch.error,'Channel gagal dibaca.')});
  if(!ch.list.length)return bad('Channel sudah dihapus.');
  const results=await SIGCH.fanOut(ch.list,text),merged=sent.filter(x=>!results.some(r=>r.id===x.id)).concat(results);
  const {data,error}=await db.from('signals').update({sent:merged,updated:new Date().toISOString()}).eq('id',cur.data.id).select('*').single();
  if(error){console.error('[supabase signals RESEND]',error.message);return json(res,503,{ok:false,error:'Hasil kirim ulang gagal disimpan.'})}
  logAdmin(me.email,'signal-resend',null,ip,{pair:data.pair,side:data.side});return json(res,200,{ok:true,signal:data,...sentStat(results)})
 }
 if(act==='result'){   /* Update hasil (TP/SL/batal/aktif); opsional balas pesan asli di channel */
  if(tooMany('sigsend|'+me.email,20,6e4))return json(res,429,{ok:false,error:'Terlalu banyak pengiriman. Coba sebentar lagi.'});
  const st=String(b.status||'');if(!SIG_STATUS.includes(st))return bad('Status tidak valid.');
  const cur=await getSig();if(cur.error)return json(res,503,{ok:false,error:'Sinyal gagal dibaca dari database.'});
  if(!cur.data)return json(res,404,{ok:false,error:'Sinyal tidak ditemukan.'});
  const message=msgOf();let results=[];
  if(b.notify){
   if(!message)return bad('Isi pesan update masih kosong.');if(message.length>3500)return bad('Pesan terlalu panjang.');
   const sent=(cur.data.sent||[]).filter(x=>x.ok),ch=await loadChannels(db,sent.map(x=>x.id));
   if(ch.error)return json(res,503,{ok:false,error:migMsg(ch.error,'Channel gagal dibaca.')});
   if(!ch.list.length)return bad('Tidak ada channel tujuan yang masih tersedia untuk sinyal ini.');
   results=await SIGCH.fanOut(ch.list,message,Object.fromEntries(sent.map(x=>[x.id,x.mid])));
  }
  const {data,error}=await db.from('signals').update({status:st,updated:new Date().toISOString()}).eq('id',cur.data.id).select('*').single();
  if(error){console.error('[supabase signals RESULT]',error.message);return json(res,503,{ok:false,error:'Hasil sinyal gagal disimpan.'})}
  logAdmin(me.email,'signal-update',null,ip,{pair:data.pair,side:data.side,status:data.status});return json(res,200,{ok:true,signal:data,notified:results.length?sentStat(results):null})
 }
 if(act==='send'){   /* sinyal baru: simpan (tampil di dashboard member) lalu kirim ke channel terpilih */
  if(tooMany('sigsend|'+me.email,20,6e4))return json(res,429,{ok:false,error:'Terlalu banyak pengiriman. Coba sebentar lagi.'});
  const r=parseSignal(b);if(r.error)return bad(r.error);
  const message=msgOf(),ids=chanIds(b.channels);
  if(message.length>3500)return bad('Pesan terlalu panjang (maks. 3500 karakter).');
  if(ids.length&&!message)return bad('Pesan preview masih kosong.');
  const ch=await loadChannels(db,ids);if(ch.error)return json(res,503,{ok:false,error:migMsg(ch.error,'Channel gagal dibaca.')});
  if(ids.length&&ch.missing.length)return bad('Sebagian channel sudah dihapus. Muat ulang halaman.');
  const now=new Date().toISOString(),row={id:crypto.randomBytes(6).toString('hex'),...r.v,status:'aktif',message,sent:[],created:now,updated:now,created_by:me.email};
  const ins=await db.from('signals').insert(row).select('*').single();
  if(ins.error){console.error('[supabase signals SEND insert]',ins.error.message);return json(res,503,{ok:false,error:migMsg(ins.error,'Sinyal gagal disimpan ke database.')})}
  let data=ins.data,results=[];
  if(ch.list.length){
   results=await SIGCH.fanOut(ch.list,message);
   const up=await db.from('signals').update({sent:results}).eq('id',row.id).select('*').single();
   if(up.error)console.error('[supabase signals SEND log]',up.error.message);else data=up.data;
  }
  logAdmin(me.email,'signal-create',null,ip,{pair:row.pair,side:row.side});
  return json(res,201,{ok:true,signal:{...data,sent:results},...sentStat(results)})
 }
 if(act!=='create'&&act!=='update')return bad('Tindakan tidak valid.');
 const r=parseSignal(b);if(r.error)return bad(r.error);const now=new Date().toISOString();
 if(act==='create'){
  const row={id:crypto.randomBytes(6).toString('hex'),...r.v,status:'aktif',created:now,updated:now,created_by:me.email};
  const {data,error}=await db.from('signals').insert(row).select('id,pair,side,tf,entry,sl,tps,note,status,created,updated').single();
  if(error){console.error('[supabase signals INSERT]',error.message);return json(res,503,{ok:false,error:'Sinyal gagal disimpan ke database.'})}
  logAdmin(me.email,'signal-create',null,ip,{pair:data.pair,side:data.side});return json(res,201,{ok:true,signal:data})
 }
 const patch={...r.v,updated:now};if(r.status)patch.status=r.status;
 const {data,error}=await db.from('signals').update(patch).eq('id',String(b.id||'')).select('id,pair,side,tf,entry,sl,tps,note,status,created,updated').maybeSingle();
 if(error){console.error('[supabase signals UPDATE]',error.message);return json(res,503,{ok:false,error:'Sinyal gagal diperbarui di database.'})}
 if(!data)return json(res,404,{ok:false,error:'Sinyal tidak ditemukan.'});
 logAdmin(me.email,'signal-update',null,ip,{pair:data.pair,side:data.side,status:data.status});return json(res,200,{ok:true,signal:data})
}

/* ---------- Event & Webinar ---------- */
/* Admin menambah event/webinar lewat Panel Admin; semua member yang sudah login membacanya lewat GET /api/events
   (halaman "Event & Webinar" dan notifikasi lonceng). Waktu disimpan sebagai ISO UTC, ditampilkan dalam WIB. Data: data/events.json */
const FEVT=path.join(DATA,'events.json');
let events=load(FEVT,[]);if(!Array.isArray(events))events=[];
const saveEvents=()=>save(FEVT,events);
const EVT_TYPE=['webinar','event'],EVT_STATUS=['jadwal','batal'];
const evtTime=v=>{const t=Date.parse(String(v||''));return Number.isFinite(t)&&t>Date.UTC(2020,0,1)&&t<Date.UTC(2100,0,1)?new Date(t).toISOString():null};
function parseEvent(b){
 const title=String(b.title||'').replace(/\s+/g,' ').trim(),type=String(b.type||'webinar').toLowerCase(),desc=String(b.desc||'').replace(/\r/g,'').trim().slice(0,1000),
  speaker=String(b.speaker||'').replace(/\s+/g,' ').trim().slice(0,80),place=String(b.place||'').replace(/\s+/g,' ').trim().slice(0,120),linkRaw=String(b.link||'').trim();
 if(title.length<3||title.length>120)return{error:'Judul wajib diisi (3 sampai 120 karakter).'};
 if(!EVT_TYPE.includes(type))return{error:'Jenis harus Webinar atau Event.'};
 const start=evtTime(b.start);if(!start)return{error:'Waktu mulai wajib diisi dengan tanggal yang valid.'};
 let end=null;if(String(b.end||'').trim()){end=evtTime(b.end);if(!end)return{error:'Waktu selesai tidak valid.'};if(Date.parse(end)<=Date.parse(start))return{error:'Waktu selesai harus setelah waktu mulai.'}}
 let link='';if(linkRaw){try{const u=new URL(linkRaw);if(u.protocol!=='https:'&&u.protocol!=='http:')throw 0;link=u.href.slice(0,500)}catch(e){return{error:'Link harus diawali http:// atau https:// dan berupa alamat yang valid.'}}}
 const status=b.status==null?null:String(b.status);if(status!==null&&!EVT_STATUS.includes(status))return{error:'Status tidak valid.'};
 return{v:{title,type,desc,speaker,place,link,start,end},status}}
async function eventsAdmin(b,me,ip,res){
 const act=String(b.action||''),bad=m=>json(res,400,{ok:false,error:m}),db=supabaseContent();
 if(act==='delete'){
  const id=String(b.id||'');if(!id)return bad('ID event tidak valid.');
  const {data,error}=await db.from('events').delete().eq('id',id).select('id,title').maybeSingle();
  if(error){console.error('[supabase events DELETE]',error.message);return json(res,503,{ok:false,error:'Event gagal dihapus dari database.'})}
  if(!data)return json(res,404,{ok:false,error:'Event tidak ditemukan.'});
  logAdmin(me.email,'event-delete',null,ip,{title:data.title});return json(res,200,{ok:true})
 }
 if(act!=='create'&&act!=='update')return bad('Tindakan tidak valid.');
 const r=parseEvent(b);if(r.error)return bad(r.error);const now=new Date().toISOString();
 if(act==='create'){
  const row={id:crypto.randomBytes(6).toString('hex'),...eventToDb({...r.v,status:'jadwal'}),created:now,updated:now,created_by:me.email};
  const {data,error}=await db.from('events').insert(row).select('*').single();
  if(error){console.error('[supabase events INSERT]',error.message);return json(res,503,{ok:false,error:'Event gagal disimpan ke database.'})}
  const event=eventFromDb(data);logAdmin(me.email,'event-create',null,ip,{title:event.title});return json(res,201,{ok:true,event})
 }
 const patch={...eventToDb(r.v),updated:now};if(r.status)patch.status=r.status;
 const {data,error}=await db.from('events').update(patch).eq('id',String(b.id||'')).select('*').maybeSingle();
 if(error){console.error('[supabase events UPDATE]',error.message);return json(res,503,{ok:false,error:'Event gagal diperbarui di database.'})}
 if(!data)return json(res,404,{ok:false,error:'Event tidak ditemukan.'});
 const event=eventFromDb(data);logAdmin(me.email,'event-update',null,ip,{title:event.title,status:event.status});return json(res,200,{ok:true,event})
}

/* ---------- pesan antar member (Forum Komunitas) ---------- */
/* Hanya satu grup obrolan (semua akun yang sudah masuk); pesan pribadi 1-lawan-1 dinonaktifkan, boleh dengan gambar; ada tanda dibaca. Data: data/chat.json, gambar: data/chat-images/ (tidak publik;
   hanya bisa dibuka lewat /api/chat/img/ oleh pengirim dan penerimanya). Email/telepon member tidak pernah dikirim ke member lain. */
const FCH=path.join(DATA,'chat.json'),CHIMG=path.join(DATA,'chat-images'),IMG_MAX=3*1024*1024;
fs.mkdirSync(CHIMG,{recursive:true});
const AVDIR=path.join(DATA,'avatars'),AV_MAX=400*1024;fs.mkdirSync(AVDIR,{recursive:true});   /* foto profil member, dipakai di Forum Komunitas */
let chat=load(FCH,null);if(!chat||!Array.isArray(chat.msgs))chat={msgs:[],reads:{},imgs:{}};chat.reads=chat.reads||{};chat.imgs=chat.imgs||{};chat.welcomed=chat.welcomed||{};chat.avs=chat.avs||{};
/* CHAT_STORE=supabase: chat, gambar, foto profil, dan log admin disimpan di Supabase (lihat store.js & supabase-storage-chat.sql).
   Bawaan: file lokal di data/ seperti sebelumnya. Hanya aktif bila Supabase Auth juga dipakai (bukan AUTH_PROVIDER=local). */
const USE_SB_STORE=process.env.CHAT_STORE==='supabase'&&process.env.AUTH_PROVIDER!=='local';
let STORE=null;
const MEM_MSGS=3000;   /* batas pesan di memori pada mode Supabase (semuanya tetap tersimpan di database) */
const chatState=()=>({reads:chat.reads,imgs:chat.imgs,welcomed:chat.welcomed,avs:chat.avs});
const saveChat=()=>{if(STORE)STORE.saveState(chatState());else save(FCH,chat)};
const trimMem=()=>{if(STORE&&chat.msgs.length>MEM_MSGS)chat.msgs.splice(0,chat.msgs.length-MEM_MSGS)};
async function initChatStore(){
 if(!USE_SB_STORE)return;
 const st=require('./store')(supabaseAuth().admin);
 const {msgs,state}=await st.load();
 chat.msgs=msgs;chat.reads=state.reads||{};chat.imgs=state.imgs||{};chat.welcomed=state.welcomed||{};chat.avs=state.avs||{};
 STORE=st;console.log(`[CHAT] Penyimpanan Supabase aktif (${msgs.length} pesan dimuat).`)}
/* File gambar/foto: lokal (data/...) atau bucket Supabase */
const fileBucket=dir=>dir===AVDIR?'avatars':'chat-images';
async function fileWrite(dir,name,buf,ext){if(STORE)return STORE.putFile(fileBucket(dir),name,buf,IMT[ext]);fs.writeFileSync(path.join(dir,name),buf)}
async function fileRead(dir,name){if(STORE)return STORE.getFile(fileBucket(dir),name);try{return fs.readFileSync(path.join(dir,name))}catch(e){return null}}
function fileDel(dir,name){if(STORE)return STORE.delFile(fileBucket(dir),name);try{fs.unlinkSync(path.join(dir,name))}catch(e){}}
async function sendFile(res,dir,name,ext){const buf=await fileRead(dir,name);if(!buf)return send(res,404,'Not Found');
 res.writeHead(200,{...SEC,'Content-Type':IMT[ext],'Content-Length':buf.length,'Cache-Control':'private, max-age=86400','Content-Disposition':'inline'});res.end(buf)}
const _uid=new Map(),uidOf=e=>{let v=_uid.get(e);if(!v){v=sha('fx-user|'+e).slice(0,16);_uid.set(e,v)}return v},emailOf=id=>Object.keys(users).find(e=>uidOf(e)===id);
const person=e=>e==='#bot'?{id:'bot',name:'FOR-X Bot',admin:false}:({id:uidOf(e),name:users[e]?users[e].name:'Akun dihapus',admin:!!(users[e]&&users[e].role==='admin')});
const IMT={png:'image/png',jpg:'image/jpeg',gif:'image/gif',webp:'image/webp'};
function sniff(b){if(b.length<12)return null;const s=b.toString('latin1',0,12);
 if(b[0]===0x89&&s.slice(1,4)==='PNG')return'png';if(b[0]===0xFF&&b[1]===0xD8&&b[2]===0xFF)return'jpg';if(s.slice(0,4)==='GIF8')return'gif';if(s.slice(0,4)==='RIFF'&&s.slice(8,12)==='WEBP')return'webp';return null}
function rawBody(req,max,big){big=big||'Gambar terlalu besar (maksimal 3 MB).';return new Promise((ok,no)=>{if(+req.headers['content-length']>max)return no({code:413,msg:big});
 let n=0,b=[];req.on('data',c=>{n+=c.length;if(n>max){no({code:413,msg:big});req.destroy()}else b.push(c)});
 req.on('end',()=>ok(Buffer.concat(b)));req.on('error',()=>no({code:400,msg:'Unggahan gagal.'}))})}
const GRP='#group',BOT='#bot',inConv=(m,a,b)=>(m.a===a&&m.b===b)||(m.a===b&&m.b===a);
/* Bot sambutan: satu kali per akun, saat akun itu masuk (atau baru daftar). Pesan masuk ke grup dan men-tag nama member. */
function welcomeBot(email){const u=users[email];if(!u||chat.welcomed[email])return;
 const name=String(u.name||'Member').replace(/\s+/g,' ').trim().slice(0,40)||'Member';
 const last=chat.msgs[chat.msgs.length-1],t=Math.max(Date.now(),last?last.t+1:0);
 const wm={id:crypto.randomBytes(6).toString('hex'),a:BOT,b:GRP,text:'Selamat datang @'+name+' di Forum Komunitas FOR-X. Jaga etika ya, dilarang SARA, SPAM dan Penipuan.',img:null,t,tg:email,tn:name};
 chat.msgs.push(wm);trimMem();chat.welcomed[email]=1;saveChat();
 if(STORE)STORE.insertMsg(wm).catch(e=>console.error('[chat] pesan sambutan gagal disimpan:',e.message))}
const outMsg=(m,me)=>({id:m.id,mine:m.a===me,text:m.text,img:m.img||null,t:m.t,name:m.b===GRP&&m.a!==me?person(m.a).name:undefined,admin:(m.b===GRP&&person(m.a).admin)||undefined,bot:m.a===BOT||undefined,tag:m.tn,tagMe:m.tg===me||undefined,uid:m.a===BOT?undefined:uidOf(m.a),av:(chat.avs[m.a]&&chat.avs[m.a].ext&&chat.avs[m.a].v)||undefined});
const lastOf=(m,M)=>({mine:m.a===M,who:m.b===GRP&&m.a!==M?person(m.a).name:'',text:m.text.slice(0,80),img:!!m.img,t:m.t});
async function chatAdmin(b,me,ip,res){const act=String(b.action||'');
 if(act==='delete'){const i=chat.msgs.findIndex(m=>m.id===String(b.id||'')&&m.b===GRP);if(i<0)return json(res,404,{ok:false,error:'Pesan tidak ditemukan.'});
  if(STORE){try{await STORE.deleteMsg(chat.msgs[i].id)}catch(e){console.error('[chat delete]',e.message);return json(res,503,{ok:false,error:'Pesan belum dapat dihapus. Coba lagi.'})}}
  const[m]=chat.msgs.splice(i,1);if(m.img&&chat.imgs[m.img]){await fileDel(CHIMG,m.img+'.'+chat.imgs[m.img].ext);delete chat.imgs[m.img]}
  saveChat();logAdmin(me.email,'chat-delete',m.a,ip);return json(res,200,{ok:true})}
 if(act==='mute'){const email=String(b.email||'').trim().toLowerCase(),t=users[email],on=b.on===true;if(!t)return json(res,404,{ok:false,error:'Pengguna tidak ditemukan.'});
  if(email===me.email||t.role==='admin')return json(res,400,{ok:false,error:'Akun admin tidak dapat dibatasi.'});
  if(on)t.muted=true;else delete t.muted;saveUsers();logAdmin(me.email,on?'chat-mute':'chat-unmute',email,ip);return json(res,200,{ok:true,muted:on})}
 return json(res,400,{ok:false,error:'Tindakan tidak valid.'})}
async function chatApi(req,res,url,ep,ip){
 const me=currentUser(req);if(!me)return json(res,401,{ok:false,error:'Belum masuk.'});
 const M=me.email,sub=ep.slice('/api/chat/'.length),post=req.method==='POST';
 if(post&&!sameOrigin(req))return json(res,403,{ok:false,error:'Asal permintaan tidak valid.'});
 if(req.method==='GET'){
  if(sub==='threads'){const g={last:null,unread:0};
   for(const m of chat.msgs){if(m.b!==GRP)continue;g.last=m;if(m.a!==M&&(m.a!==BOT||m.tg===M)&&m.t>(chat.reads[M+'>'+GRP]||0))g.unread++}
   const threads=[{group:true,with:{id:'group',name:'Grup Komunitas'},unread:g.unread,last:g.last?lastOf(g.last,M):null}];
   return json(res,200,{ok:true,threads,unread:g.unread})}
  if(sub==='messages'){const wid=String(url.searchParams.get('with')||''),isG=wid==='group',o=isG?GRP:emailOf(wid);
   if(wid!=='group')return json(res,404,{ok:false,error:'Pesan pribadi dinonaktifkan. Hanya chat grup yang tersedia.'});
   const since=+url.searchParams.get('since')||0,all=chat.msgs.filter(m=>isG?m.b===GRP:inConv(m,M,o)),list=since?all.filter(m=>m.t>since):all.slice(-200);
   const key=M+'>'+o,prev=chat.reads[key]||0,lastIn=all.reduce((t,m)=>m.a!==M?Math.max(t,m.t):t,0);
   if(lastIn>prev){chat.reads[key]=lastIn;saveChat()}
   const extra=isG?{readers:Object.keys(users).filter(e=>e!==M).map(e=>chat.reads[e+'>'+GRP]||0).filter(Boolean)}:{peerRead:chat.reads[o+'>'+M]||0};
   return json(res,200,{ok:true,with:isG?{id:'group',name:'Grup Komunitas'}:person(o),prevRead:prev,...extra,messages:list.map(m=>outMsg(m,M))})}
  if(sub.startsWith('img/')){const id=sub.slice(4),meta=/^[0-9a-f]{24}$/.test(id)&&chat.imgs[id];if(!meta)return send(res,404,'Not Found');
   const msg=chat.msgs.find(m=>m.img===id);if(!(meta.owner===M||(msg&&(msg.a===M||msg.b===M||msg.b===GRP))))return send(res,404,'Not Found');
   return await sendFile(res,CHIMG,id+'.'+meta.ext,meta.ext)}
  if(sub==='me'){const a=chat.avs[M];return json(res,200,{ok:true,uid:uidOf(M),av:(a&&a.ext&&a.v)||null,removed:!!(a&&a.removed)})}
  if(sub.startsWith('avatar/')){const id=sub.slice(7),e=/^[0-9a-f]{16}$/.test(id)&&emailOf(id),meta=e&&chat.avs[e];if(!meta)return send(res,404,'Not Found');
   if(!meta.ext)return send(res,404,'Not Found');return await sendFile(res,AVDIR,id+'.'+meta.ext,meta.ext)}
  return json(res,404,{ok:false,error:'Endpoint tidak ditemukan.'})}
 if(!post)return json(res,405,{ok:false,error:'Metode tidak didukung.'});
 if(post&&me.muted)return json(res,403,{ok:false,error:'Akun Anda sedang dibatasi dari chat oleh admin.'});
 if(sub==='avatar-delete'){
  const old=chat.avs[M];if(old&&old.ext)await fileDel(AVDIR,uidOf(M)+'.'+old.ext);
  chat.avs[M]={v:Math.max(Date.now(),old?old.v+1:0),ext:null,removed:true};saveChat();return json(res,200,{ok:true})}
 if(sub==='avatar'){
  if(tooMany('chav|'+M,15,6e5))return json(res,429,{ok:false,error:'Terlalu banyak unggahan foto. Coba lagi beberapa menit lagi.'});
  const buf=await rawBody(req,AV_MAX,'Foto profil terlalu besar.'),ext=sniff(buf);
  if(!ext||ext==='gif')return json(res,400,{ok:false,error:'Foto harus berupa JPG, PNG, atau WEBP.'});
  const id=uidOf(M),old=chat.avs[M];
  try{await fileWrite(AVDIR,id+'.'+ext,buf,ext)}catch(e){console.error('[avatar]',e.message);return json(res,503,{ok:false,error:'Foto belum dapat disimpan. Coba lagi.'})}
  if(old&&old.ext&&old.ext!==ext)await fileDel(AVDIR,id+'.'+old.ext);
  const v=Math.max(Date.now(),old?old.v+1:0);chat.avs[M]={v,ext};saveChat();return json(res,201,{ok:true,uid:id,av:v})}
 if(sub==='image'){
  if(tooMany('chimg|'+M,20,6e5))return json(res,429,{ok:false,error:'Terlalu banyak unggahan. Coba lagi beberapa menit lagi.'});
  const buf=await rawBody(req,IMG_MAX),ext=sniff(buf);
  if(!ext)return json(res,400,{ok:false,error:'File harus berupa gambar JPG, PNG, WEBP, atau GIF.'});
  const id=crypto.randomBytes(12).toString('hex');try{await fileWrite(CHIMG,id+'.'+ext,buf,ext)}catch(e){console.error('[chat image]',e.message);return json(res,503,{ok:false,error:'Gambar belum dapat disimpan. Coba lagi.'})}
  chat.imgs[id]={owner:M,ext,t:Date.now()};saveChat();return json(res,201,{ok:true,id})}
 if(sub==='send'){
  const b=await readBody(req);
  if(tooMany('chat|'+M,40,6e4))return json(res,429,{ok:false,error:'Terlalu cepat. Tunggu sebentar lalu kirim lagi.'});
  if(String(b.to||'')!=='group')return json(res,404,{ok:false,error:'Pesan pribadi dinonaktifkan. Hanya chat grup yang tersedia.'});const o=GRP;
  const text=String(b.text||'').replace(/\r/g,'').replace(/[\u200B\u2060\uFEFF\u3164\u2800]/g,'').replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim().slice(0,2000),img=b.img?String(b.img):null;
  if(img&&!(/^[0-9a-f]{24}$/.test(img)&&chat.imgs[img]&&chat.imgs[img].owner===M&&!chat.msgs.some(m=>m.img===img)))return json(res,400,{ok:false,error:'Gambar tidak valid. Unggah ulang.'});
  if(!text&&!img)return json(res,400,{ok:false,error:'Tulis pesan atau lampirkan gambar.'});
  const last=chat.msgs[chat.msgs.length-1],t=Math.max(Date.now(),last?last.t+1:0);
  const m={id:crypto.randomBytes(6).toString('hex'),a:M,b:o,text,img,t};
  if(STORE){try{await STORE.insertMsg(m)}catch(e){console.error('[chat send]',e.message);return json(res,503,{ok:false,error:'Pesan belum dapat dikirim. Coba lagi.'})}}
  chat.msgs.push(m);trimMem();saveChat();
  return json(res,201,{ok:true,message:outMsg(m,M)})}
 return json(res,404,{ok:false,error:'Endpoint tidak ditemukan.'})}

/* ---------- admin ---------- */
/* Semua rute /api/admin/* hanya untuk akun ber-role "admin". Bagi pihak lain, rute ini tampak tidak ada (404). */
const ADMIN_LOG=path.join(DATA,'admin-log.jsonl'),WIB=7*36e5;
const wibDay=t=>new Date(t+WIB).toISOString().slice(0,10);
const logAdmin=(adm,action,target,ip,extra)=>{const e={t:new Date().toISOString(),admin:adm,action,target:target||null,ip,...(extra||{})};
 if(STORE)return void STORE.logAdmin({t:e.t,admin:adm,action,target:target||null,ip,extra});
 try{fs.appendFileSync(ADMIN_LOG,JSON.stringify(e)+'\n')}catch(err){console.error('Catatan admin gagal ditulis:',err.message)}};
const readLog=async n=>{if(STORE)return STORE.readLog(n);try{return fs.readFileSync(ADMIN_LOG,'utf8').trim().split('\n').filter(Boolean).slice(-n).reverse().map(l=>{try{return JSON.parse(l)}catch(e){return null}}).filter(Boolean)}catch(e){return []}};
const adminCount=()=>Object.values(users).filter(u=>u.role==='admin').length;
const TEMP_CHARS='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const tempPw=()=>Array.from({length:12},()=>TEMP_CHARS[crypto.randomInt(TEMP_CHARS.length)]).join('');
const sameOrigin=req=>{const o=req.headers.origin;if(!o){const f=req.headers['sec-fetch-site'];return !f||f==='same-origin'||f==='none'}const h=(TRUST_PROXY&&req.headers['x-forwarded-host'])||req.headers.host;try{return new URL(o).host===String(h).split(',')[0].trim()}catch(e){return false}};
/* Pesan "Hubungi Kami": baca / tandai / hapus (Supabase contact_messages, atau data/contact-messages.json di mode lokal) */
const FCONTACT=path.join(DATA,'contact-messages.json');
const contactOut=r=>({id:r.id,name:r.name,email:r.email,topic:r.topic||'',message:r.message,read:!!(r.is_read??r.read),created:r.created_at||new Date(r.t).toISOString()});
async function contactList(){
 const sb=supabaseAuth();
 if(sb){const {data,error}=await sb.admin.from('contact_messages').select('*').order('created_at',{ascending:false}).limit(500);if(error)throw error;return (data||[]).map(contactOut)}
 return load(FCONTACT,[]).slice().reverse().map(contactOut)}
async function contactAdmin(b,me,ip,res){
 const id=String(b.id||''),act=String(b.action||'');
 if(!/^[0-9a-fA-F-]{8,40}$/.test(id))return json(res,400,{ok:false,error:'ID pesan tidak valid.'});
 if(!['read','unread','delete'].includes(act))return json(res,400,{ok:false,error:'Aksi tidak dikenal.'});
 try{
  const sb=supabaseAuth();
  if(sb){const t=sb.admin.from('contact_messages');
   const {error}=act==='delete'?await t.delete().eq('id',id):await t.update({is_read:act==='read'}).eq('id',id);
   if(error)throw error}
  else{let list=load(FCONTACT,[]);
   if(act==='delete')list=list.filter(m=>m.id!==id);else list.forEach(m=>{if(m.id===id)m.read=act==='read'});
   save(FCONTACT,list)}
 }catch(e){console.error('[admin contact]',e.message);return json(res,503,{ok:false,error:'Pesan belum dapat diperbarui.'})}
 if(act==='delete')logAdmin(me.email,'contact-delete',id,ip);
 return json(res,200,{ok:true})}
/* ---------- Chat bantuan pribadi (member <-> admin) ----------
   Supabase: tabel support_messages (supabase-support.sql). Mode lokal: data/support.json. */
const FSUP=path.join(DATA,'support.json');
const supOut=r=>({id:r.id,sender:r.sender,text:r.text,read:!!(r.is_read??r.read),created:r.created_at||new Date(r.t).toISOString()});
async function supList(user,limit=300){
 const sb=supabaseAuth();
 if(sb){const {data,error}=await sb.admin.from('support_messages').select('*').eq('user_email',user).order('created_at',{ascending:false}).limit(limit);if(error)throw error;return (data||[]).reverse().map(supOut)}
 return load(FSUP,[]).filter(m=>m.user===user).slice(-limit).map(supOut)}
async function supAdd(user,sender,author,text){
 const sb=supabaseAuth();
 if(sb){const {data,error}=await sb.admin.from('support_messages').insert({user_email:user,sender,author_email:author,text}).select('*').single();if(error)throw error;return supOut(data)}
 const list=load(FSUP,[]),m={id:crypto.randomBytes(6).toString('hex'),user,sender,author,text,t:Date.now(),read:false};list.push(m);save(FSUP,list.slice(-5000));return supOut(m)}
async function supMarkRead(user,from){   /* from = pengirim yang pesannya ditandai sudah dibaca */
 const sb=supabaseAuth();
 if(sb){const {error}=await sb.admin.from('support_messages').update({is_read:true}).eq('user_email',user).eq('sender',from).eq('is_read',false);if(error)throw error;return}
 const list=load(FSUP,[]);let ch=false;list.forEach(m=>{if(m.user===user&&m.sender===from&&!m.read){m.read=true;ch=true}});if(ch)save(FSUP,list)}
async function supUnread(user){   /* jumlah balasan admin yang belum dibaca member */
 const sb=supabaseAuth();
 if(sb){const {count,error}=await sb.admin.from('support_messages').select('id',{count:'exact',head:true}).eq('user_email',user).eq('sender','admin').eq('is_read',false);if(error)throw error;return count||0}
 return load(FSUP,[]).filter(m=>m.user===user&&m.sender==='admin'&&!m.read).length}
async function supThreads(){
 const sb=supabaseAuth();let rows;
 if(sb){const {data,error}=await sb.admin.from('support_messages').select('*').order('created_at',{ascending:false}).limit(2000);if(error)throw error;rows=(data||[]).map(r=>({...supOut(r),user:r.user_email}))}
 else rows=load(FSUP,[]).slice().reverse().map(r=>({...supOut(r),user:r.user}));
 const map=new Map();
 for(const r of rows){let t=map.get(r.user);if(!t){const u=users[r.user];t={email:r.user,name:u?u.name:'Akun dihapus',last:{sender:r.sender,text:String(r.text).slice(0,120),created:r.created},unread:0};map.set(r.user,t)}
  if(r.sender==='user'&&!r.read)t.unread++}
 return [...map.values()]}
const supClean=t=>String(t||'').replace(/\r/g,'').replace(/[\u200B\u2060\uFEFF\u3164\u2800]/g,'').replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim().slice(0,2000);
async function supportAdmin(b,me,ip,res){
 const to=String(b.to||'').trim().toLowerCase(),text=supClean(b.text);
 if(!users[to])return json(res,404,{ok:false,error:'Member tidak ditemukan.'});
 if(!text)return json(res,400,{ok:false,error:'Tulis balasan terlebih dahulu.'});
 try{const m=await supAdd(to,'admin',me.email,text);return json(res,201,{ok:true,message:m})}
 catch(e){console.error('[admin support POST]',e.message);return json(res,503,{ok:false,error:'Balasan belum dapat dikirim.'})}}
const NF={ok:false,error:'Endpoint tidak ditemukan.'};
async function admin(req,res,url,ep,ip){
 const me=currentUser(req);
 if(!me||me.role!=='admin')return json(res,404,NF);
 if(tooMany('adm|'+ip,240,6e4))return json(res,429,{ok:false,error:'Terlalu banyak permintaan. Coba sebentar lagi.'});
 const sub=ep.slice('/api/admin/'.length),cur=sha(cookieOf(req,'sid'));
 if(req.method==='GET'){
  if(sub==='stats'){
   const all=Object.values(users),now=Date.now(),today=wibDay(now),days=[];
   for(let i=13;i>=0;i--)days.push(wibDay(now-i*864e5));
   const cnt=Object.fromEntries(days.map(d=>[d,0]));let t7=0,td=0;
   for(const u of all){const c=Date.parse(u.created);if(!c)continue;const d=wibDay(c);if(d in cnt)cnt[d]++;if(d===today)td++;if(now-c<7*864e5)t7++}
   return json(res,200,{ok:true,stats:{total:all.length,today:td,last7:t7,admins:adminCount(),vip:all.filter(vipOn).length,activeSessions:Object.values(sess).filter(v=>v.exp>now).length,daily:days.map(d=>({d,n:cnt[d]}))}})}
  if(sub==='users'){
   const q=(url.searchParams.get('q')||'').trim().toLowerCase().slice(0,80),page=Math.max(1,parseInt(url.searchParams.get('page'),10)||1),size=25,now=Date.now();
   const sc={};
   for(const v of Object.values(sess))if(v.exp>now)sc[v.email]=(sc[v.email]||0)+1;
   let rows=Object.entries(users).map(([email,u])=>({email,name:u.name,phone:u.phone||'',role:u.role||'member',created:u.created,sessions:sc[email]||0,vipUntil:u.vipUntil||null,vipActive:vipOn(u)}));
   if(q)rows=rows.filter(r=>[r.email,r.name,r.phone].some(x=>String(x||'').toLowerCase().includes(q)));
   rows.sort((a,b)=>String(b.created).localeCompare(String(a.created)));
   return json(res,200,{ok:true,total:rows.length,page,pages:Math.max(1,Math.ceil(rows.length/size)),users:rows.slice((page-1)*size,page*size)})}
  if(sub==='sessions'){
   const email=String(url.searchParams.get('email')||'').trim().toLowerCase();
   if(!users[email])return json(res,404,{ok:false,error:'Pengguna tidak ditemukan.'});
   const list=Object.entries(sess).filter(([k,v])=>v.email===email&&v.exp>Date.now()).sort((a,b)=>(b[1].iat||0)-(a[1].iat||0)).map(([k,v])=>({id:k.slice(0,12),current:k===cur,device:uaName(v.ua||''),since:v.iat||null,until:v.exp}));
   return json(res,200,{ok:true,sessions:list})}
  if(sub==='log')return json(res,200,{ok:true,log:await readLog(100)});
  if(sub==='chat')return json(res,200,{ok:true,messages:chat.msgs.filter(m=>m.b===GRP).slice(-100).reverse().map(m=>{const u=users[m.a];return{id:m.id,t:m.t,email:m.a,name:u?u.name:'Akun dihapus',text:m.text,img:m.img||null,muted:!!(u&&u.muted),admin:!!(u&&u.role==='admin')}})});
  if(sub==='signal-channels'){
   const {data,error}=await supabaseContent().from('signal_channels').select('id,kind,name,target,topic,created').order('created',{ascending:true}).limit(100);
   if(error){console.error('[supabase signal_channels GET]',error.message);return json(res,503,{ok:false,error:migMsg(error,'Daftar channel belum bisa dimuat.')})}
   return json(res,200,{ok:true,channels:(data||[]).map(SIGCH.publicChannel)})}
  if(sub==='signals'){
   /* ?from=YYYY-MM-DD&to=YYYY-MM-DD (tanggal WIB, keduanya termasuk) untuk History Sinyal; tanpa parameter = 500 sinyal terbaru */
   const f=url.searchParams.get('from'),t=url.searchParams.get('to'),okD=d=>/^\d{4}-\d{2}-\d{2}$/.test(d||'')&&!isNaN(Date.parse(d+'T00:00:00Z'));
   let q=supabaseContent().from('signals').select('*').order('created',{ascending:false}).limit(500);
   if(okD(f))q=q.gte('created',new Date(f+'T00:00:00+07:00').toISOString());
   if(okD(t))q=q.lt('created',new Date(Date.parse(t+'T00:00:00+07:00')+864e5).toISOString());
   const {data,error}=await q;
   if(error){console.error('[supabase admin signals GET]',error.message);return json(res,503,{ok:false,error:'Daftar sinyal belum bisa dimuat dari database.'})}
   return json(res,200,{ok:true,signals:data||[]})}
  if(sub==='support'){try{
   const w=String(url.searchParams.get('with')||'').trim().toLowerCase();
   if(!w)return json(res,200,{ok:true,threads:await supThreads()});
   if(!users[w])return json(res,404,{ok:false,error:'Member tidak ditemukan.'});
   await supMarkRead(w,'user');
   return json(res,200,{ok:true,with:{email:w,name:users[w].name},messages:await supList(w)})
  }catch(e){console.error('[admin support GET]',e.message);return json(res,503,{ok:false,error:'Chat bantuan belum bisa dimuat. Pastikan tabel support_messages sudah dibuat (supabase-support.sql).'})}}
  if(sub==='contact'){try{return json(res,200,{ok:true,messages:await contactList()})}catch(e){console.error('[admin contact GET]',e.message);return json(res,503,{ok:false,error:'Pesan belum bisa dimuat dari database. Pastikan tabel contact_messages sudah dibuat (supabase-contact.sql).'})}}
  if(sub==='events'){
   const {data,error}=await supabaseContent().from('events').select('*').order('start_at',{ascending:false}).limit(500);
   if(error){console.error('[supabase admin events GET]',error.message);return json(res,503,{ok:false,error:'Daftar event belum bisa dimuat dari database.'})}
   return json(res,200,{ok:true,events:(data||[]).map(eventFromDb)})}
  return json(res,404,NF)}
 if(req.method!=='POST')return json(res,405,{ok:false,error:'Metode tidak didukung.'});
 if(!sameOrigin(req))return json(res,403,{ok:false,error:'Asal permintaan tidak valid.'});
 const b=await readBody(req,40960);
 if(sub==='signal-channels')return await channelsAdmin(b,me,ip,res);
 if(sub==='signals')return await signalsAdmin(b,me,ip,res);
 if(sub==='events')return await eventsAdmin(b,me,ip,res);
 if(sub==='chat')return await chatAdmin(b,me,ip,res);
 if(sub==='contact')return await contactAdmin(b,me,ip,res);
 if(sub==='support')return await supportAdmin(b,me,ip,res);
 const email=String(b.email||'').trim().toLowerCase(),t=users[email];
 if(!t)return json(res,404,{ok:false,error:'Pengguna tidak ditemukan.'});
 const self=email===me.email;
 const revokeAll=()=>{let n=0;for(const k of Object.keys(sess))if(sess[k].email===email&&!(self&&k===cur)){delete sess[k];n++}saveSess();return n};
 if(sub==='role'){
  const role=b.role==='admin'?'admin':b.role==='member'?'member':null;
  if(!role)return json(res,400,{ok:false,error:'Peran tidak valid.'});
  if((t.role||'member')===role)return json(res,200,{ok:true,role});
  if(self)return json(res,400,{ok:false,error:'Anda tidak dapat mengubah peran akun Anda sendiri.'});
  if(t.role==='admin'&&adminCount()<=1)return json(res,400,{ok:false,error:'Harus ada minimal satu admin.'});
  const sb=supabaseAuth();
  if(sb){const authUser=await findSupabaseUser(sb.admin,email);if(authUser){const {error}=await sb.admin.from('profiles').upsert({id:authUser.id,name:t.name||'',full_name:t.name||'',phone:t.phone||null,role,updated_at:new Date().toISOString()},{onConflict:'id'});if(error)return json(res,503,{ok:false,error:'Role Supabase tidak dapat diperbarui.'});}}
  t.role=role;saveUsers();logAdmin(me.email,'role',email,ip,{role});
  return json(res,200,{ok:true,role})}
 if(sub==='reset'){
  if(self)return json(res,400,{ok:false,error:'Untuk akun Anda sendiri, ganti kata sandi lewat Pengaturan Akun.'});
  const pw=tempPw(),sb=supabaseAuth();
  if(sb){const authUser=await findSupabaseUser(sb.admin,email);if(authUser){const {error}=await sb.admin.auth.admin.updateUserById(authUser.id,{password:pw});if(error)return json(res,503,{ok:false,error:'Kata sandi Supabase tidak dapat direset.'});}}
  t.salt=crypto.randomBytes(16).toString('hex');t.hash=await hashPw(pw,t.salt);saveUsers();
  const n=revokeAll();logAdmin(me.email,'reset',email,ip,{sessionsRevoked:n});
  return json(res,200,{ok:true,password:pw,sessionsRevoked:n})}
 if(sub==='demo-reset'){   /* reset saldo akun demo (satu-satunya jalur reset; tombolnya sudah tidak ada di terminal member) */
  const clearJournal=b.clearJournal===true;
  try{const r=await STATE.adminReset(email,{clearJournal});
   logAdmin(me.email,'demo-reset',email,ip,{clearJournal,balance:r.balance});
   return json(res,200,{ok:true,balance:r.balance,journalCleared:r.journalCleared})
  }catch(e){console.error('[demo-reset]',e&&e.message);return json(res,503,{ok:false,error:'Saldo demo belum bisa direset. Coba lagi.'})}}
 if(sub==='logout-all'){const n=revokeAll();logAdmin(me.email,'logout-all',email,ip,{sessionsRevoked:n});return json(res,200,{ok:true,revoked:n})}
 if(sub==='sessions/revoke'){
  const id=String(b.id||'');
  if(!/^[0-9a-f]{12}$/.test(id))return json(res,400,{ok:false,error:'ID sesi tidak valid.'});
  const key=Object.keys(sess).find(k=>k.startsWith(id)&&sess[k].email===email);
  if(!key)return json(res,404,{ok:false,error:'Sesi tidak ditemukan.'});
  if(key===cur)return json(res,400,{ok:false,error:'Itu sesi Anda saat ini.'});
  delete sess[key];saveSess();logAdmin(me.email,'revoke',email,ip);return json(res,200,{ok:true})}
 if(sub==='delete'){
  if(self)return json(res,400,{ok:false,error:'Anda tidak dapat menghapus akun Anda sendiri.'});
  if(String(b.confirm||'').trim().toLowerCase()!==email)return json(res,400,{ok:false,error:'Ketik email pengguna untuk konfirmasi.'});
  if(t.role==='admin'&&adminCount()<=1)return json(res,400,{ok:false,error:'Harus ada minimal satu admin.'});
  const sb=supabaseAuth();
  if(sb){const authUser=await findSupabaseUser(sb.admin,email);if(authUser){const {error}=await sb.admin.auth.admin.deleteUser(authUser.id);if(error)return json(res,503,{ok:false,error:'Akun Supabase tidak dapat dihapus.'});}}
  const n=revokeAll();delete users[email];saveUsers();logAdmin(me.email,'delete',email,ip,{name:t.name});
  return json(res,200,{ok:true})}

 if(sub==='vip'){   /* beri / perpanjang / cabut VIP secara manual (pembayaran via transfer) */
  const act=String(b.action||''),was=t.vipUntil||null,on=vipOn(t),bad=m=>json(res,400,{ok:false,error:m});
  if(!['grant','extend','revoke'].includes(act))return bad('Tindakan tidak valid.');
  if(act==='revoke'){
   if(!on)return bad('Pengguna ini tidak sedang VIP.');
   delete t.vipUntil;saveUsers();logAdmin(me.email,'vip-revoke',email,ip,{was});
   return json(res,200,{ok:true,vip_active:false,vip_until:null})}
  if(act==='grant'&&on)return bad('Pengguna ini sudah VIP. Gunakan Perpanjang.');
  if(act==='extend'&&!on)return bad('Pengguna ini belum VIP aktif. Gunakan Beri VIP.');
  const END=d=>Date.parse(d+'T23:59:59+07:00'),now=Date.now();   /* berakhir pada 23.59 WIB di tanggal tsb */
  let until;
  if(b.until!==undefined&&b.until!==''){
   const d=String(b.until);
   until=/^\d{4}-\d{2}-\d{2}$/.test(d)?END(d):NaN;
   if(!Number.isFinite(until)||wibDay(until)!==d)return bad('Tanggal berakhir tidak valid.')}
  else{
   const n=Number(b.days);if(!Number.isInteger(n)||n<1||n>3650)return bad('Isi tanggal berakhir atau jumlah hari (1 sampai 3650).');
   until=act==='extend'?Date.parse(t.vipUntil)+n*864e5:END(wibDay(now+n*864e5))}
  if(until<=now)return bad('Tanggal berakhir harus setelah hari ini.');
  if(until>now+3650*864e5)return bad('Tanggal berakhir terlalu jauh (maksimal 10 tahun).');
  if(act==='extend'&&until<=Date.parse(t.vipUntil))return bad('Tanggal baru harus setelah masa aktif saat ini.');
  t.vipUntil=new Date(until).toISOString();saveUsers();
  logAdmin(me.email,'vip-'+act,email,ip,{until:t.vipUntil,was});
  return json(res,200,{ok:true,vip_active:true,vip_until:t.vipUntil})}
 return json(res,404,NF)}

/* ---------- file statis ---------- */
function serve(req,res,url){
 if(req.method!=='GET'&&req.method!=='HEAD')return send(res,405,'Method Not Allowed',{Allow:'GET, HEAD'});
 let p;try{p=decodeURIComponent(url.pathname)}catch(e){return send(res,400,'Bad Request')}
 if(p.includes('\0')||p.split('/').some(s=>s.startsWith('.')))return send(res,404,'Not Found');
 if(p==='/admin.html'){syncUsers();const au=currentUser(req);if(!au||au.role!=='admin')return notFound()}
 if(p==='/robots.txt')return send(res,200,'User-agent: *\nDisallow: /admin.html\nDisallow: /dashboard.html\nDisallow: /terminal.html\nDisallow: /tv.html\nDisallow: /reset-sandi.html\nDisallow: /lupa-sandi.html\nDisallow: /api/\n\nSitemap: '+SITE_URL+'/sitemap.xml\n',{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'public, max-age=3600'});
 if(p==='/sitemap.xml'){const pages=['','tentang.html','artikel.html','academy.html','glosarium.html','tools.html','vip.html','vvip.html','partnership.html','ib.html','kontak.html','masuk.html','privasi.html','syarat.html'];
  return send(res,200,'<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'+pages.map(x=>'  <url><loc>'+SITE_URL+'/'+x+'</loc></url>').join('\n')+'\n</urlset>\n',{'Content-Type':'application/xml; charset=utf-8','Cache-Control':'public, max-age=3600'})}
 let f=path.join(ROOT,path.normalize(p));
 if(f!==ROOT&&!f.startsWith(ROOT+path.sep))return send(res,403,'Forbidden');
 fs.stat(f,(e,st)=>{
  if(!e&&st.isDirectory()){f=path.join(f,'index.html');return fs.stat(f,(e2,s2)=>e2?notFound():stream(f,s2))}
  if(e||!st.isFile())return notFound();
  stream(f,st)});
 function notFound(){fs.readFile(path.join(ROOT,'404.html'),'utf8',(er,h)=>send(res,404,er?'<h1>404</h1><p>Halaman tidak ditemukan.</p>':h.replace(/__SITE_URL__/g,SITE_URL),{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}))}
 function stream(f,st){const t=MIME[path.extname(f).toLowerCase()];if(!t)return send(res,404,'Not Found');
  if(path.extname(f).toLowerCase()==='.html'){return fs.readFile(f,'utf8',(er,h)=>{if(er)return notFound();
   h=h.replace(/__SITE_URL__/g,SITE_URL).replace(/__SUPPORT_EMAIL__/g,SUPPORT_EMAIL||'');
   res.writeHead(200,{...SEC,'Content-Type':t,'Cache-Control':p==='/admin.html'?'no-store':'no-cache',...(p==='/admin.html'?{'X-Robots-Tag':'noindex, nofollow'}:{})});
   if(req.method==='HEAD')return res.end();res.end(h)})}
  res.writeHead(200,{...SEC,'Content-Type':t,'Content-Length':st.size,'Cache-Control':/\.woff2$/.test(p)?'public, max-age=2592000':'no-cache',...(p==='/admin.html'?{'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'}:{})});
  if(req.method==='HEAD')return res.end();fs.createReadStream(f).on('error',()=>res.destroy()).pipe(res)}}

const server=http.createServer((req,res)=>{let url;try{url=new URL(req.url,'http://x')}catch(e){return send(res,400,'Bad Request')}
 if(url.pathname.startsWith('/api/'))return api(req,res,url);serve(req,res,url)});
async function boot(){
 try{await initSessionStore()}catch(e){console.error('[SESI ERROR]',e.message);console.error('SESSION_STORE=supabase aktif tetapi Supabase belum siap. Jalankan supabase-sessions.sql, atau hapus SESSION_STORE untuk memakai file lokal.');process.exit(1)}
 try{await initChatStore()}catch(e){console.error('[CHAT STORE ERROR]',e.message);console.error('CHAT_STORE=supabase aktif tetapi Supabase belum siap. Jalankan supabase-storage-chat.sql, atau hapus CHAT_STORE untuk memakai file lokal.');process.exit(1)}
 server.listen(PORT,()=>{
  if(!SUPPORT_EMAIL)console.warn('[PERINGATAN] SUPPORT_EMAIL belum diisi: alamat email dukungan di halaman akan kosong.');
  if(/^http:\/\/localhost/.test(SITE_URL)&&process.env.NODE_ENV==='production')console.warn('[PERINGATAN] SITE_URL masih localhost: canonical, sitemap, dan gambar share akan salah.');
 const authMode=process.env.AUTH_PROVIDER==='local'?'local (JSON)':'supabase';
 try { if(authMode==='supabase') supabaseAuth(); }
 catch(e) { console.error('[AUTH CONFIG ERROR]',e.message); console.error('Server dihentikan agar registrasi tidak diam-diam tersimpan ke users.json. Periksa .env lalu jalankan ulang.'); process.exit(1); }
 console.log(`FOR-X berjalan di http://localhost:${PORT}  (situs: ${ROOT})`);
 QP.start();
 console.log(`[AUTH] Provider aktif: ${authMode}`);
 if(!process.env.SITE_URL)console.warn('[RESET] SITE_URL belum diisi di .env; link reset kata sandi memakai '+SITE_URL+'. Isi SITE_URL dengan alamat publik situs sebelum deploy.');
});}
boot();
/* Saat dimatikan, simpan dulu status chat yang masih tertunda. */
for(const sg of['SIGTERM','SIGINT'])process.on(sg,()=>{Promise.resolve(STORE&&STORE.flush()).catch(()=>{}).then(()=>{sessDirty=true;return SESS_DB&&!sessBusy?sessFlush():null}).catch(()=>{}).finally(()=>process.exit(0))});
