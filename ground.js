// Perspective exploration is local to the static WebGL viewer. The sky and
// terrain share the same camera basis, celestial phase and viewing angles.
(() => {
  'use strict';
  const clamp=(n,a,b)=>Math.min(b,Math.max(a,n));
  const rad=Math.PI/180;
  const skyPrograms=new WeakMap();
  const vertex=`#version 300 es
  out vec2 plane;
  void main(){
    plane=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);
    gl_Position=vec4(plane,0.,1.);
  }`;
  const fragment=`#version 300 es
  precision highp float;
  in vec2 plane;
  uniform mat3 camera;
  uniform vec2 lens, cloudOffset;
  uniform vec3 horizon, zenith, star;
  uniform vec4 weather; // daylight, visibility, stars, surface
  out vec4 color;
  float hash(vec2 p){
    vec3 a=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));
    a+=dot(a,a.yzx+33.33);
    return fract((a.x+a.y)*a.z);
  }
  void main(){
    vec3 ray=normalize(camera*vec3(plane*lens,1.));
    float h=max(0.,ray.y);
    vec3 rgb=mix(horizon,zenith,smoothstep(0.,.88,sqrt(h)));
    rgb*=1.-.17*smoothstep(.0,.9,-ray.y);
    if (weather.z>0. && h>.03) {
      // Project the upper hemisphere to a plane without a longitude seam.
      vec2 sky=ray.xz/(1.+h)*180.;
      vec2 d=abs(fract(sky)-.5);
      float glow=hash(floor(sky));
      float size=.10+.08*glow;
      if (glow>.989 && max(d.x,d.y)<size)
        rgb+=weather.z*smoothstep(.04,.3,h)*vec3(.72,.82,1.)*(.45+.55*glow);
    }
    if (weather.w>0. && ray.y>-.08) {
      bool day=star.y>=0.;
      vec3 light=day?star:-star;
      vec2 disc=vec2(dot(ray,vec3(light.y,-light.x,0.)),ray.z);
      float r=max(abs(disc.x),abs(disc.y));
      float facing=max(0.,dot(ray,light));
      vec3 tint=day?vec3(1.,.82,.48):vec3(.63,.74,1.);
      rgb+=tint*weather.y*pow(facing,48.)*(day?.36:.12);
      if (facing>.98 && r<.067) {
        float mark=hash(floor(disc*68.));
        vec3 source=day?mix(vec3(1.,.85,.57),vec3(1.,.99,.89),1.-step(.054,r)):
                        vec3(.82,.88,1.)*(mark>.76?.76:1.);
        rgb=mix(rgb,source,weather.y);
      }
      if (h>.05) {
        // World-anchored square cloud cells keep their direction when turning.
        vec2 cell=floor(ray.xz*11./h+cloudOffset);
        float density=hash(floor(cell*.2))*.49+hash(floor(cell*.5))*.33+hash(cell)*.18;
        float coverage=smoothstep(.44+.21*weather.y,.53+.21*weather.y,density);
        vec3 cloud=mix(vec3(.12,.16,.24),vec3(.98,.99,1.),weather.x);
        cloud*=.65+.35*weather.y;
        rgb=mix(rgb,cloud,coverage*smoothstep(.05,.24,h)*.74);
      }
    }
    color=vec4(rgb,1.);
  }`;

  function createSky(gl) {
    const program=gl.createProgram();
    for (const [stage,src] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
      const shader=gl.createShader(stage);
      gl.shaderSource(shader,src);
      gl.compileShader(shader);
      gl.attachShader(program,shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {
      const log=gl.getAttachedShaders(program).map(s=>gl.getShaderInfoLog(s)).join(' ');
      gl.deleteProgram(program);
      throw new Error(log || 'No se pudo preparar el cielo.');
    }
    const u={};
    for (const name of ['camera','lens','cloudOffset','horizon','zenith','star','weather'])
      u[name]=gl.getUniformLocation(program,name);
    return {program,vao:gl.createVertexArray(),u};
  }
  const blend=(a,b,t)=>a.map((v,i)=>v+(b[i]-v)*t);
  window.krakenSky=(gl,p,sky={})=>{
    const phase=(((sky.dayTime??6000)-6000)%24000+24000)%24000/24000;
    const solar=(2*phase+(1-Math.cos(phase*Math.PI))/2)*Math.PI*2/3;
    const up=Math.cos(solar);
    const day=clamp((up+.245)*2.3,0,1);
    const clear=sky.rain?(sky.thunder?.18:.45):1;
    const dusk=clamp(1-Math.abs(up)*4,0,1)*clear;
    const cave=Number.isFinite(p.y) || /@-?\d+$/.test(p.layer);
    const nether=p.layer==='minecraft:the_nether',end=p.layer==='minecraft:the_end';
    const surface=!(cave||nether||end);
    let horizon=blend([.065,.095,.17],[.70,.84,.99],day);
    let zenith=blend([.018,.033,.09],[.27,.53,.91],day);
    const gray=blend([.045,.06,.09],[.39,.46,.53],day);
    horizon=blend(gray,blend(horizon,[1,.55,.31],dusk*.72),clear);
    zenith=blend(gray,zenith,clear);
    if (cave) {horizon=[.052,.071,.08];zenith=[.02,.027,.042];}
    else if (nether) {horizon=[.36,.12,.085];zenith=[.12,.04,.035];}
    else if (end) {horizon=[.16,.11,.19];zenith=[.052,.026,.08];}
    let state=skyPrograms.get(gl);
    if (!state || !gl.isProgram(state.program)) {
      state=createSky(gl);
      skyPrograms.set(gl,state);
    }
    const {program,vao,u}=state;
    const oldProgram=gl.getParameter(gl.CURRENT_PROGRAM), oldVAO=gl.getParameter(gl.VERTEX_ARRAY_BINDING);
    const depth=gl.isEnabled(gl.DEPTH_TEST), cull=gl.isEnabled(gl.CULL_FACE);
    try {
      gl.useProgram(program);
      gl.bindVertexArray(vao);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      const a=Math.PI/4+p.angle, c=Math.cos(a),s=Math.sin(a);
      const cp=Math.cos(p.pitch),sp=Math.sin(p.pitch);
      const lens=Math.tan(p.fov/2);
      gl.uniformMatrix3fv(u.camera,false,[c,0,-s,s*sp,cp,c*sp,-s*cp,sp,-c*cp]);
      gl.uniform2f(u.lens,lens*p.w/p.h,lens);
      gl.uniform2f(u.cloudOffset,(p.x%65536)/12,(p.z%65536)/12);
      gl.uniform3fv(u.horizon,horizon);
      gl.uniform3fv(u.zenith,zenith);
      gl.uniform3f(u.star,-Math.sin(solar),up,0);
      gl.uniform4f(u.weather,day,clear,surface?(1-day)*clear:end?.65:0,surface?1:0);
      gl.drawArrays(gl.TRIANGLES,0,3);
    } finally {
      if (depth) gl.enable(gl.DEPTH_TEST);
      if (cull) gl.enable(gl.CULL_FACE);
      gl.bindVertexArray(oldVAO);
      gl.useProgram(oldProgram);
    }
    return horizon;
  };

  window.KrakenGround=({camera,redraw,exit})=>{
    const controls=document.getElementById('groundControls');
    const terrain=document.getElementById('terrain');
    const held=new Map();
    const keys={KeyW:'forward',KeyA:'left',KeyS:'back',KeyD:'right',KeyQ:'lower',KeyE:'raise',
      ArrowUp:'lookUp',ArrowDown:'lookDown',ArrowLeft:'lookLeft',ArrowRight:'lookRight',
      PageUp:'raise',PageDown:'lower'};
    const active=()=>camera.mode==='ground';
    let pitch,eyeY,lastY,lens,raf,previous,boosted=false;
    let firstEntry=true, seekHeading=false, landing=false;
    const baseLens=()=>Math.tan((innerWidth>innerHeight?67:85)*rad/2);
    function reset() {
      landing=false;
      stop();
      pitch=-10*rad;
      eyeY=lastY=null;
      lens=baseLens();
    }
    function gaze(turn,rise) {
      camera.angle=(camera.angle+turn)%(2*Math.PI);
      pitch=clamp(pitch+rise,-Math.PI*.5,Math.PI*.5);
    }
    function adjustFov(factor) {
      lens=clamp(lens/factor,.25,1.38);
    }
    function step(dt,fast=false) {
      if (!active()) return;
      const actions=new Set(held.values());
      const axis=(up,down)=>Number(actions.has(up))-Number(actions.has(down));
      const f=axis('forward','back'),r=axis('right','left'),v=axis('raise','lower');
      const yaw=axis('lookLeft','lookRight'),tilt=axis('lookUp','lookDown');
      const speed=(fast?14:5.2)*dt;
      const a=Math.PI/4+camera.angle,c=Math.cos(a),s=Math.sin(a);
      const stride=speed/Math.max(1,Math.hypot(f,r));
      camera.x+=(r*c-f*s)*stride;
      camera.z+=(-r*s-f*c)*stride;
      if (v && (eyeY??lastY)!=null) {
        landing=false;
        eyeY=clamp((eyeY??lastY)+v*speed*1.42,-2047,2048);
      }
      gaze(yaw*dt*1.8,tilt*dt*1.38);
      redraw(false,!!(v || f || r));
    }
    function tick(now) {
      if (!held.size || !active()) return;
      const dt=Math.min(.07,(now-previous)/1000);
      previous=now;
      step(dt,boosted);
      raf=requestAnimationFrame(tick);
    }
    function start(id,action) {
      if (!active() || held.has(id)) return;
      seekHeading=false;
      held.set(id,action);
      if (held.size>1) return;
      previous=performance.now();
      step(.058);
      raf=requestAnimationFrame(tick);
    }
    function stop() {
      held.clear();
      cancelAnimationFrame(raf);
    }
    function release(id) {
      if (held.delete(id) && !held.size) {
        stop();
        if (active()) redraw(true);
      }
    }
    function resetHeight() {
      landing=false;
      seekHeading=false;
      eyeY=lastY=null;
      redraw(true);
    }
    function level() {
      seekHeading=false;
      pitch=0;
      lens=baseLens();
      redraw(true);
    }
    function group(name,label) {
      const node=document.createElement('div');
      node.className='panel '+name;
      node.setAttribute('role','group');
      node.setAttribute('aria-label',label);
      controls.append(node);
      return node;
    }
    function control(group,col,row,id,label,path,run) {
      const button=document.createElement('button');
      button.type='button';
      button.id='ground-'+id;
      button.title=label;
      button.setAttribute('aria-label',label);
      button.style.gridColumn=col;
      button.style.gridRow=row;
      button.style.touchAction='none';
      const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
      const icon=document.createElementNS(svg.namespaceURI,'path');
      svg.setAttribute('viewBox','0 0 24 24');
      svg.setAttribute('aria-hidden','true');
      icon.setAttribute('d',path);
      svg.append(icon);
      button.append(svg);
      if (run) button.onclick=run;
      else {
        button.onpointerdown=e=>{
          if (e.button!==0) return;
          button.setPointerCapture(e.pointerId);
          start(e.pointerId,id);
        };
        button.onpointerup=button.onpointercancel=button.onlostpointercapture=e=>release(e.pointerId);
        button.onclick=e=>{
          if (!e.detail) { start('keyboard',id); release('keyboard'); }
        };
      }
      group.append(button);
    }
    const walk=group('walk','Desplazamiento');
    control(walk,2,1,'forward','Avanzar (W)','m5 13 7-7 7 7m-7-7v13');
    control(walk,1,2,'left','Moverse a la izquierda (A)','m12 5-7 7 7 7m-7-7h14');
    control(walk,2,2,'level','Mirar al horizonte','M3 13h18M7 10a5 5 0 0 1 10 0M7 17h10',level);
    control(walk,3,2,'right','Moverse a la derecha (D)','m12 5 7 7-7 7m7-7H5');
    control(walk,2,3,'back','Retroceder (S)','m5 11 7 7 7-7m-7 7V5');
    const elevation=group('elevation','Altura de la cámara');
    control(elevation,1,1,'raise','Subir (E)','m5 12 7-7 7 7M5 19l7-7 7 7');
    control(elevation,1,2,'floor','Volver al suelo (Espacio)','M3 19h18M12 4v11m-5-5 5 5 5-5',resetHeight);
    control(elevation,1,3,'lower','Bajar (Q)','m5 5 7 7 7-7m-14 7 7 7 7-7');
    controls.addEventListener('contextmenu',e=>e.preventDefault());
    window.addEventListener('keydown',e=>{
      if (!active() || e.ctrlKey || e.altKey || e.metaKey) return;
      // After using the height slider, WASD and fine elevation must still
      // work. Leave native range navigation (arrows, page keys) untouched.
      if (e.target.id==='band') {
        if (!/^Key[WASDQE]$/.test(e.code) && e.code!=='Escape') return;
      } else if (e.target.closest?.('input,select,textarea,[contenteditable]')) return;
      if (e.code==='Escape') {exit();return;}
      if (e.code==='Space' && e.target.tagName!=='BUTTON') {
        e.preventDefault();
        resetHeight();
        return;
      }
      if (e.code==='ShiftLeft' || e.code==='ShiftRight') {
        boosted=true;
        return;
      }
      if (!keys[e.code]) return;
      e.preventDefault();
      start(e.code,keys[e.code]);
    });
    window.addEventListener('keyup',e=>{boosted=e.shiftKey;release(e.code);});
    window.addEventListener('blur',()=>{boosted=false;stop();});
    document.addEventListener('visibilitychange',stop);
    reset();
    return {
      stop,reset,
      snapshot() {
        return {pitch,eyeY,lastY,lens,landing};
      },
      setHeight(y) {
        // No stop() here: the same held touch/key can cross any number of bands.
        landing=false;
        seekHeading=false;
        eyeY=lastY=y;
      },
      travel(y) {
        stop();
        landing=y==null;
        seekHeading=landing;
        // A picked span can be a bridge above the terrain's base layer.
        // Start at eye height above that surface, keeping the heading and lens.
        eyeY=lastY=y==null?null:clamp(y+1.62,-2047,2048);
        pitch=-10*rad;
      },
      restore(saved) {
        stop();
        seekHeading=false;
        ({pitch,eyeY,lastY,lens,landing}=saved);
      },
      toggle(enabled) {
        stop();
        seekHeading=enabled && firstEntry && camera.angle===0 && eyeY==null;
        if (enabled) firstEntry=false;
        controls.hidden=!enabled;
        if (enabled) terrain.focus({preventScroll:true});
      },
      look(dx,dy,factor) {
        seekHeading=false;
        const sensitivity=2*lens/Math.max(280,terrain.clientHeight);
        gaze(-dx*sensitivity,-dy*sensitivity);
        adjustFov(factor);
        redraw();
      },
      zoom(factor) {adjustFov(factor);redraw();},
      orient(p,heading) {
        if (!seekHeading || !Number.isFinite(heading)) return false;
        seekHeading=false;
        if (camera.angle!==p.angle || camera.x!==p.x || camera.z!==p.z || heading===p.angle) return false;
        camera.angle=heading;
        return true;
      },
      update(y,p) {
        // Resolve the initial ground height once. A late renderer result
        // must never drag a moving spectator back to a previous altitude.
        if (p.eyeY!==eyeY || !!p.landing!==landing || !Number.isFinite(y)) return;
        if (eyeY==null) eyeY=y;
        landing=false;
        lastY=eyeY;
      },
      configure(p) {
        Object.assign(p,{pitch,eyeY,landing,fov:2*Math.atan(lens),far:104});
      },
      get height() {return eyeY??lastY;},
      get min() {return lens>=1.38;},
      get max() {return lens<=.25;}
    };
  };
})();
