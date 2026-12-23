// Static, read-only map. The fragment key never leaves the browser.
(() => {
  'use strict';
  let key, info, atlas, lastMap=0, lastAddress=0, clock, endpoint, updating;
  const cache=new Map();
  const fail=()=>Object.assign(new Error("Enlace privado inválido"),{status:401});
  async function read(url,label,signal,immutable=false){
    const res=await fetch(url,{signal,referrerPolicy:'no-referrer',credentials:'omit',cache:immutable?'force-cache':'no-store',redirect:'error'});
    if(!res.ok)throw new Error("Mapa no disponible");
    return decrypt(new Uint8Array(await res.arrayBuffer()),label);
  }
  async function decrypt(data,label){
    if(data.length<28||data.length>16777216)throw new Error("Formato inválido");
    try{return await crypto.subtle.decrypt({name:'AES-GCM',iv:data.subarray(0,12),additionalData:new TextEncoder().encode(label)},key,data.subarray(12));}
    catch{throw fail();}
  }
  function json(data){return JSON.parse(new TextDecoder().decode(data));}
  let lastLookup=0;
  async function resolveClock(signal){
    // Raw GitHub can retain the previous allocation for several minutes.
    // Ask the repository API only after a failed clock request.
    if(endpoint && Date.now()-lastLookup>120000){
      lastLookup=Date.now();
      try{
        const r=await fetch('https://api.github.com/repos/leaboga/kraken-descargas/contents/address.bin?ref=map-clock',
          {signal,cache:'no-store',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer'});
        if(r.ok){
          const b64=(await r.json()).content;
          if(b64 && b64.length<4096)return json(await decrypt(Uint8Array.from(atob(b64),c=>c.charCodeAt(0)),'address'));
        }
      }catch{}
    }
    return json(await read('https://raw.githubusercontent.com/leaboga/kraken-descargas/map-clock/address.bin?t='+Math.floor(Date.now()/60000),'address',signal));
  }
  async function syncClock(){
    // Fetch the tiny encrypted clock in the background. Drawing never waits for the host.
    if(updating)return;
    updating=true;
    const timeout=new AbortController(), timer=setTimeout(()=>timeout.abort(),24000);
    try{
      if(!lastAddress||!endpoint){
        const address=await resolveClock(timeout.signal);
        if(!/^https:\/\/[a-z0-9-]+\.app\.lhr\.life$/.test(address))throw new Error();
        endpoint=address;
        lastAddress=Date.now();
      }
      const now=json(await read(endpoint+'/sky.bin','clock',timeout.signal));
      if(Math.abs(Date.now()-now.ts)<120000){
        const changed=!clock || clock.live!==now.live || clock.rain!==now.rain || clock.thunder!==now.thunder;
        clock={...now,received:Date.now()};
        if(changed)window.dispatchEvent(new Event('kraken-clock'));
      }
    }catch{lastAddress=0;}
    finally{clearTimeout(timer);updating=false;}
  }
  function sky(){
    const fresh=clock && Date.now()-clock.received<60000;
    const c=fresh?clock:info;
    const live=!!(fresh && c.live);
    const elapsed=live&&c.cycling?Math.max(0,Math.min(30000,Date.now()-c.ts)):0;
    return {layers:info.layers,updated:info.updated,dayTime:c.dayTime+Math.floor(elapsed/50),rain:c.rain,thunder:c.thunder,live,exact:live&&c.exact};
  }
  async function manifest(signal){
    if(!info||Date.now()-lastMap>120000){
      try{
        const next=json(await read('map.bin?t='+Math.floor(Date.now()/60000),'map.bin',signal));
        if(next.atlas!==info?.atlas){
          const image=await read(next.atlas,next.atlas,signal,true);
          const decoded=await createImageBitmap(new Blob([image],{type:'image/png'}),{premultiplyAlpha:'none'});
          atlas?.close();
          atlas=decoded;
        }
        info=next;lastMap=Date.now();
      }catch(e){if(!info)throw e;}
    }
    if(location.protocol==='https:' && (!clock||Date.now()-clock.received>9000))syncClock();
    return sky();
  }
  const pending=new Map();
  const capacity=navigator.deviceMemory<=4?72:108;
  let warming;
  function tile(file) {
    // The same encrypted file is often shared between consecutive views. Keep
    // in-flight fetches independent of a gesture and evict by last use.
    if (cache.has(file)) {
      const data=cache.get(file);
      cache.delete(file);
      cache.set(file,data);
      return Promise.resolve(data);
    }
    if (pending.has(file)) return pending.get(file).promise;
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),25000);
    const promise=(async()=>{
      const raw=await read(file,file,controller.signal,true);
      const stream=new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
      const data=new Uint16Array(await new Response(stream).arrayBuffer());
      if(data.length!==81920)throw new Error('Sector incompleto');
      if(cache.size>=capacity)cache.delete(cache.keys().next().value);
      cache.set(file,data);
      return data;
    })().finally(()=>{
      clearTimeout(timeout);
      if(pending.get(file)?.controller===controller)pending.delete(file);
    });
    pending.set(file,{controller,promise});
    return promise;
  }

  function sectors(p) {
    const halfW=p.w/(2*p.zoom), halfH=p.h/(2*p.zoom);
    const relief=p.mode==='3d';
    const radius=halfW*Math.SQRT1_2+halfH*Math.sqrt(1.5)+44;
    const rx=relief ? radius : halfW, rz=relief ? radius : halfH;
    const list=[], neighbors=[];
    for (const step of [1,4,16]) {
      const size=128*step;
      const x0=Math.floor((p.x-rx)/size), x1=Math.floor((p.x+rx)/size);
      const z0=Math.floor((p.z-rz)/size), z1=Math.floor((p.z+rz)/size);
      if ((x1-x0+1)*(z1-z0+1)>36 && step!==16) continue;
      for (let x=x0-1;x<=x1+1;x++) for (let z=z0-1;z<=z1+1;z++) {
        const file=(info.indices?.[p.layer]?info.band:info.files)[[p.layer,step,x,z].join('/')];
        if (!file) continue;
        const dx=(x+.5)*size-p.x, dz=(z+.5)*size-p.z;
        const outside=x<x0 || x>x1 || z<z0 || z>z1 ||
          (relief && Math.abs(dx-dz)>halfW*Math.SQRT2+size+32);
        (outside ? neighbors : list).push({file,x,z,step,dist:dx*dx+dz*dz});
      }
      break;
    }
    const near=(a,b)=>a.dist-b.dist;
    return {list:list.sort(near).slice(0,65), neighbors:neighbors.sort(near)};
  }
  function prefetch(neighbors) {
    if (document.hidden || navigator.connection?.saveData ||
        /2g|3g/.test(navigator.connection?.effectiveType)) return;
    const next=neighbors.filter(n=>!cache.has(n.file) && !pending.has(n.file)).slice(0,2);
    if (!next.length) return;
    warming=setTimeout(()=>{
      if (document.hidden || pending.size) return;
      for (const n of next) tile(n.file).catch(()=>{});
    },650);
  }

  async function draw(p,signal,present,preview=false) {
    clearTimeout(warming);
    const index=info.indices?.[p.layer];
    if(index && info.loaded!==index){
      const band=json(await read(index,index,signal,true));
      signal.throwIfAborted();
      if(info.indices?.[p.layer]!==index)return;
      info.band=band;
      info.loaded=index;
    }
    const {list,neighbors}=sectors(p);
    const emptyHint=document.getElementById('bandHint');
    if(emptyHint)emptyHint.hidden=!index || list.length>0;
    const needed=new Set(list.map(n=>n.file));
    // Keep downloads useful to this camera. A large pan or dimension change
    // must not sit behind stale requests from a previous view.
    for (const [file,job] of pending) if (!needed.has(file)) {
      job.controller.abort();
      pending.delete(file);
    }
    let cursor=0;
    const downloads=Promise.all(Array.from({length:Math.min(list.length,6)},async()=>{
      while(cursor<list.length){
        signal.throwIfAborted();
        const entry=list[cursor++];
        entry.data=await tile(entry.file);
      }
    }));
    const abort=new Promise((_,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
    const ready=Promise.race([downloads,abort]);
    if (preview && present && list.length>2) {
      // While the first distant sectors travel, show a centered first pass.
      // Subsequent camera movements retain the old full frame until replacement.
      let previewTimer;
      const early=await Promise.race([ready.then(()=>false),
        new Promise(resolve=>{previewTimer=setTimeout(()=>resolve(true),140);})]);
      clearTimeout(previewTimer);
      if (early && list[0].data) {
        const partial=list.filter(n=>n.data);
        if (partial.length>=2 && partial.length<list.length) {
          const paint=window.KrakenGPU(p,sky(),atlas,partial,(c,y)=>present(c,y,true),signal);
          await Promise.all([paint,ready]);
        }
      }
    }
    await ready;
    signal.throwIfAborted();
    const result=await window.KrakenGPU(p,sky(),atlas,list,present,signal);
    if (!signal.aborted) prefetch(neighbors);
    return result;
  }

  window.KrakenStatic=async(path,token,signal)=>{
    if(!key){
      if(!/^[a-f0-9]{64}$/i.test(token))throw fail();
      const bytes=new Uint8Array(token.match(/../g).map(v=>parseInt(v,16)));
      key=await crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['decrypt']);
    }
    if(path==='/api/map')return Response.json(await manifest(signal));
    const p=Object.fromEntries(new URL(path,location.origin).searchParams);
    for(const field of ['x','z','zoom','w','h'])p[field]=Number(p[field]);
    return new Response(await draw(p,signal));
  };
  window.KrakenStatic.frame=draw;
})();

// Native pickers keep long modded dimension names accessible on small screens.
(() => {
  const world=document.getElementById('world');
  const hint=document.createElement('div');
  hint.id='bandHint';
  hint.hidden=true;
  hint.textContent='Sin cuevas guardadas en esta zona';
  document.getElementById('readout').append(hint);
  const dim=document.createElement('select'), level=document.createElement('select');
  dim.setAttribute('aria-label','Dimensión');
  level.setAttribute('aria-label','Capa de terreno');
  const emit=e=>window.dispatchEvent(new CustomEvent('kraken-layer',{detail:e.target.value}));
  dim.onchange=level.onchange=emit;
  let previous='';
  window.krakenLayers=(layers,id)=>{
    const current=layers.find(l=>l.id===id);
    if(!current)return;
    const dimension=current.dimension??current.id;
    const fingerprint=JSON.stringify([dimension,layers.map(l=>[l.id,l.name])]);
    if(previous!==fingerprint){
      previous=fingerprint;
      const worlds=layers.filter(l=>l.y==null);
      const choices=worlds.map(l=>new Option(l.id==='minecraft:overworld'?'Mundo':l.name,l.id));
      for(const [value,label] of [['minecraft:the_nether','Nether'],['minecraft:the_end','End']]){
        if(!worlds.some(l=>l.id===value)){
          const opt=new Option(label+' · sin terreno guardado',value);
          opt.disabled=true;
          choices.push(opt);
        }
      }
      dim.replaceChildren(...choices);
      const bands=layers.filter(l=>l.dimension===dimension && Number.isFinite(l.y));
      level.replaceChildren(new Option('Superficie',dimension),...bands.map(l=>new Option('Y '+(l.y-8)+' a '+(l.y+7),l.id)));
      level.disabled=!bands.length;
      if(!dim.isConnected){
        world.classList.add('pickers');
        world.append(dim,level);
        document.getElementById('layers').hidden=true;
      }
    }
    dim.value=dimension;
    level.value=id;
  };
})();
