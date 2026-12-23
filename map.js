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
  let timer, drawing, busy = false, retryAt = 0, metadataAt = 0, revision = 0;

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
    // A small overscan keeps the edges filled while dragging.
    const w = Math.max(128, width * 1.12), h = Math.max(128, height * 1.12);
    const dpi = Math.min(devicePixelRatio || 1, hd ? 2.5 : 0.95, hd ? 1800/h : 740/h, hd ? 1800/w : 740/w, 1800 / w, 1800 / h, Math.sqrt(2000000 / (w * h)));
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
    if (frame && frame.mode === camera.mode) {
      const [x, y] = project(frame.x-camera.x, frame.z-camera.z, scale);
      const ratio = scale * frame.dpi / frame.zoom;
      frame.img.style.transform = 'translate(-50%, -50%) translate(' + x + 'px,' + y + 'px) scale(' + ratio + ')';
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

  function schedule(delay) {
    clearTimeout(timer);
    if (!document.hidden && token) timer = setTimeout(load, Math.max(delay, retryAt-Date.now()));
  }
  function changed(delay = 100) {
    if (!layer) return;
    camera.x = clamp(camera.x, layer.minX, layer.maxX);
    camera.z = clamp(camera.z, layer.minZ, layer.maxZ);
    camera.zoom = clamp(camera.zoom, 0.05, 48);
    revision++;
    if (!drawing) drawing = requestAnimationFrame(paint);
    schedule(delay);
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
    if (frame) URL.revokeObjectURL(frame.img.src);
    frame = null;
    terrain.replaceChildren();
    atlas.classList.remove('has-map');
  }
  function choose(next) {
    const reset = next.id !== layer?.id;
    layer = next;
    select.value = next.id;
    $('worldName').textContent = next.name;
    $('tools').hidden = $('world').hidden = false;
    if (reset) {
      clearFrame();
      notice('Cargando el mundo…');
      center(false);
    }
  }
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

  async function load() {
    if (busy || !token || document.hidden) return;
    busy = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), hd ? 540000 : 150000);
    const spinner = setTimeout(() => notice('Actualizando mapa…'), 750);
    let pending, delay = 15000, version = revision;
    try {
      if (Date.now() >= metadataAt && !await metadata(controller.signal)) {
        delay = 7000;
        return;
      }
      version = revision;
      const { w, h, dpi } = viewport;
      if (frame && !frame.building && frame.version === revision && frame.updated === updated) {
        notice('');
        return;
      }
      const params = { lite: hd ? 0 : 1, layer: layer.id, x: Math.round(camera.x), z: Math.round(camera.z),
        zoom: Number(camera.zoom.toFixed(5)), mode: camera.mode, w, h };
      const response = await get('/api/view?' + new URLSearchParams(params), controller.signal);
      const building = response.headers.get('X-Atlas-Building') === '1';
      if (building) delay = 5000;
      if (version !== revision) return;
      if (!building || response.headers.get('Content-Type')?.startsWith('image/')) {
        const img = new Image();
        img.alt = 'Terreno de ' + layer.name;
        img.src = pending = URL.createObjectURL(await response.blob());
        await img.decode();
        if (version !== revision) return;
        img.style.width = w/dpi + 'px';
        img.style.height = h/dpi + 'px';
        if (frame) URL.revokeObjectURL(frame.img.src);
        frame = { ...params, img, dpi, updated, building, version };
        pending = null;
        terrain.replaceChildren(img);
        atlas.classList.add('has-map');
        paint();
      }
      notice(building ? 'Completando la vista…' : '');
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        token = layer = null;
        layers = [];
        select.replaceChildren();
        $('worldName').textContent = '';
        clearFrame();
        $('world').hidden = $('tools').hidden = true;
        try { sessionStorage.removeItem(keyName); } catch {}
        notice('Acceso privado. Abrí el enlace completo de Kraken.', false);
      } else {
        const paused = error.status === 429 || error.status === 503;
        delay = clamp(Number(error.headers?.get('Retry-After')) || 5, 1, 120) * 1000;
        if (paused) retryAt = Date.now() + delay;
        notice(paused ? 'Mapa en pausa. Reintentando…' : 'Reconectando al mapa…');
      }
    } finally {
      if (pending) URL.revokeObjectURL(pending);
      clearTimeout(spinner);
      clearTimeout(timeout);
      busy = false;
      schedule(version === revision && !clockPending ? delay : 100);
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
  terrain.addEventListener('lostpointercapture', e => pointers.delete(e.pointerId));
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
  window.addEventListener('resize', () => { measure(); changed(160); });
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
