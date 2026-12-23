(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const atlas = $('atlas'), terrain = $('terrain'), select = $('layers');
  const bar = document.querySelector('.scale i'), distance = document.querySelector('.scale span');
  const keyName = window.KrakenStatic ? 'kraken.static.key' : 'kraken.map.key';
  const key = new URLSearchParams(location.hash.slice(1)).get('k');
  let token = key;
  if (location.hash && !window.KrakenStatic) history.replaceState(null, '', location.pathname);
  try {
    if (key !== null) sessionStorage.setItem(keyName, key);
    else token = sessionStorage.getItem(keyName);
  } catch { /* El navegador privado puede bloquear el almacenamiento. */ }
  window.addEventListener('hashchange', () => {
    if (location.hash) location.reload();
  });

  function notice(text, working = true) {
    $('message').textContent = text;
    $('notice').hidden = !text;
    $('notice').classList.toggle('working', working);
  }

  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  const rx = Math.SQRT1_2, ry = Math.sqrt(1 / 6);
  const camera = { x: 0, z: 0, zoom: 14, mode: '3d' };
  const pointers = new Map();
  let layers = [], layer, frame, viewport;
  let clockPending=false;
  const direct = !!window.KrakenStatic?.frame;
  const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  let timer, drawing, busy = false, retryAt = 0, metadataAt = 0, revision = 0;
  let due = Infinity, work, lastMotion = -Infinity, lastDraw = -Infinity;

  let hd = !location.hostname.endsWith('.lhr.life'), updated;
  $('hd').setAttribute('aria-pressed', String(hd));
  $('hd').onclick = () => {
    const old = viewport.dpi;
    hd = !hd;
    $('hd').setAttribute('aria-pressed', String(hd));
    measure();
    camera.zoom *= viewport.dpi / old;
    changed(0);
  };
  function measure() {
    const width = terrain.clientWidth, height = terrain.clientHeight;
    // Draw beyond the screen so CSS panning can continue between GPU passes.
    const margin = direct ? 1.42 : 1.12;
    const w = Math.max(128, width * margin), h = Math.max(128, height * margin);
    const maxSide = direct ? (hd ? 2800 : 1160) : (hd ? 1800 : 740);
    const pixels = direct && hd ? (navigator.deviceMemory<=4 ? 2300000 : 3200000) : 2000000;
    const dpi = Math.min(devicePixelRatio || 1, hd ? 3 : 0.95, maxSide/h, maxSide/w, Math.sqrt(pixels/(w*h)));
    viewport = { width, height, dpi, w: Math.max(128, Math.floor(w * dpi)), h: Math.max(128, Math.floor(h * dpi)) };
  }

  function project(x, z, scale) {
    return camera.mode === '3d' ? [(x-z)*rx*scale, (x+z)*ry*scale] : [x*scale, z*scale];
  }
  function unproject(x, y) {
    const scale = camera.zoom / viewport.dpi;
    if (camera.mode === '2d') return [x / scale, y / scale];
    return [(x/rx + y/ry) / (2*scale), (y/ry - x/rx) / (2*scale)];
  }

  function paint() {
    drawing = null;
    if (!layer) return;
    const scale = camera.zoom / viewport.dpi;
    if (frame && frame.mode === camera.mode && frame.layer === layer.id) {
      const [x, y] = project(frame.x-camera.x, frame.z-camera.z, scale);
      const ratio = Math.max(scale * frame.dpi / frame.zoom,
        viewport.width*frame.dpi/frame.w, viewport.height*frame.dpi/frame.h);
      const left = Math.max(0,(frame.w*ratio/frame.dpi-viewport.width)/2);
      const top = Math.max(0,(frame.h*ratio/frame.dpi-viewport.height)/2);
      const drift = frame.drift * Math.max(0,1-(performance.now()-frame.start)/170)**2;
      if (Math.abs(drift)>0.05) drawing=requestAnimationFrame(paint);
      // Stop at the buffered edge while waiting for terrain, never translate
      // the last good image completely off screen.
      frame.img.style.transform = 'translate3d(calc(-50% + '+clamp(x,-left,left)+'px),calc(-50% + '+
        clamp(y+drift,-top,top)+'px),0) scale('+ratio+')';
    }
    $('coords').textContent = 'X ' + Math.round(camera.x) + '   Z ' + Math.round(camera.z);
    const unit = 10 ** Math.floor(Math.log10(75 / scale));
    const factor = 5*unit*scale <= 75 ? 5 : 2*unit*scale <= 75 ? 2 : 1;
    const blocks = Math.max(1, Math.round(factor * unit));
    bar.style.width = blocks * scale + 'px';
    distance.textContent = blocks + (blocks === 1 ? ' bloque' : ' bloques');
    $('closer').disabled = camera.zoom >= 48;
    $('farther').disabled = camera.zoom <= 0.05;
  }

  function schedule(delay, earliest = false) {
    const at = Math.max(Date.now()+delay, retryAt);
    if (earliest && due<=at) return;
    clearTimeout(timer);
    due = Infinity;
    if (!document.hidden && token) {
      due=at;
      timer=setTimeout(()=>{due=Infinity;load();},Math.max(0,at-Date.now()));
    }
  }
  function changed(delay = 100) {
    if (!layer) return;
    camera.x = clamp(camera.x, layer.minX, layer.maxX);
    camera.z = clamp(camera.z, layer.minZ, layer.maxZ);
    camera.zoom = clamp(camera.zoom, 0.05, 48);
    revision++;
    if (!drawing) drawing = requestAnimationFrame(paint);
    if (work) {
      const p=work.params;
      if (p.layer!==layer.id || p.mode!==camera.mode ||
          (direct && (Math.abs(camera.x-p.x)+Math.abs(camera.z-p.z))*camera.zoom>Math.max(p.w,p.h)*2))
        work.controller.abort();
    }
    // Throttle rather than debounce. Long drags keep requesting new terrain.
    const gap = direct ? 58 : 240;
    schedule(delay ? Math.max(0,gap-(performance.now()-lastDraw)) : 0,true);
  }

  function center(fit) {
    const { minX, minZ, maxX, maxZ } = layer;
    camera.x = (minX + maxX) / 2;
    camera.z = (minZ + maxZ) / 2;
    camera.zoom = 14;
    if (fit) {
      const dx = maxX-minX+1, dz = maxZ-minZ+1;
      const width = camera.mode === '3d' ? (dx+dz)*rx : dx;
      const height = camera.mode === '3d' ? (dx+dz)*ry + 80 : dz;
      camera.zoom = viewport.dpi * Math.min(viewport.width*0.82/width, viewport.height*0.72/height);
    } else if (minX <= 0 && maxX >= 0 && minZ <= 0 && maxZ >= 0) {
      camera.x = camera.z = 0;
    }
    changed(0);
  }

  function clearFrame() {
    if (frame?.img.src) URL.revokeObjectURL(frame.img.src);
    frame = null;
    terrain.replaceChildren();
    atlas.classList.remove('has-map');
  }
  function choose(next) {
    if (!next) return;
    const change = next.id !== layer?.id;
    const reset = !layer || (layer.dimension ?? layer.id)!==(next.dimension ?? next.id);
    layer = next;
    select.value = next.id;
    $('worldName').textContent = next.name;
    $('tools').hidden = $('world').hidden = false;
    if (change) {
      if (!frame) notice('Cargando el mundo…');
      else frame.img.style.opacity = '0.68';
      if (reset) center(false);
      else changed(0);
    }
    window.krakenLayers?.(layers,layer.id);
  }
  window.addEventListener('kraken-layer', e=>{
    if (layer?.id!==e.detail) choose(layers.find(l=>l.id===e.detail));
  });
  async function get(path, signal) {
    if (window.KrakenStatic) return window.KrakenStatic(path, token, signal);
    const result = await fetch(path, {
      signal, headers: { Authorization: 'Bearer ' + token },
      mode: 'same-origin', redirect: 'error', credentials: 'omit', cache: 'no-store'
    });
    if (!result.ok) throw result;
    return result;
  }
  async function metadata(signal) {
    const data = await (await get('/api/map', signal)).json();
    const ticks = ((data.dayTime % 24000) + 24000) % 24000;
    const minutes = (360 + Math.floor(ticks * 60 / 1000)) % 1440;
    const clock = [Math.floor(minutes/60), minutes % 60].map(n => String(n).padStart(2,'0')).join(':');
    const weather = data.rain ? (data.thunder ? 'Tormenta' : 'Lluvia') : (ticks >= 13000 && ticks <= 23000 ? 'Noche' : 'Despejado');
    $('sky').textContent = (data.live ? weather : 'Último registro') + ' · ' + (data.exact ? '' : '≈ ') + clock;
    updated = [data.updated, Math.floor(ticks/300), weather, data.live].join('|');
    layers = data.layers;
    if (!layers.length) {
      clearFrame();
      notice('Esperando el terreno del servidor…');
      return false;
    }
    if (layers.length !== select.length || layers.some((l,i) => String(l.id) !== select[i].value || l.name !== select[i].text)) {
      select.replaceChildren(...layers.map(l => new Option(l.name, l.id)));
      select.disabled = layers.length === 1;
    }
    choose(layers.find(l => l.id === layer?.id) || layers.find(l => l.id === 'minecraft:overworld') || layers[0]);
    metadataAt = Date.now() + 10000;
    return true;
  }

  function present(source, params, dpi, version, building, altitude=0) {
    if (layer?.id!==params.layer || camera.mode!==params.mode) return;
    const old=frame;
    let img=source;
    if (direct) {
      // The WebGL back buffer remains offscreen. Copy only a finished pass to
      // this front canvas so yielding inside a frame never clears the visible map.
      img=old?.img ?? document.createElement('canvas');
      if (img.width!==params.w) img.width=params.w;
      if (img.height!==params.h) img.height=params.h;
      img.getContext('2d',{alpha:false}).drawImage(source,0,0);
      img.setAttribute('role','img');
      img.setAttribute('aria-label','Terreno de '+layer.name);
    }
    img.style.width=params.w/dpi+'px';
    img.style.height=params.h/dpi+'px';
    img.style.opacity='';
    const start=performance.now();
    let drift=0;
    if (smooth && old?.layer===params.layer && old.mode===params.mode) {
      // Moving over a tree or cliff changes the projected origin. Ease just
      // this height correction, without delaying the user's touch translation.
      drift=old.drift*Math.max(0,1-(start-old.start)/170)**2 +
        (old.altitude-altitude)*2*ry*camera.zoom/viewport.dpi;
      drift=clamp(drift,-viewport.height*.2,viewport.height*.2);
    }
    frame={...params,img,dpi,updated,building,version,altitude,drift,start};
    if (old?.img!==img) terrain.replaceChildren(img);
    if (old?.img.src) URL.revokeObjectURL(old.img.src);
    atlas.classList.add('has-map');
    notice('');
    if (drawing) cancelAnimationFrame(drawing);
    paint();
  }

  async function load() {
    if (busy || !token || document.hidden) return;
    busy=true;
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(), direct ? 60000 : hd ? 540000 : 150000);
    let pending, delay=15000, version=revision;
    try {
      if (Date.now()>=metadataAt && !await metadata(controller.signal)) {
        delay=7000;
        return;
      }
      version=revision;
      if (frame && !frame.building && frame.version===revision && frame.updated===updated) {
        notice('');
        return;
      }
      const moving=direct && frame && performance.now()-lastMotion<115;
      const quality=moving ? 0.68 : 1;
      const dpi=viewport.dpi*quality;
      const params={lite:hd?0:1,layer:layer.id,
        x:direct ? camera.x : Math.round(camera.x), z:direct ? camera.z : Math.round(camera.z),
        zoom:Number((camera.zoom*quality).toFixed(5)),mode:camera.mode,
        w:Math.ceil(viewport.w*quality),h:Math.ceil(viewport.h*quality)};
      work={controller,params};
      lastDraw=performance.now();
      if (direct) {
        params.y=layer.y;
        await window.KrakenStatic.frame(params,controller.signal,(canvas,altitude,partial=false)=>{
          if (!controller.signal.aborted) present(canvas,params,dpi,version,partial||moving,altitude);
        },!frame);
        if (moving) delay=Math.max(0,120-(performance.now()-lastMotion));
        return;
      }
      const response=await get('/api/view?'+new URLSearchParams(params),controller.signal);
      const building=response.headers.get('X-Atlas-Building')==='1';
      if (building) delay=5000;
      if (!building || response.headers.get('Content-Type')?.startsWith('image/')) {
        const img=new Image();
        img.alt='Terreno de '+layer.name;
        img.src=pending=URL.createObjectURL(await response.blob());
        await img.decode();
        if (controller.signal.aborted) return;
        present(img,params,dpi,version,building);
        pending=null;
      }
      if (!frame && building) notice('Completando la vista…');
    } catch (error) {
      if (error.status===401 || error.status===403) {
        token=layer=null;
        layers=[];
        select.replaceChildren();
        $('worldName').textContent='';
        clearFrame();
        $('world').hidden=$('tools').hidden=true;
        try { sessionStorage.removeItem(keyName); } catch {}
        notice('Acceso privado. Abrí el enlace completo de Kraken.',false);
      } else if (!controller.signal.aborted || version===revision) {
        const paused=error.status===429 || error.status===503;
        delay=clamp(Number(error.headers?.get('Retry-After')) || 5,1,120)*1000;
        if (paused) retryAt=Date.now()+delay;
        if (error.message?.includes('WebGL 2')) notice(error.message,false);
        else notice(paused?'Mapa en pausa. Reintentando…':'Reconectando al mapa…');
      }
    } finally {
      if (pending) URL.revokeObjectURL(pending);
      clearTimeout(timeout);
      work=null;
      busy=false;
      const gap=direct?58:240;
      schedule(version===revision && !clockPending ? delay :
        (controller.signal.aborted ? 0 : Math.max(0,gap-(performance.now()-lastDraw))));
      clockPending=false;
    }
  }

  window.addEventListener('kraken-clock',()=>{
    metadataAt=0;
    if(!busy) schedule(0); else clockPending=true;
  });
  function mode(value) {
    if (camera.mode === value) return;
    atlas.dataset.mode = camera.mode = value;
    $('flat').setAttribute('aria-pressed', value === '2d');
    $('relief').setAttribute('aria-pressed', value === '3d');
    changed(0);
  }

  // Keep the same world point under the moving midpoint of a pinch.
  function move(fromX, fromY, toX, toY, factor = 1) {
    if (!layer) return;
    const [x, z] = unproject(fromX, fromY);
    camera.zoom = clamp(camera.zoom*factor, 0.05, 48);
    const [nx, nz] = unproject(toX, toY);
    camera.x += x-nx;
    camera.z += z-nz;
    lastMotion=performance.now();
    changed();
  }
  function zoom(factor, x = 0, y = 0) { move(x,y,x,y,factor); }
  function gesture() {
    const [a, b = a] = pointers.values();
    return [(a.x+b.x-viewport.width)/2, (a.y+b.y-viewport.height)/2, Math.max(2, Math.hypot(a.x-b.x,a.y-b.y))];
  }
  terrain.addEventListener('pointerdown', e => {
    if (!layer || e.button !== 0 || pointers.size >= 2) return;
    terrain.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x:e.clientX, y:e.clientY });
  });
  terrain.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    const [x,y,d] = gesture();
    pointers.set(e.pointerId, { x:e.clientX, y:e.clientY });
    const [nx,ny,nd] = gesture();
    move(x,y,nx,ny,nd/d);
  });
  function release(e) {
    if (!pointers.delete(e.pointerId) || pointers.size) return;
    lastMotion=-Infinity;
    if (frame?.building || frame?.version!==revision) schedule(0,true);
  }
  for (const type of ['lostpointercapture','pointerup','pointercancel'])
    terrain.addEventListener(type,release);
  terrain.addEventListener('wheel', e => {
    if (!layer) return;
    e.preventDefault();
    const delta = e.deltaY * (e.deltaMode ? 28 : 1);
    zoom(Math.exp(clamp(-delta/300,-1,1)), e.clientX-viewport.width/2, e.clientY-viewport.height/2);
  }, { passive:false });
  terrain.addEventListener('dblclick', e => zoom(2, e.clientX-viewport.width/2, e.clientY-viewport.height/2));
  terrain.addEventListener('keydown', e => {
    if (!layer || e.ctrlKey || e.metaKey || e.altKey) return;
    const x = viewport.width*0.15, y = viewport.height*0.15;
    switch (e.key) {
      case 'ArrowLeft': move(-x,0,0,0); break;
      case 'ArrowRight': move(x,0,0,0); break;
      case 'ArrowUp': move(0,-y,0,0); break;
      case 'ArrowDown': move(0,y,0,0); break;
      case '+': case '=': zoom(1.6); break;
      case '-': zoom(1/1.6); break;
      case 'Home': center(false); break;
      default: return;
    }
    e.preventDefault();
  });
  select.onchange = () => choose(layers[select.selectedIndex]);
  $('closer').onclick = () => zoom(1.6);
  $('farther').onclick = () => zoom(1/1.6);
  $('home').onclick = () => center(false);
  $('fit').onclick = () => center(true);
  $('flat').onclick = () => mode('2d');
  $('relief').onclick = () => mode('3d');
  window.addEventListener('resize', () => {
    const dpi=viewport.dpi;
    measure();
    camera.zoom *= viewport.dpi/dpi;
    changed(160);
  });
  document.addEventListener('visibilitychange', () => {
    pointers.clear();
    schedule(0);
  });
  window.addEventListener('online', () => schedule(0));
  measure();
  if (token) {
    notice('Cargando el mundo…');
    schedule(0);
  } else notice('Acceso privado. Abrí el enlace completo de Kraken.', false);
})();
