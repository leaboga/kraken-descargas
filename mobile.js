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
  let lightMode='last';
  window.addEventListener('kraken-light',e=>{
    lightMode=e.detail;
    window.dispatchEvent(new Event('kraken-clock'));
  });
  function sky(){
    if(lightMode!=='last')return {layers:info.layers,updated:info.updated+lightMode,
      lightMode,dayTime:lightMode==='day'?6000:18000,rain:false,thunder:false,live:false,exact:true};
    const fresh=clock && Date.now()-clock.received<60000;
    const c=fresh?clock:info;
    const live=!!(fresh && c.live);
    const elapsed=live&&c.cycling?Math.max(0,Math.min(30000,Date.now()-c.ts)):0;
    return {layers:info.layers,updated:info.updated,dayTime:c.dayTime+Math.floor(elapsed/50),rain:c.rain,thunder:c.thunder,live,exact:!!c.exact,lightMode};
  }
  async function shapes(name,signal){
    const raw=await read(name,name,signal,true);
    const stream=new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
    const payload=await new Response(stream).json();
    const size=Object.values(payload.shapes).reduce((n,m)=>n+m.faces.length,0);
    if(size>16384)throw new Error('Demasiadas caras');
    const vertices=new Float32Array(4096*Math.max(1,Math.ceil(size/128)));
    const models=new Map();
    let index=0;
    for(const [id,model] of Object.entries(payload.shapes)){
      for(const face of model.faces){
        face.index=index++;
        let o=face.index*32;
        for(const i of [0,1,3,2]){
          for(let j=0;j<5;j++)vertices[o+j]=face.v[5*i+j];
          o+=8;
        }
        delete face.v;
      }
      models.set(+id,model);
    }
    return {vertices,models,snow:payload.snow,snowBlock:payload.snowBlock,snowSlab:payload.snowSlab,
      powderSnow:payload.powderSnow,snowEdge:payload.snowEdge,turf:payload.turf,edge:payload.edge,dirt:payload.dirt,grass:new Set(payload.grass),rims:new Set(payload.rims)};
  }
  async function manifest(signal){
    if(!info||Date.now()-lastMap>120000){
      try{
        const next=json(await read('map.bin?t='+Math.floor(Date.now()/60000),'map.bin',signal));
        if(next.atlas!==info?.atlas || next.models!==info?.models){
          const [image,models]=await Promise.all([read(next.atlas,next.atlas,signal,true),
            next.models?shapes(next.models,signal):null]);
          const decoded=await createImageBitmap(new Blob([image],{type:'image/png'}),{premultiplyAlpha:'none'});
          decoded.models=models;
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
  async function unpack(name,signal){
    const raw=await read(name,name,signal,true);
    const stream=new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint16Array(await new Response(stream).arrayBuffer());
  }
  function tile(file) {
    const [sector,base]=file.split(':');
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
      const [data,support]=await Promise.all([unpack(sector,controller.signal),base&&unpack(base,controller.signal)]);
      if(support){
        if(support.length%3 || support.length>49152)throw new Error('Soportes inválidos');
        const table=new Uint16Array(32768);
        const snow=new Uint8Array(16384);
        for(let i=0;i<support.length;i+=3){
          table[support[i]*2]=support[i+1];
          table[support[i]*2+1]=support[i+2]&4095;
          snow[support[i]]=support[i+2]>>>12;
        }
        data.support=table;data.snow=snow;
      }
      if(data.length<81920 || (data.length-81920)%7)throw new Error('Sector incompleto');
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
    const a=Math.PI/4+(p.angle||0);
    const radius=Math.hypot(halfW,halfH*Math.sqrt(3))+90+
      (Number.isFinite(p.focusY)?Math.min(192,Math.SQRT2*Math.abs(p.focusY-(p.y??70))):0);
    const ground=p.mode==='ground';
    const rx=ground?(p.far??104)+8:relief?radius:halfW;
    const rz=ground?rx:relief?radius:halfH;
    const list=[], neighbors=[];
    for (const step of [1,4,16]) {
      const size=128*step;
      const x0=Math.floor((p.x-rx)/size), x1=Math.floor((p.x+rx)/size);
      const z0=Math.floor((p.z-rz)/size), z1=Math.floor((p.z+rz)/size);
      if ((x1-x0+1)*(z1-z0+1)>(step===1 && p.zoom>=6?65:36) && step!==16) continue;
      if(step===16){
        const prefix=p.layer+'/16/';
        for(const [label,file] of Object.entries(info.indices?.[p.layer]?info.band:info.files)){
          if(!label.startsWith(prefix))continue;
          const [x,z]=label.slice(prefix.length).split('/').map(Number);
          if(x<x0||x>x1||z<z0||z>z1)continue;
          const dist=Math.hypot((x+.5)*size-p.x,(z+.5)*size-p.z);
          list.push({file,x,z,step,dist});
        }
        break;
      }
      for (let x=x0-1;x<=x1+1;x++) for (let z=z0-1;z<=z1+1;z++) {
        const label=[p.layer,step,x,z].join('/');
        const sector=(info.indices?.[p.layer]?info.band:info.files)[label];
        const file=sector && info.supports?.[label]?sector+':'+info.supports[label]:sector;
        if (!file) continue;
        const dx=(x+.5)*size-p.x, dz=(z+.5)*size-p.z;
        const outside=x<x0 || x>x1 || z<z0 || z>z1 ||
          (relief && !p.rotating && Math.abs(dx*Math.cos(a)-dz*Math.sin(a))>halfW+size*Math.SQRT1_2+32);
        (outside ? neighbors : list).push({file,x,z,step,dist:dx*dx+dz*dz});
      }
      break;
    }
    const near=(a,b)=>a.dist-b.dist;
    return {list:list.sort(near).slice(0,list[0]?.step===16?list.length:65), neighbors:neighbors.sort(near)};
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

  const indices=new Map();
  let active;
  window.krakenEmpty=empty=>{
    const hint=document.getElementById('findBand');
    if(hint)hint.hidden=!empty || !active?.index;
  };
  window.addEventListener('kraken-find',async()=>{
    const view=active;
    if(!view?.index)return;
    const {p}=view;
    const candidates=[];
    for(const [key,file] of Object.entries(info.band)){
      const [z,x,step]=key.split('/').reverse().map(Number);
      if(step===1)candidates.push({file,x,z,d:Math.hypot(x*128+64-p.x,z*128+64-p.z)});
    }
    candidates.sort((a,b)=>a.d-b.d);
    const button=document.getElementById('findBand');
    button.disabled=true;
    try{
      let target=null,score=-1;
      for(const item of candidates.slice(0,12)){
        const data=await tile(item.file);
        if(active?.index!==view.index)return;

        // Choose a populated patch, not just the midpoint of a sparse tile.
        for(let j=0;j<128;j+=8)for(let i=0;i<128;i+=8){
          let n=0,last;
          for(let z=j;z<j+8;z++)for(let x=i;x<i+8;x++){
            if(data[(z*128+x)*5]!==32768){n++;last={x:item.x*128+x,z:item.z*128+z};}
          }
          if(n && n>score){score=n;target=last;}
        }
        if(score>=24)break;
      }
      if(target){
        window.dispatchEvent(new CustomEvent('kraken-center',{detail:target}));
        button.textContent='Sin cuevas acá · Buscar cerca';
      }else button.textContent='Franja vacía · Probá otra altura';
    }catch{button.textContent='Reintentar búsqueda';}
    finally{button.disabled=false;}
  });
  // Keep the overview out of the close-range LRU. Its downloads must survive
  // camera changes, but should never hold up the first detailed frame.
  const landscape=new Map();
  let overviewJob,detailTimer;
  function panorama(p,index) {
    if(p.mode!=='ground' || index){
      overviewJob?.cancel.abort();overviewJob=null;return;
    }
    const overview=[],middle=[];
    const layer=info.layers.find(l=>l.id===p.layer);
    p.horizon=Math.max(512,Math.hypot(layer.maxX-layer.minX,layer.maxZ-layer.minZ,2600)+128);
    const tag=[p.layer,info.updated,Math.floor(p.x/128),Math.floor(p.z/128)].join('|');
    if(overviewJob?.tag!==tag){
      overviewJob?.cancel.abort();
      const prefix=p.layer+'/';
      for(const [path,file] of Object.entries(info.files)){
        if(!path.startsWith(prefix))continue;
        const [step,x,z]=path.slice(prefix.length).split('/').map(Number);
        if(step!==16 && step!==4)continue;
        const side=128*step;
        const dist=Math.hypot(Math.max(0,Math.abs((x+.5)*side-p.x)-side/2),
                              Math.max(0,Math.abs((z+.5)*side-p.z)-side/2));
        if(step===4 && dist>620)continue;
        (step===16?overview:middle).push({file,x,z,step,dist});
      }
      const near=(a,b)=>a.dist-b.dist;
      const all=[...overview.sort(near),...middle.sort(near)];
      const job=overviewJob={tag,all,cancel:new AbortController(),running:false};
      job.load=async()=>{
        if(job.running || job.cancel.signal.aborted)return;
        job.running=true;
        let pos=0;
        await Promise.all(Array.from({length:3},async()=>{
          while(pos<all.length && !job.cancel.signal.aborted){
            const item=all[pos++];
            if(landscape.has(item.file))continue;
            const ctrl=new AbortController(),stop=()=>ctrl.abort();
            const timeout=setTimeout(stop,20000);
            job.cancel.signal.addEventListener('abort',stop,{once:true});
            try{
              const data=await unpack(item.file,ctrl.signal);
              if(data.length!==81920 || ctrl.signal.aborted)continue;
              landscape.set(item.file,data);
              if(!detailTimer)detailTimer=setTimeout(()=>{
                detailTimer=null;
                if(overviewJob)window.dispatchEvent(new Event('kraken-detail'));
              },240);
            }catch{/* Retry a missing tile on the next refresh. */}
            finally{clearTimeout(timeout);job.cancel.signal.removeEventListener('abort',stop);}
          }
        }));
        const keep=new Set(overviewJob?.all.map(e=>e.file));
        for(const k of landscape.keys())if(landscape.size>48&&!keep.has(k))landscape.delete(k);
        job.running=false;
        job.retry=Date.now()+30000;
      };
    }
    const job=overviewJob;
    if(!job.retry || Date.now()>job.retry)job.load();
    p.distant=job.all.filter(t=>landscape.has(t.file)).map(t=>({...t,data:landscape.get(t.file)}));
    p.mediumReady=job.all.every(t=>t.step!==4||landscape.has(t.file));
    p.overviewReady=job.all.every(t=>t.step!==16||landscape.has(t.file));
  }

  async function draw(p,signal,present,preview=false) {
    clearTimeout(warming);
    const index=info.indices?.[p.layer];
    if(index && info.loaded!==index){
      const band=indices.get(index)??json(await read(index,index,signal,true));
      if(indices.size>=8)indices.delete(indices.keys().next().value);
      indices.set(index,band);
      signal.throwIfAborted();
      if(info.indices?.[p.layer]!==index)return;
      info.band=band;
      info.loaded=index;
    }
    panorama(p,index);
    const {list,neighbors}=sectors(p);
    active={index,p};
    if(!index || !list.length)window.krakenEmpty(!list.length);
    const needed=new Set(list.map(n=>n.file));
    const exterior=index && p.mode==='ground' && info.files[[p.layer.split('@')[0],1,Math.floor(p.x/128),Math.floor(p.z/128)].join('/')];
    if(exterior)needed.add(exterior);
    // Keep downloads useful to this camera. A large pan or dimension change
    // must not sit behind stale requests from a previous view.
    for (const [file,job] of pending) if (!needed.has(file)) {
      job.controller.abort();
      pending.delete(file);
    }
    const surface=exterior?tile(exterior).then(data=>{p.exterior=data;}).catch(()=>{}):Promise.resolve();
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
    await Promise.all([ready,surface]);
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


(() => {
  const $=id=>document.getElementById(id);
  const dim=document.createElement('select'),light=document.createElement('select');
  dim.setAttribute('aria-label','Dimensión');
  light.setAttribute('aria-label','Iluminación');
  light.append(new Option('Último estado','last'),new Option('Día','day'),new Option('Noche','night'));
  const emit=(type,detail)=>window.dispatchEvent(new CustomEvent('kraken-'+type,{detail}));
  const slider=$('band');
  let bands=[],dimension,previous='',timer;
  function show(n){
    const y=bands[n]?.y;
    const text=y==null?'Superficie':'Y '+(y-8)+' a '+(y+7);
    $('surface').textContent=text;
    slider.setAttribute('aria-valuetext',text);
    slider.style.setProperty('--pos',100*n/Math.max(1,Number(slider.max))+'%');
  }
  function select(id){
    clearTimeout(timer);
    timer=null;
    $('findBand').hidden=true;
    emit('layer',id);
  }
  dim.onchange=()=>select(dim.value);
  light.onchange=()=>emit('light',light.value);
  $('surface').onclick=()=>select(dimension);
  $('findBand').onclick=()=>emit('find');
  slider.oninput=()=>{
    clearTimeout(timer);
    show(+slider.value);
    const next=bands[+slider.value];
    timer=setTimeout(()=>select(next.id),95);
  };
  slider.onchange=()=>select(bands[+slider.value].id);
  window.krakenLayers=(layers,id)=>{
    const current=layers.find(l=>l.id===id);
    if(!current)return;
    dimension=current.dimension??current.id;
    const fingerprint=JSON.stringify([dimension,layers.map(l=>l.id)]);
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
      bands=layers.filter(l=>l.dimension===dimension && Number.isFinite(l.y)).sort((a,b)=>a.y-b.y);
      bands.push(worlds.find(l=>l.id===dimension));
      slider.max=bands.length-1;
      $('depth').hidden=bands.length<2;
      if(!dim.isConnected){
        $('world').classList.add('pickers');
        $('world').append(dim,light);
        $('layers').hidden=true;
      }
    }
    dim.value=dimension;
    if(!timer){
      slider.value=bands.findIndex(l=>l.id===id);
      show(+slider.value);
    }
  };
})();
