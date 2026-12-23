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
  async function tile(file,signal){
    if(!cache.has(file)){
      const raw=await read(file,file,signal,true);
      const stream=new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
      const data=new Uint16Array(await new Response(stream).arrayBuffer());
      if(data.length!==81920)throw new Error('Sector incompleto');
      if(cache.size>=108)cache.delete(cache.keys().next().value);
      cache.set(file,data);
    }
    return cache.get(file);
  }
  async function draw(p,signal){
    const halfW=p.w/(2*p.zoom), halfH=p.h/(2*p.zoom);
    let rx=halfW,rz=halfH;
    if(p.mode==='3d')rx=rz=halfW*.707107+halfH*1.224745+44;
    let list=[];
    for(const step of [1,4,16]){
      const size=128*step;
      const x0=Math.floor((p.x-rx)/size), x1=Math.floor((p.x+rx)/size);
      const z0=Math.floor((p.z-rz)/size), z1=Math.floor((p.z+rz)/size);
      if((x1-x0+1)*(z1-z0+1)>36&&step!==16)continue;
      for(let x=x0;x<=x1;x++)for(let z=z0;z<=z1;z++){
        const file=info.files[[p.layer,step,x,z].join('/')];
        if(file)list.push({file,x,z,step,dist:Math.hypot((x+.5)*size-p.x,(z+.5)*size-p.z)});
      }
      break;
    }
    list.sort((a,b)=>a.dist-b.dist);
    list=list.slice(0,65);
    let cursor=0;
    await Promise.all(Array.from({length:Math.min(list.length,8)},async()=>{
      while(cursor<list.length){
        const entry=list[cursor++];
        entry.data=await tile(entry.file,signal);
      }
    }));
    return window.KrakenGPU(p,sky(),atlas,list);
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
})();
