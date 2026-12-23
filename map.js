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
  const camera = { x: 0, z: 0, zoom: 14, mode: '3d', angle:0, focusY:null };
  const dimensionOf=l=>l.dimension??l.id;
  let exterior, following=false;
  const pointers = new Map();
  let layers = [], layer, frame, viewport;
  let clockPending=false;
  const direct = !!window.KrakenStatic?.frame;
  const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  let timer, drawing, busy = false, retryAt = 0, metadataAt = 0, revision = 0;
  let due = Infinity, work, lastMotion = -Infinity, lastDraw = -Infinity;
  const compass=document.querySelector('.compass svg'), north=document.querySelector('.compass span');
  let orbit=false, orbitFrame, lastTurn=0, rotating=false, tap, pickSerial=0, twist=0;
  let firstTap, previousView, travelTimer, fromGround=false;
  const travel=document.createElement('div'), travelText=document.createElement('span');
  const travelBack=document.createElement('button');
  if (direct) {
    travel.id='travel';
    travel.className='panel';
    travel.hidden=true;
    travelText.setAttribute('role','status');
    travelBack.id='travelBack';
    travelBack.type='button';
    travelBack.textContent='Volver';
    travelBack.title='Volver a la vista anterior (Z)';
    travelBack.onclick=returnToView;
    travel.append(travelText,travelBack);
    $('tools').append(travel);
    $('help').textContent+=' Tocá dos veces o hacé doble clic para mover la cámara a un bloque. Z vuelve a la vista anterior.';
  }
  const ground=direct && $('explore') && $('groundControls') && window.KrakenGround?.({
    camera,exit:()=>mode('3d'),redraw(settled=false,moved=false) {
      lastMotion=settled ? -Infinity : performance.now();
      if (moved && layer && ground.height!=null) {
        following=true;
        if (followHeight()) return;
      }
      changed(settled ? 0 : 1);
    }
  });
  if (ground) {
    $('explore').hidden=false;
    $('explore').onclick=()=>mode('ground');
    $('help').textContent+=' En Explorar, arrastrá para mirar o usá las flechas. Movete con W, A, S y D. Subí con E y bajá con Q. Espacio vuelve al suelo y Escape sale de Explorar.';
  }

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

  function project(x, z, scale, angle=0) {
    const a=Math.PI/4+angle;
    return camera.mode==='3d' ? [(x*Math.cos(a)-z*Math.sin(a))*scale,
      (x*Math.sin(a)+z*Math.cos(a))*scale/Math.sqrt(3)] : [x*scale,z*scale];
  }
  function unproject(x, y) {
    const scale = camera.zoom / viewport.dpi;
    if (camera.mode === '2d') return [x / scale, y / scale];
    const a=Math.PI/4+camera.angle;
    return [(x*Math.cos(a)+Math.sqrt(3)*y*Math.sin(a))/scale,
            (-x*Math.sin(a)+Math.sqrt(3)*y*Math.cos(a))/scale];
  }

  function paint() {
    drawing = null;
    if (!layer) return;
    const scale = camera.zoom / viewport.dpi;
    const exploring=camera.mode==='ground';
    if (frame && !exploring && frame.mode === camera.mode && frame.layer === layer.id) {
      const [x, y] = project(frame.x-camera.x, frame.z-camera.z, scale,frame.angle);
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
    if (direct && compass && north) {
      const a=Math.PI/4+(frame?.angle || 0);
      const dir=exploring ? a : camera.mode==='3d'?Math.atan2(Math.sin(a),Math.cos(a)/Math.sqrt(3)):0;
      compass.style.transform='rotate('+dir+'rad)';
      north.style.cssText='left:50%;top:50%;right:auto;transform:translate(-50%,-50%) translate('+
        17*Math.sin(dir)+'px,'+(-17*Math.cos(dir))+'px)';
    }
    const elevation=ground ? ground.height : null;
    const y=elevation!=null?'   Y '+elevation.toFixed(1):'';
    const block=direct?Math.floor:Math.round;
    $('coords').textContent = 'X ' + block(camera.x) + y + '   Z ' + block(camera.z);
    if (exploring) return;
    const unit = 10 ** Math.floor(Math.log10(75 / scale));
    const factor = 5*unit*scale <= 75 ? 5 : 2*unit*scale <= 75 ? 2 : 1;
    const blocks = Math.max(1, Math.round(factor * unit));
    bar.style.width = blocks * scale + 'px';
    distance.textContent = blocks + (blocks === 1 ? ' bloque' : ' bloques');
    $('closer').disabled = camera.zoom >= 48;
    $('farther').disabled = camera.zoom <= minimumZoom();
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
  function minimumZoom(){
    if(!direct || !layer)return .05;
    return Math.max(.001,Math.min(.05,viewport.dpi*Math.min(viewport.width,viewport.height)*.65/
      (layer.maxX-layer.minX+layer.maxZ-layer.minZ+2)));
  }
  function changed(delay = 100) {
    if (!layer) return;
    camera.x = clamp(camera.x, layer.minX, layer.maxX);
    camera.z = clamp(camera.z, layer.minZ, layer.maxZ);
    camera.zoom = clamp(camera.zoom,minimumZoom(),48);
    revision++;
    if (!drawing) drawing = requestAnimationFrame(paint);
    if (work) {
      const p=work.params;
      if (p.layer!==layer.id || p.mode!==camera.mode ||
          (direct && (Math.abs(camera.x-p.x)+Math.abs(camera.z-p.z))*camera.zoom>Math.max(p.w,p.h)*2))
        work.controller.abort();
    }
    // Throttle rather than debounce. Long drags keep requesting new terrain.
    const gap = orbit || rotating || camera.mode==='ground' ? 32 : direct ? 58 : 240;
    schedule(delay ? Math.max(0,gap-(performance.now()-lastDraw)) : 0,true);
  }

  window.addEventListener('kraken-detail',()=>{
    if (camera.mode==='ground') changed(0);
  });

  function center(fit) {
    stopOrbit();
    following=false;
    if (ground) {
      ground.reset();
      if (Number.isFinite(layer.y)) ground.setHeight(layer.y);
    }
    camera.angle=0;
    camera.focusY=null;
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
  function followHeight() {
    const y=ground.height;
    if (camera.mode!=='ground' || !following || y==null || !layer) return false;
    const dimension=dimensionOf(layer);
    // The exterior floor can change at every column. Never compare the
    // spectator against the hill or roof that was under a previous frame.
    if (!exterior || exterior.dimension!==dimension ||
        exterior.x!==Math.floor(camera.x) || exterior.z!==Math.floor(camera.z)) return false;
    following=false;
    const surface=layers.find(l=>l.id===dimension);
    const band=layers.find(l=>dimensionOf(l)===dimension && Number.isFinite(l.y) &&
      y>=l.y-8 && y<l.y+8);
    const next=exterior.height!=null && y>=exterior.height ? surface : band??surface;
    if (!next || next.id===layer.id) return false;
    choose(next,'motion');
    return true;
  }
  function choose(next,reason='slider') {
    if (!next) return;
    const change = next.id !== layer?.id;
    const reset = !layer || dimensionOf(layer)!==dimensionOf(next);
    layer = next;
    select.value = next.id;
    $('worldName').textContent = next.name;
    $('tools').hidden = $('world').hidden = false;
    if (change) {
      stopOrbit();
      following=false;
      if (reset) {
        previousView=null;
        fromGround=false;
        travel.hidden=true;
        exterior=null;
      } else if (ground && reason==='slider') {
        ground.setHeight(Number.isFinite(next.y)?next.y:null);
      }
      camera.focusY=null;
      if (!frame) notice('Cargando el mundo…');
      else if (reason!=='motion') frame.img.style.opacity = '0.68';
      if (reset) center(false);
      else changed(0);
    }
    window.krakenLayers?.(layers,layer.id);
  }
  window.addEventListener('kraken-layer', e=>{
    if (layer?.id!==e.detail) choose(layers.find(l=>l.id===e.detail));
  });
  window.addEventListener('kraken-center',({detail})=>{
    if (!layer || !Number.isFinite(detail?.x) || !Number.isFinite(detail.z)) return;
    stopOrbit();
    following=false;
    if (ground) ground.setHeight(layer.y??null);
    camera.focusY=null;
    camera.x=detail.x;
    camera.z=detail.z;
    changed(0);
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
    const label=data.lightMode==='day'?'Día':data.lightMode==='night'?'Noche':data.live?weather:'Último estado';
    $('sky').textContent = label + ' · ' + (data.exact ? '' : '≈ ') + clock;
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
    if (params.mode==='ground') {
      const y=source.surfaceY;
      exterior={dimension:dimensionOf(layer),x:Math.floor(params.x),z:Math.floor(params.z),
        height:Number.isFinite(y) && y!==-32768 ? y : null};
      if (followHeight()) return;
    }
    // Start looking toward open terrain, without flashing the obstructed frame.
    if (params.mode==='ground' && ground.orient(params,source.openHeading)) {
      changed(0);
      return;
    }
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
    const exploring=params.mode==='ground';
    img.style.width=exploring?'100%':params.w/dpi+'px';
    img.style.height=exploring?'100%':params.h/dpi+'px';
    if (exploring) {
      img.style.transform='translate3d(-50%,-50%,0)';
      if (!building || !params.landing) ground.update(altitude,params);
    }
    img.style.opacity='';
    const start=performance.now();
    let drift=0;
    if (!exploring && smooth && old?.layer===params.layer && old.mode===params.mode && params.focusY==null) {
      // Moving over a tree or cliff changes the projected origin. Ease just
      // this height correction, without delaying the user's touch translation.
      drift=old.drift*Math.max(0,1-(start-old.start)/170)**2 +
        (old.altitude-altitude)*2*ry*camera.zoom/viewport.dpi;
      drift=clamp(drift,-viewport.height*.2,viewport.height*.2);
    }
    frame={...params,img,dpi,updated,building,version,altitude,drift,start,pick:source.krakenPick};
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
      const quality=orbit || rotating ? 0.66 : moving ? 0.68 : 1;
      const dpi=viewport.dpi*quality;
      const params={lite:hd?0:1,layer:layer.id,
        x:direct ? camera.x : Math.round(camera.x), z:direct ? camera.z : Math.round(camera.z),
        zoom:Number((camera.zoom*quality).toFixed(5)),mode:camera.mode,
        w:Math.ceil(viewport.w*quality),h:Math.ceil(viewport.h*quality)};
      work={controller,params};
      lastDraw=performance.now();
      if (direct) {
        params.y=layer.y;
        params.angle=camera.angle;
        params.focusY=camera.focusY;
        params.rotating=orbit || rotating;
        params.screenW=viewport.width*dpi;
        params.screenH=viewport.height*dpi;
        if (params.mode==='ground') {
          // Perspective already uses the whole field of view. Don't apply
          // orthographic overscan, which would crop the sky and narrow the lens.
          params.w=Math.max(1,Math.round(params.screenW));
          params.h=Math.max(1,Math.round(params.screenH));
          ground.configure(params);
        }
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
      const gap=orbit || rotating || camera.mode==='ground' ? 32 : direct?58:240;
      schedule(version===revision && !clockPending ? delay :
        (controller.signal.aborted ? 0 : Math.max(0,gap-(performance.now()-lastDraw))));
      clockPending=false;
    }
  }

  window.addEventListener('kraken-clock',()=>{
    metadataAt=0;
    if(!busy) schedule(0); else clockPending=true;
  });
  const controls=$('orbitControls');
  function control(id,label,path,action) {
    const button=document.createElement('button');
    button.type='button';
    button.id=id;
    button.title=label;
    button.setAttribute('aria-label',label);
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    const icon=document.createElementNS(svg.namespaceURI,'path');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    icon.setAttribute('d',path);
    svg.append(icon);
    button.append(svg);
    button.onclick=action;
    controls.append(button);
    return button;
  }
  function updateOrbitButton() {
    const button=$('orbitToggle');
    if (!button) return;
    button.setAttribute('aria-pressed',String(orbit));
    button.title=orbit?'Detener órbita':'Orbitar el centro';
    button.setAttribute('aria-label',button.title);
    button.style.color=orbit?'var(--mint)':'';
    button.querySelector('path').setAttribute('d',orbit?'M8 5v14m8-14v14':
      'M8 18c-3-1-5-3-5-6 0-4 4-7 9-7s9 3 9 7-4 7-9 7m3-3-3 3 3 3M10 9l5 3-5 3z');
  }
  function stopOrbit() {
    pickSerial++;
    if (firstTap) {
      clearTimeout(firstTap.timer);
      firstTap=null;
    }
    rotating=false;
    if (!orbit) return;
    orbit=false;
    cancelAnimationFrame(orbitFrame);
    updateOrbitButton();
    if (layer) changed(0);
  }
  function tick(t) {
    if (!orbit) return;
    if (!busy && t-lastTurn>=31) {
      camera.angle=(camera.angle+Math.min(90,t-lastTurn)*Math.PI/15000)%(2*Math.PI);
      lastTurn=t;
      changed(0);
    }
    orbitFrame=requestAnimationFrame(tick);
  }
  function beginOrbit() {
    if (!direct || camera.mode!=='3d' || !frame || !layer) return;
    if (orbit) return;
    orbit=true;
    lastTurn=performance.now();
    lastMotion=-Infinity;
    updateOrbitButton();
    changed(0);
    orbitFrame=requestAnimationFrame(tick);
  }
  function toggleOrbit() {
    if (orbit) stopOrbit();
    else beginOrbit();
  }
  function turn(radians) {
    if (!direct || camera.mode!=='3d' || !layer) return;
    stopOrbit();
    camera.angle=(camera.angle+radians)%(Math.PI*2);
    lastMotion=performance.now();
    changed(0);
  }
  if (direct && controls) {
    controls.setAttribute('role','group');
    controls.setAttribute('aria-label','Girar la vista');
    control('orbitLeft','Girar a la izquierda (Q)','M3 4v6h6M3 10a9 9 0 1 1 2 8',()=>turn(-Math.PI/12));
    control('orbitToggle','Orbitar el centro','',toggleOrbit);
    control('orbitRight','Girar a la derecha (E)','M21 4v6h-6m6 0a9 9 0 1 0-2 8',()=>turn(Math.PI/12));
    updateOrbitButton();
    $('help').textContent+=' En relieve, tocá un bloque para orbitarlo. Arrastrá para detener el giro. Girá con dos dedos, con el botón derecho o con Q y E. Espacio activa o detiene la órbita. Escape la detiene.';
  }
  function feedback(text) {
    clearTimeout(travelTimer);
    travelText.textContent=text;
    travelBack.hidden=!previousView;
    travel.hidden=false;
    travelTimer=setTimeout(()=>{
      if (!travel.contains(document.activeElement)) travel.hidden=true;
      else travel.addEventListener('focusout',()=>{travel.hidden=true;},{once:true});
    },previousView?8500:2100);
  }
  function returnToView() {
    if (!previousView || !layer) return;
    const destination=layers.find(l=>l.id===previousView.layer);
    if (!destination || dimensionOf(destination)!==dimensionOf(layer)) return;
    stopOrbit();
    fromGround=false;
    following=false;
    const saved=previousView;
    previousView=null;
    if (destination.id!==layer.id) choose(destination,'return');
    mode(saved.camera.mode);
    Object.assign(camera,saved.camera);
    camera.zoom*=viewport.dpi/saved.dpi;
    if (saved.ground) ground.restore(saved.ground);
    terrain.focus({preventScroll:true});
    changed(0);
    feedback('Vista anterior');
  }
  async function pickPoint(point,traveling) {
    const {target,px,py,serial}=point;
    if (serial!==pickSerial || layer?.id!==target.layer || camera.mode!==target.mode) return;
    let hit;
    try { hit=await target.pick(px,py); }
    catch { hit=null; }
    if (serial!==pickSerial || layer?.id!==target.layer || camera.mode!==target.mode) return;
    if (!hit || ![hit.x,hit.y,hit.z].every(Number.isFinite) || hit.y<=-8192 ||
        hit.x<layer.minX || hit.x>layer.maxX+1 || hit.z<layer.minZ || hit.z>layer.maxZ+1) {
      if (traveling) feedback('Elegí un bloque visible');
      return;
    }
    if (traveling) {
      following=false;
      const overview=fromGround && previousView?.ground;
      if (overview) {
        mode('ground');
        camera.angle=previousView.camera.angle;
        camera.zoom=previousView.camera.zoom*viewport.dpi/previousView.dpi;
        ground.restore(overview);
      } else {
        previousView={camera:{...camera},layer:layer.id,dpi:viewport.dpi,
          ground:ground ? ground.snapshot() : null};
      }
      camera.x=hit.x;
      camera.z=hit.z;
      camera.focusY=camera.mode==='3d'?hit.y:null;
      if (camera.mode==='ground') ground.travel(overview || hit.distant ? null : hit.y);
      else {
        camera.zoom=Math.max(camera.zoom,14);
        if (ground) ground.setHeight(hit.distant ? null : hit.y+1.62);
      }
      changed(0);
      const block=Math.floor;
      feedback('Cámara · X '+block(camera.x)+'   Z '+block(camera.z));
      return;
    }
    camera.x=hit.x;
    camera.z=hit.z;
    camera.focusY=hit.y;
    if (ground) ground.setHeight(hit.y+1.62);
    camera.angle=target.angle;
    if (smooth) beginOrbit();
    else changed(0);
  }

  // Pointer events handle mouse, touch and stylus uniformly. Only a short,
  // stationary second tap qualifies. A second finger always cancels the tap.
  function finishTap(e,double) {
    if (!frame?.pick || frame.mode!==camera.mode || frame.layer!==layer?.id) return;
    const bounds=frame.img.getBoundingClientRect();
    const point={target:frame,serial:++pickSerial,
      px:(e.clientX-bounds.left)*frame.w/bounds.width,
      py:(e.clientY-bounds.top)*frame.h/bounds.height};
    if (double) {
      pickPoint(point,true);
      return;
    }
    firstTap={x:e.clientX,y:e.clientY,type:e.pointerType,t:performance.now(),timer:setTimeout(()=>{
      firstTap=null;
      if (point.target.mode==='3d') pickPoint(point,false);
    },350)};
  }

  function mode(value) {
    fromGround=false;
    if (camera.mode===value || (value==='ground' && !ground)) return;
    stopOrbit();
    following=false;
    pointers.clear();
    tap=null;
    if (camera.mode==='ground') camera.focusY=ground.height;
    atlas.dataset.mode = camera.mode = value;
    if (ground) {
      ground.toggle(value==='ground');
      $('explore').setAttribute('aria-pressed',value==='ground');
      bar.parentElement.hidden=value==='ground';
    }
    $('flat').setAttribute('aria-pressed', value === '2d');
    $('relief').setAttribute('aria-pressed', value === '3d');
    changed(0);
  }

  // Keep the world point under the moving midpoint of a pinch or twist.
  function move(fromX, fromY, toX, toY, factor = 1, radians = 0) {
    if (!layer) return;
    const [x,z]=unproject(fromX,fromY);
    camera.zoom=clamp(camera.zoom*factor,minimumZoom(),48);
    camera.angle=(camera.angle+radians)%(Math.PI*2);
    const [nx,nz]=unproject(toX,toY);
    camera.x+=x-nx;
    camera.z+=z-nz;
    if (fromX!==toX || fromY!==toY) camera.focusY=null;
    lastMotion=performance.now();
    changed();
  }
  function zoom(factor,x=0,y=0) {
    if (camera.mode==='ground') {ground.zoom(factor);return;}
    if (x || y) stopOrbit();
    move(x,y,x,y,factor);
  }
  function gesture() {
    const [a,b=a]=pointers.values();
    return [(a.x+b.x-viewport.width)/2,(a.y+b.y-viewport.height)/2,
      Math.max(2,Math.hypot(a.x-b.x,a.y-b.y)),Math.atan2(b.y-a.y,b.x-a.x)];
  }
  terrain.addEventListener('contextmenu',e=>{
    if (direct && camera.mode==='3d') e.preventDefault();
  });
  terrain.addEventListener('pointerdown',e=>{
    const manual=direct && camera.mode==='3d' && (e.button===2 || e.shiftKey);
    if (!layer || (e.button!==0 && !manual) || pointers.size>=2) return;
    const double=firstTap && firstTap.type===e.pointerType && performance.now()-firstTap.t<=350 &&
      Math.hypot(e.clientX-firstTap.x,e.clientY-firstTap.y)<(e.pointerType==='mouse'?8:24);
    stopOrbit();
    tap=direct && !pointers.size && !manual ?
      {x:e.clientX,y:e.clientY,t:performance.now(),double} : null;
    twist=0;
    terrain.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId,{x:e.clientX,y:e.clientY,manual});
  });
  terrain.addEventListener('pointermove',e=>{
    const previous=pointers.get(e.pointerId);
    if (!previous) return;
    if (tap && Math.hypot(e.clientX-tap.x,e.clientY-tap.y)<6) return;
    tap=null;
    const [x,y,d,a]=gesture();
    pointers.set(e.pointerId,{x:e.clientX,y:e.clientY,manual:previous.manual});
    const [nx,ny,nd,na]=gesture();
    if (camera.mode==='ground') {
      ground.look(nx-x,ny-y,nd/d);
      return;
    }
    if (previous.manual && pointers.size===1) {
      rotating=true;
      move(0,0,0,0,1,(nx-x)*Math.PI/Math.max(220,viewport.width*.65));
      return;
    }
    let change=0;
    if (direct && camera.mode==='3d' && pointers.size===2 && d>12) {
      twist+=Math.atan2(Math.sin(na-a),Math.cos(na-a));
      if (rotating || Math.abs(twist)>.04) {
        rotating=true;
        change=twist;
        twist=0;
      }
    }
    move(x,y,nx,ny,nd/d,change);
  });
  function release(e) {
    if (!pointers.delete(e.pointerId)) return;
    const wasRotating=rotating;
    rotating=false;
    if (pointers.size) { tap=null; return; }
    lastMotion=-Infinity;
    if (tap && e.type==='pointerup' && performance.now()-tap.t<500 &&
        Math.hypot(e.clientX-tap.x,e.clientY-tap.y)<6) finishTap(e,tap.double);
    tap=null;
    if (wasRotating) changed(0);
    else if (frame?.building || frame?.version!==revision) schedule(0,true);
  }

  for (const type of ['lostpointercapture','pointerup','pointercancel'])
    terrain.addEventListener(type,release);
  terrain.addEventListener('wheel', e => {
    if (!layer) return;
    e.preventDefault();
    const delta = e.deltaY * (e.deltaMode ? 28 : 1);
    zoom(Math.exp(clamp(-delta/300,-1,1)), e.clientX-viewport.width/2, e.clientY-viewport.height/2);
  }, { passive:false });
  terrain.addEventListener('dblclick', e => {
    if (direct) {e.preventDefault();return;}
    stopOrbit();
    zoom(2,e.clientX-viewport.width/2,e.clientY-viewport.height/2);
  });
  terrain.addEventListener('keydown', e => {
    if (!layer || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code==='KeyZ' && previousView) {e.preventDefault();returnToView();return;}
    if (camera.mode==='ground') return;
    if (e.key.startsWith('Arrow')) stopOrbit();
    const x = viewport.width*0.15, y = viewport.height*0.15;
    switch (e.key) {
      case 'ArrowLeft': move(-x,0,0,0); break;
      case 'ArrowRight': move(x,0,0,0); break;
      case 'ArrowUp': move(0,-y,0,0); break;
      case 'ArrowDown': move(0,y,0,0); break;
      case 'q': case 'Q': turn(-Math.PI/12); break;
      case 'e': case 'E': turn(Math.PI/12); break;
      case ' ': if (e.repeat || !direct || camera.mode!=='3d') return; toggleOrbit(); break;
      case 'Escape': stopOrbit(); break;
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
  if (ground && $('worldTravel')) $('worldTravel').onclick=()=>{
    if (!layer || camera.mode!=='ground')return;
    previousView={camera:{...camera},layer:layer.id,dpi:viewport.dpi,ground:ground.snapshot()};
    mode('2d');
    fromGround=true;
    center(true);
    feedback('Doble toque para viajar');
  };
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
    if (document.hidden) stopOrbit();
    schedule(0);
  });
  window.addEventListener('online', () => schedule(0));
  measure();
  if (token) {
    notice('Cargando el mundo…');
    schedule(0);
  } else notice('Acceso privado. Abrí el enlace completo de Kraken.', false);
})();
