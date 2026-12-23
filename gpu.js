// Offline orthographic terrain renderer. A draw streams up to 32K exposed quads,
// independent of the number of tiles. World coordinates stay relative to the view.
(() => {
  'use strict';
  const VERTEX = `#version 300 es
precision highp float;
precision highp int;
layout(location=0) in ivec4 column;   // relative grid X,Z, height and drop in eighths
layout(location=1) in uvec4 surface; // sprite, flags & face, sunlight, lower material
layout(location=2) in vec4 contact;  // west, east, north, south
uniform vec2 pixel, offset, heading, aim;
uniform float grid, altitude;
uniform bool relief, ground, distant;
uniform vec4 pickWindow;
out vec2 worldOffset;
uniform vec4 camera;
uniform float farPlane;
uniform highp sampler2D geometry;
uniform vec3 sun;
out vec2 uv;
out float shade;
out float elevation;
flat out uvec3 material;
flat out float fall;
void main() {
  int face = int(surface.y >> 14u);
  float u = float(gl_VertexID & 1);
  float v = float(gl_VertexID >> 1);
  vec2 p = vec2(column.xy)*grid-offset;
  float y = float(column.z)*0.125-altitude;
  fall = float(column.w)*0.125;
  material = uvec3(surface.xy,surface.w & 4095u);
  shade = distant ? min(246.,sun.x+sun.y*.9) : float(surface.z);
  uv = vec2(u,v);
  if ((surface.w & 16384u)!=0u) {
    int index=int(surface.w & 16383u);
    ivec2 address=ivec2((index%128)*8+gl_VertexID*2,index/128);
    vec4 point=texelFetch(geometry,address,0);
    p+=point.xz*grid;
    y+=(point.y-1.)*grid;
    uv=vec2(point.w,texelFetch(geometry,address+ivec2(1,0),0).r);
    material.z=0u;
  } else if (face == 0) {
    if(distant)uv.x*=contact.x;
    p += uv*grid;
    float ao = distant?0.0:mix(contact.x,contact.y,u) + mix(contact.z,contact.w,v);
    shade = max(shade*0.66667,shade-ao);
  } else if (face == 3) {
    // Screen-facing cutout. Its root sits on the middle of the supporting block.
    if (relief) p += (vec2(0.5)+vec2(heading.x,-heading.y)*(u-0.5)*1.41421356)*grid;
    else p += uv*grid;
    y += (1.0-v)*grid*((surface.y & 16u)!=0u ? 2.0 : 1.0);
    shade -= 30.0*v;
  } else {
    bool south = face == 2;
    bool reverse = (surface.w & 32768u)!=0u;
    float facing = south ? heading.x : heading.y;
    if (!ground && (facing<0.0)!=reverse) { gl_Position=vec4(3.,3.,3.,1.); return; }
    float edge = reverse ? 0.0 : 1.0;
    p += (south ? vec2(u,edge) : vec2(edge,u))*grid;
    if (reverse) uv.x=1.0-u;
    float depth = v*fall;
    y -= depth;
    uv.y = depth/grid;
    float visibility = sun.y > 0.0 ? clamp((shade-sun.x+12.0)/sun.y,0.0,1.0) : 0.0;
    shade = min(sun.x,shade)*(south?0.85:0.72) +
            visibility*(south?sun.y*0.24:sun.y*0.16+max(0.,reverse?-sun.z:sun.z));
  }
  float forward = dot(p,heading.yx);
  vec2 screen = relief ? vec2(dot(p,vec2(heading.x,-heading.y)),
                               0.577350269*forward-0.816496581*y) : p;
  float depth = relief ? -(1.41421356*forward+y)/65536.0 : (face==3?-0.5:0.0);
  elevation = y+altitude;
  worldOffset=p;
  if(ground){
    float d=-forward*camera.z+y*camera.w;
    float up=y*camera.z+forward*camera.w;
    const float near=0.055;
    gl_Position=vec4(camera.x*dot(p,vec2(heading.x,-heading.y)),camera.y*up,
      ((farPlane+near)*d-2.*near*farPlane)/(farPlane-near),d);
    gl_Position.xy=gl_Position.xy*pickWindow.xy+pickWindow.zw*d;
  }else gl_Position = vec4((screen-aim)*pixel,depth,1.0);
}`;

  const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D atlas;
uniform vec2 sky;
uniform float grid, mip;
uniform bool picking, ground, distant;
uniform vec2 band;
in vec2 worldOffset;
uniform float farPlane;
uniform vec3 haze;
in vec2 uv;
in float shade, elevation;
flat in uvec3 material;
flat in float fall;
out vec4 color;

// Limit the footprint to one 32px sprite even on the coarsest mip.
vec4 sprite(uint id, vec2 st, float level) {
  vec2 cell = vec2(id & 63u,id >> 6u);
  float inset = exp2(ceil(level))/64.0;
  return textureLod(atlas,(cell+clamp(st,inset,1.0-inset))/64.0,level);
}
void main() {
  float radius=length(worldOffset);
  if (distant && (radius<band.x || radius>band.y))discard;
  uint flags = material.y;
  uint face = flags >> 14u;
  bool side = face == 1u || face == 2u;
  uint id = material.x;
  vec2 st = uv;
  float light = shade;
  bool leaves = (flags & 32u) != 0u;
  if (side) {
    float depth = uv.y*grid;
    float thick = max(1.0,float((flags >> 8u) & 63u));
    // Only the exposed rim grows grass. Lower courses use plain soil.
    if(!leaves && material.z!=0u && depth>=1.)id=material.z;
    if (leaves && depth >= thick && material.z != 0u) {
      id = material.z;
      leaves = false;
    }
    if ((flags & 128u) != 0u) st.y *= 2.0;
    st.y = fract(st.y);
    light = max(shade*0.66667,shade-min(28.0,depth*4.0)-44.0*clamp(1.0-fall+depth,0.0,1.0));
  }
  float level=ground ? clamp(log2(max(0.01,32.*max(length(dFdx(uv)),length(dFdy(uv))))),0.,4.) : mip;
  if(distant){
    // Keep physical texel scale. Only the silhouette gets coarser.
    st=fract(uv*grid);
    level=clamp(level+log2(grid)-.75,0.,4.5);
  }
  vec4 texel = sprite(id,st,level);
  // Cutouts also occur on modded grilles, vines and other non-foliage models.
  // Discard before the pick pass so a hole never receives a tap or writes depth.
  if (!distant && (texel.a == 0.0 || ((face == 3u || leaves) && texel.a < 0.42))) discard;
  if (picking) {
    // Same texture discard and depth test as the visible render. Return the
    // hit elevation, including fractional positions on walls and half slabs.
    uint value=ground?uint(clamp(round(1024./gl_FragCoord.w),1.,16777215.)):uint(round((elevation+8192.0)*256.0));
    color=vec4(vec3(uvec3(value & 255u,(value>>8u)&255u,value>>16u))/255.0,1.);
    return;
  }
  if (texel.a < 0.99 && face != 3u && !leaves) {
    vec4 back = sprite(id,vec2(0.5),5.0);
    texel.rgb = mix(back.rgb*0.86,texel.rgb,texel.a);
  }
  float lamp = float(flags & 15u);
  float fire = lamp*lamp*(215.0/225.0);
  light = clamp(light,16.0,256.0);
  float warm = sky.y*light/220.0;
  vec3 sunlight = vec3(light+warm-sky.x/3.0,light+sky.x/5.0,light-warm+sky.x);
  vec3 rgb = texel.rgb*max(sunlight,fire*vec3(1.0,0.8,0.6))/256.0;
  float bounce = max(0.0,86.0/255.0-dot(rgb,vec3(0.25,0.5,0.25)))*light/256.0;
  rgb += bounce*vec3(0.16667,0.2,0.25)+vec3(lamp,lamp*0.5,sky.x*0.2)/255.0;
  if(ground) {
    float distanceToEye=1./gl_FragCoord.w;
    float air=farPlane>256. ? .16*smoothstep(52.,320.,distanceToEye)+.43*smoothstep(180.,min(3000.,farPlane),distanceToEye)
                        : smoothstep(.48,.97,distanceToEye/farPlane);
    rgb=mix(rgb,haze,air);
  }
  color = vec4(rgb,1.0);
}`;

  const batch = 32768, words = 10;
  function create() {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', {
      alpha:false, depth:true, antialias:true, preserveDrawingBuffer:true
    });
    if (!gl) throw new Error('El navegador necesita WebGL 2 para mostrar este mapa.');
    const program = gl.createProgram();
    for (const [kind, src] of [[gl.VERTEX_SHADER,VERTEX],[gl.FRAGMENT_SHADER,FRAGMENT]]) {
      const shader = gl.createShader(kind);
      gl.shaderSource(shader,src);
      gl.compileShader(shader);
      gl.attachShader(program,shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {
      const diagnostics = gl.getAttachedShaders(program).map(s => gl.getShaderInfoLog(s)).join(' ');
      throw new Error(diagnostics || gl.getProgramInfoLog(program));
    }
    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(16/255,28/255,33/255,1);
    const uniforms = {};
    for (const name of ['pixel','offset','grid','altitude','relief','sun','sky','mip','heading','aim','picking','camera','ground','farPlane','haze','geometry','pickWindow','distant','band'])
      uniforms[name] = gl.getUniformLocation(program,name);
    for (let i=0; i<3; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribDivisor(i,1);
    }
    gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAX_LEVEL,5);
    gl.uniform1i(uniforms.geometry,1);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
    gl.activeTexture(gl.TEXTURE0);
    const buffer = new Uint16Array(batch*words);
    const target=gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER,target);
    for (const [format,attachment] of [[gl.RGBA8,gl.COLOR_ATTACHMENT0],[gl.DEPTH_COMPONENT24,gl.DEPTH_ATTACHMENT]]) {
      gl.bindRenderbuffer(gl.RENDERBUFFER,gl.createRenderbuffer());
      gl.renderbufferStorage(gl.RENDERBUFFER,format,1,1);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER,attachment,gl.RENDERBUFFER,gl.getParameter(gl.RENDERBUFFER_BINDING));
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    return { canvas, gl, uniforms, buffer, contacts:new Int8Array(buffer.buffer), image:null,
      target, stream:gl.createBuffer(), geometry:null };
  }

  // Same celestial angle, light strengths and shadow reach as AtlasRelief.Sun.
  function lighting({dayTime=6000,rain,thunder}, layer, cave) {
    // The exploration light is deliberately dim and constant under ground.
    // Block light still supplies the warm, brighter pools around actual lamps.
    if (cave) return {ambient:156,direct:0,lateral:0,blue:11,warmth:0,sign:1,slope:0};
    const f = ((dayTime-6000)%24000+24000)%24000/24000;
    const angle = (2*f+(1-Math.cos(f*Math.PI))/2)*Math.PI*2/3;
    const up = Math.cos(angle), east = -Math.sin(angle);
    const day = Math.max(0,Math.min(1,(up+0.245)*2.3));
    const clear = rain ? (thunder ? 0.11 : 0.32) : 1;
    const fixed = layer === 'minecraft:the_nether' || layer === 'minecraft:the_end';
    return {
      ambient: fixed ? 144 : 59+day*(rain ? (thunder ? 38 : 71) : 77),
      direct: fixed ? 0 : clear*Math.max(0,Math.min(1,up*3))*(72+44*Math.max(0,up)),
      lateral: fixed ? 0 : east*clear*Math.max(0,Math.min(1,up*4))*117,
      blue: fixed ? 0 : 29*(1-day)+(rain?6:0),
      warmth: fixed ? 0 : clear*day*Math.max(0,Math.min(1,1-up*1.6))*45,
      sign: east>=0 ? 1 : -1,
      slope: Math.max(0.015,up/Math.max(0.001,Math.abs(east)))
    };
  }

  const empty = -32768, pitch = 192;
  const key = (x,z) => x*1048576+z;
  const signed = n => (n<<16)>>16;
  const contact = rise => rise>0 ? Math.min(42,22+rise*7) : rise<0 ? -9 : 0;
  const rise = n => Math.max(0,Math.min(3,n));
  const area=128*128, runs=new WeakMap();
  // Sparse appendices replace the whole column. Index them once per decoded
  // sector, so orbiting doesn't scan the span list for each individual cell.
  function indexRuns(data) {
    if (data.length===area*5 || runs.has(data)) return;
    if ((data.length-area*5)%7) throw new Error('Tramos incompletos.');
    const start=new Uint32Array(area), floor=new Int16Array(area);
    let last=-1;
    for (let i=area*5;i<data.length;i+=7) {
      const cell=data[i];
      if (cell>=area || cell<last || signed(data[i+1])<signed(data[i+2])) throw new Error('Tramo inválido.');
      if (cell!==last) start[cell]=i;
      floor[cell]=signed(data[i+1])-((data[i+6]&64)?1:0);
      last=cell;
    }
    runs.set(data,{start,floor});
  }

  // Read a horizontal shadow halo and the four adjacent strips. Empty
  // neighbors never cast a shadow or extrude an artificial cliff.
  function heights(halo, base, tiles, tx, tz, border) {
    halo.fill(empty);
    base.fill(empty);
    for (let dz=-1; dz<=1; dz++) for (let dx=-1; dx<=1; dx++) {
      if (dz && dx) continue;
      const data = tiles.get(key(tx+dx,tz+dz));
      if (!data) continue;
      const spans=runs.get(data);
      const first = dx<0 ? 128-border : 0, end = dx>0 ? border : 128;
      for (let j=dz<0 ? 127 : 0; j<(dz>0?1:128); j++) {
        let at = (j+dz*128+1)*pitch+32+dx*128+first;
        let src = (j*128+first)*5;
        for (let i=first;i<end;i++,at++,src+=5) {
          const cell=src/5;
          if (spans?.start[cell] && !data.snow?.[cell]) {
            halo[at]=signed(data[spans.start[cell]+1]);
            base[at]=spans.floor[cell];
            continue;
          }
          const h = signed(data[src]);
          if (h===empty) continue;
          const flags = data[src+4];
          halo[at] = h - ((flags&64) ? ((flags&16)?2:1) : (flags&128) ? 0.5 : 0);
          if(data.snow?.[cell])halo[at]=h-1+data.snow[cell]/8;
          base[at] = halo[at];
        }
      }
    }
  }

  function bind(gl,handle,offset=0) {
    gl.bindBuffer(gl.ARRAY_BUFFER,handle);
    gl.vertexAttribIPointer(0,4,gl.SHORT,words*2,offset);
    gl.vertexAttribIPointer(1,4,gl.UNSIGNED_SHORT,words*2,offset+8);
    gl.vertexAttribPointer(2,4,gl.BYTE,false,words*2,offset+16);
  }

  // Horizontal runs share a single textured rectangle. Emit one vertical
  // face at each change of height, never a diagonal between samples.
  function distanceMesh(gl,t,local,handle,models){
    const {data,step}=t;
    const buffer=new Uint16Array(area*5*words);
    const contact=new Int8Array(buffer.buffer);
    const parts=[];
    let count=0;
    function height(i,j){
      const piece=local[4+(j>>7)*3+(i>>7)];
      if(!piece)return empty;
      const off=((j&127)*128+(i&127))*5;
      const y=signed(piece[off]),f=piece[off+4];
      return y===empty?empty:y-((f&64)?(f&16?2:1):(f&128)?.5:0);
    }
    function face(i,j,y,drop,id,dir,flags,base,width=1){
      const off=count++*words;
      buffer[off]=i;buffer[off+1]=j;buffer[off+2]=y*8;buffer[off+3]=drop*8;
      buffer[off+4]=id;buffer[off+5]=(dir<<14)|(flags&15);
      buffer[off+6]=235;buffer[off+7]=base;
      contact[off*2+16]=width;
    }
    for(let z=0;z<128;z+=32)for(let x=0;x<128;x+=32){
      const start=count;
      let low=Infinity,high=-Infinity;
      for(let j=z;j<z+32;j++){
        let prev=-1,run=-1;
        for(let i=x;i<x+32;i++){
          const src=(j*128+i)*5,y=height(i,j);
          if(y===empty){prev=-1;continue;}
          high=Math.max(high,y);low=Math.min(low,y);
          const flags=data[src+4],top=data[src+1],east=data[src+2],south=data[src+3];
          const plant=flags&64,leaves=flags&32;
          const tex=plant?east:top;
          if(prev===tex && buffer[run*words+2]===(y*8&65535) && !(flags&15)){
            contact[run*words*2+16]++;
          }else{
            run=count;prev=tex;
            face(i,j,y,0,tex,0,flags,0);
          }
          for(let d=0;d<4;d++){
            const h=height(i+(d===0?1:d===1?-1:0),j+(d===2?1:d===3?-1:0));
            if(h===empty || y<=h)continue;
            low=Math.min(low,h);
            const side=top===models?.snow?(models.snowEdge||models.snowBlock||top):plant?south:leaves?top:d<2?east:south;
            const below=(models?.rims.has(side)||side===models?.snowEdge)?models.dirt:leaves?east:0;
            face(i,j,y,y-h,side,d<2?1:2,flags,(d&1?32768:0)|below);
          }
        }
      }
      if(count>start)parts.push({x:(x+16)*step,z:(z+16)*step,low,high,start,count:count-start});
    }
    gl.bindBuffer(gl.ARRAY_BUFFER,handle);
    if(count)gl.bufferData(gl.ARRAY_BUFFER,buffer,gl.STATIC_DRAW,0,count*words);
    return {local,handle,parts};
  }
  async function drawDistance(state,p,sun,altitude,signal){
    const {gl,uniforms:u}=state;
    const pool=state.landscape??=new Map();
    const loaded=new Map(p.distant.map(t=>[[t.step,t.x,t.z].join(),t]));
    for(const [id,entry] of pool)if(!loaded.has(id)){
      gl.deleteBuffer(entry.handle);pool.delete(id);
    }
    gl.uniform1i(u.distant,1);
    const angle=Math.PI/4+(p.angle||0),c=Math.cos(angle),s=Math.sin(angle);
    const cp=Math.cos(p.pitch||0),sp=Math.sin(p.pitch||0);
    const ty=Math.tan((p.fov||1.25)/2),tx=ty*p.w/p.h;
    const marginX=Math.hypot(1,tx),marginY=Math.hypot(1,ty);
    let started=performance.now();
    for(const [id,t] of loaded){
      const {step,x,z}=t, size=step*128;
      const dx=x*size-p.x,dz=z*size-p.z;
      const near=step===4||!p.mediumReady?90:350,far=step===4?402:p.horizon;
      if(Math.hypot(Math.max(0,Math.abs(dx+size/2)-size/2),Math.max(0,Math.abs(dz+size/2)-size/2))>far)continue;
      const local=new Array(9);
      for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++)local[4+j*3+i]=loaded.get([step,x+i,z+j].join())?.data;
      let item=pool.get(id);
      if(!item||local.some((v,i)=>v!==item.local[i])){
        item=distanceMesh(gl,t,local,item?.handle??gl.createBuffer(),state.image?.models);
        pool.set(id,item);
        if(performance.now()-started>10){
          await new Promise(resolve=>setTimeout(resolve,0));
          signal?.throwIfAborted();started=performance.now();
        }
      }
      gl.uniform1f(u.grid,step);
      gl.uniform2f(u.offset,-dx,-dz);
      gl.uniform2f(u.band,near,far);
      const half=16*step;
      for(const part of item.parts){
        const x=part.x+dx,z=part.z+dz,y=(part.low+part.high)*.5-altitude;
        const distance=Math.hypot(x,z);
        if(distance-half*Math.SQRT2>far || distance+half*Math.SQRT2<near)continue;
        const radius=Math.hypot(half*Math.SQRT2,(part.high-part.low)*.5);
        const forward=x*s+z*c,depth=-forward*cp+y*sp;
        if(depth+radius<=0 || Math.abs(x*c-z*s)>depth*tx+radius*marginX ||
           Math.abs(y*cp+forward*sp)>depth*ty+radius*marginY)continue;
        bind(gl,item.handle,part.start*words*2);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,part.count);
      }
    }
    gl.uniform1i(u.distant,0);
  }

  async function render(state, params, sky, atlas, tiles, present, signal) {
    signal?.throwIfAborted();
    const {canvas, gl, uniforms:u, buffer, contacts} = state;
    const {w,h,x,z,zoom,mode,layer,pick} = params;
    const ground=mode==='ground', relief=ground||mode==='3d';
    const far=params.far??104;
    if (!(w>0 && h>0 && w<=4096 && h<=4096 && w*h<=4000000 && zoom>0))
      throw new RangeError('Tamaño de mapa inválido.');
    const grid=tiles[0]?.step || 1;
    const blocks=new Map();
    for (const tile of tiles) {
      if (tile.step!==grid || tile.data.length<area*5) throw new Error('Región inválida.');
      indexRuns(tile.data);
      blocks.set(key(tile.x,tile.z),tile.data);
    }
    const cx=Math.floor(x/grid), cz=Math.floor(z/grid);
    const center=blocks.get(key(cx>>7,cz>>7));
    const raw=center ? signed(center[((cz&127)*128+(cx&127))*5]) : empty;
    const cave=Number.isFinite(params.y) || /@-?\d+$/.test(layer);
    const fallback=cave ? params.y ?? Number(layer.split('@').pop()) : 70;
    const centerFlags=center?.[((cz&127)*128+(cx&127))*5+4]||0;
    const snow= center?.snow?.[((cz&127)*128+(cx&127))];
    const terrain=raw===empty?fallback:snow?raw-1+snow/8:raw-((centerFlags&64)?(centerFlags&16?2:1):(centerFlags&128)?.5:0);
    const at=((cz&127)*128+(cx&127));
    const floor=ground && center && !snow && runs.get(center)?.start[at]?runs.get(center).floor[at]:terrain;
    const altitude=ground?(params.landing?terrain+3.5:params.eyeY??floor+1.62):params.focusY??terrain;
    canvas.surfaceY=null;
    if(ground){
      const outside=cave?params.exterior:center;
      if(outside){
        indexRuns(outside);
        const flags=outside[at*5+4],y=signed(outside[at*5]);
        if(y!==empty)canvas.surfaceY=outside.snow?.[at]?y-1+outside.snow[at]/8:runs.get(outside)?.start[at]?runs.get(outside).floor[at]:
          y-((flags&64)?(flags&16?2:1):(flags&128)?.5:0);
      }
    }
    // Pick an open line of sight by measuring the skyline in a cone.
    // All samples are taken from sectors already loaded for this frame.
    if (ground && center && grid===1) {
      const heights=[];
      for(let i=0;i<32;i++){
        const a=i*Math.PI/16;
        let slope=-1,samples=0;
        for(let d=1;d<=40;d+=d<8?1:3){
          const ix=Math.floor(x-Math.sin(a)*d),iz=Math.floor(z-Math.cos(a)*d);
          const data=blocks.get(key(ix>>7,iz>>7));
          if(!data)break;
          const cell=(iz&127)*128+(ix&127);
          const h=signed(data[cell*5]);
          if(h===empty)continue;
          const value=h-((data[cell*5+4]&64)?1:0);
          slope=Math.max(slope,(value-altitude)/d);
          samples++;
        }
        heights.push(samples?Math.atan(slope)+(samples<4?.6:0):2);
      }
      let best=Infinity;
      for(let i=0;i<32;i++){
        let score=0;
        for(let j=-3;j<=3;j++)score+=heights[(i+j+32)%32]*(4-Math.abs(j));
        if(score<best){best=score;canvas.openHeading=i*Math.PI/16-Math.PI/4;}
      }
    }else canvas.openHeading=null;
    const sun=lighting(sky || {},layer,cave);
    const dx=x-cx*grid, dz=z-cz*grid;
    const angle=Math.PI/4+(params.angle || 0);
    const cosine=relief ? Math.cos(angle) : 1, sine=relief ? Math.sin(angle) : 0;
    const sx=pick?.[0] || 0, sy=pick?.[1] || 0;
    if (!pick) {
      if (canvas.width!==w) canvas.width=w;
      if (canvas.height!==h) canvas.height=h;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER,pick ? state.target : null);
    gl.viewport(0,0,pick?1:w,pick?1:h);
    gl.clearColor(pick?0:16/255,pick?0:28/255,pick?0:33/255,1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const haze=ground && !pick && !cave && window.krakenSky?.(gl,params,sky,sun);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(u.ground,ground?1:0);
    gl.uniform1f(u.farPlane,params.horizon||far);
    gl.uniform1i(u.distant,0);
    if(ground && pick)gl.uniform4f(u.pickWindow,w,h,-2*sx*zoom,2*sy*zoom);
    else gl.uniform4f(u.pickWindow,1,1,0,0);
    gl.uniform3fv(u.haze,haze||[.063,.11,.13]);
    const lens=1/Math.tan((params.fov??1.25)/2);
    gl.uniform4f(u.camera,lens*h/w,lens,Math.cos(params.pitch||0),Math.sin(params.pitch||0));
    if (state.image!==atlas) {
      gl.activeTexture(gl.TEXTURE1);
      const geometry=atlas.models?.vertices??new Float32Array(4096);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA32F,1024,geometry.length/4096,0,gl.RGBA,gl.FLOAT,geometry);
      gl.activeTexture(gl.TEXTURE0);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,atlas);
      gl.generateMipmap(gl.TEXTURE_2D);
      state.image=atlas;
    }
    const cell=grid*zoom;
    gl.uniform2f(u.pixel,2*zoom/(pick?1:w),-2*zoom/(pick?1:h));
    gl.uniform2f(u.offset,dx,dz);
    gl.uniform2f(u.heading,cosine,sine);
    gl.uniform2f(u.aim,sx,sy);
    gl.uniform1i(u.picking,pick?1:0);
    gl.uniform1f(u.grid,grid);
    gl.uniform1f(u.altitude,altitude);
    gl.uniform1i(u.relief,relief?1:0);
    gl.uniform3f(u.sun,sun.ambient,sun.direct,sun.lateral);
    gl.uniform2f(u.sky,sun.blue,sun.warmth);
    gl.uniform1f(u.mip,Math.max(0,Math.min(5,Math.log2(32/cell)+(relief?0.2:0)-0.35)));

    // Orbit geometry includes both sides of every exposed edge. During a spin
    // only the heading uniform changes. Limit retained GPU buffers to 10 MiB.
    const orbit=ground || relief && params.rotating && !pick && (!cave || params.focusY!=null);
    const identity=[layer,mode,x,z,altitude,grid,w,h,ground?far:zoom,Math.floor((sky?.dayTime||0)/300),
      sky?.rain,sky?.thunder].join('/');
    const mesh=state.geometry;
    const reuse=orbit && mesh?.ready && mesh.identity===identity && mesh.blocks.size===blocks.size &&
      tiles.every(t=>mesh.blocks.get(key(t.x,t.z))===t.data);
    if (!reuse && !pick && mesh) {
      for (const part of mesh.parts) gl.deleteBuffer(part.handle);
      state.geometry=null;
    }
    if (orbit && !reuse && !pick) state.geometry={identity,blocks,parts:[],ready:false};
    let visible=false, count=0;
    // Test cached strips against the five camera planes, including on pitch changes.
    const cp0=Math.cos(params.pitch||0),sp0=Math.sin(params.pitch||0);
    const ahead=[-sine*cp0,sp0,-cosine*cp0];
    const right=[cosine,0,-sine],up=[sine*sp0,cp0,cosine*sp0];
    const planes=[ahead];
    for(const sign of [-1,1]){
      planes.push(ahead.map((v,i)=>v+sign*right[i]*lens*h/w));
      planes.push(ahead.map((v,i)=>v+sign*up[i]*lens));
    }
    let bounds;
    function inView(b){
      if(!ground || !b)return true;
      const pad=4+grid;
      return planes.every(([a,bv,c])=>
        a*(b[a>0?3:0]*grid-dx)+bv*(b[bv>0?4:1]-altitude)+c*(b[c>0?5:2]*grid-dz)
        >= -pad*(Math.abs(a)+Math.abs(bv)+Math.abs(c)));
    }
    function flush() {
      if (!count) return;
      let handle=state.stream;
      if (orbit && !pick && state.geometry) {
        if (state.geometry.parts.length<64) {
          handle=gl.createBuffer();
          state.geometry.parts.push({handle,count,bounds});
        } else {
          for (const part of state.geometry.parts) gl.deleteBuffer(part.handle);
          state.geometry=null;
        }
      }
      bind(gl,handle);
      gl.bufferData(gl.ARRAY_BUFFER,buffer,handle===state.stream?gl.STREAM_DRAW:gl.STATIC_DRAW,0,count*words);
      if(inView(bounds))gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,count);
      bounds=null;
      count=0;
    }
    function quad(bx,bz,y,drop,id,face,flags,light,lower=0,west=0,east=0,north=0,south=0) {
      if (!id || id>=4096) return;
      if(ground){
        if(!bounds)bounds=[bx,y-drop,bz,bx,y,bz];
        else {
          bounds[0]=Math.min(bounds[0],bx);bounds[1]=Math.min(bounds[1],y-drop);bounds[2]=Math.min(bounds[2],bz);
          bounds[3]=Math.max(bounds[3],bx);bounds[4]=Math.max(bounds[4],y);bounds[5]=Math.max(bounds[5],bz);
        }
      }
      const p=count*words;
      buffer[p]=bx; buffer[p+1]=bz;
      buffer[p+2]=y*8; buffer[p+3]=drop*8;
      buffer[p+4]=id; buffer[p+5]=(flags&16383)|(face<<14);
      buffer[p+6]=Math.max(16,light); buffer[p+7]=lower;
      const a=p*2+16;
      contacts[a]=west; contacts[a+1]=east; contacts[a+2]=north; contacts[a+3]=south;
      if (++count===batch) flush();
    }

    const shapes=atlas.models;
    // Model vertices use the JSON block-local origin. A single texture buffer
    // supplies positions and UVs to both the visible and the picking shader.
    function model(id,bx,bz,high,flags,light) {
      if (grid!==1 || !relief || id===shapes?.powderSnow) return false;
      const shape=shapes?.models.get(id);
      if (!shape) return false;
      const distance=ground?Math.hypot(bx-dx,bz-dz):0;
      if ((ground && distance>48 || !ground && zoom<3) && shape.faces.length>8) return false;
      for (const f of shape.faces) {
        const shade=f.side==='up'?1:f.side==='down'?.55:
          shape.kind==='cross'||shape.kind==='planes'?.94:
          f.side==='north'||f.side==='south'?.82:.71;
        quad(bx,bz,high,0,f.tex,0,flags&15,light*shade,16384|f.index);
      }
      return true;
    }
    const border=Math.max(1,Math.floor(32/grid));
    const halo=new Float32Array(pitch*130), base=new Float32Array(halo.length);
    const span=pick ? 1/zoom : w/(2*zoom);
    const vertical=pick ? 1/zoom : h/(2*zoom);
    const screenW=(params.screenW || w)/(2*zoom), screenH=(params.screenH || h)/(2*zoom);
    const reach=sun.direct>0 && sun.slope<4096 ? border : 0;
    const sides=orbit ? [1,pitch,-1,-pitch] : [sine<0?-1:1,cosine<0?-pitch:pitch];
    const leafSearch=[-1,1,-pitch,pitch];
    const edge=grid*Math.SQRT1_2;
    const cone=Math.hypot(span,vertical*Math.sqrt(3));
    function walls(bx,bz,pos,y,minDrop,east,south,flags,light,lower=0,extend=true) {
      for(const dir of sides) {
        const neighbor=base[pos+dir];
        const drop=extend && neighbor!==empty ? Math.max(minDrop,y-neighbor) : minDrop;
        if (drop<=0) continue;
        const alongZ=Math.abs(dir)===pitch;
        if(!(flags&32) && !lower && (east===shapes?.snowEdge||shapes?.rims.has(east)||shapes?.rims.has(south)))lower=atlas.models.dirt;
        quad(bx,bz,y,drop,alongZ?south:east,alongZ?2:1,flags,light,lower|(dir<0?32768:0));
      }
    }
    let lastYield=performance.now();
    if (reuse) {
      for (const {handle,count,bounds} of mesh.parts) {
        if(!inView(bounds))continue;
        bind(gl,handle);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,count);
      }
      visible=mesh.visible;
    } else for (const tile of [...tiles].sort((a,b)=>(b.x-a.x)*sine+(b.z-a.z)*cosine)) {
      const ox=tile.x*128-cx, oz=tile.z*128-cz;
      const x0=ox*grid-dx, z0=oz*grid-dz;
      const radius=64*grid;
      if (!orbit && Math.abs((x0+radius)*cosine-(z0+radius)*sine-sx)>span+radius*Math.SQRT2) continue;
      heights(halo,base,blocks,tile.x,tile.z,reach || 1);
      const data=tile.data;
      const spans=runs.get(data);
      for (let j=127;j>=0;j--) {
        if(ground && (j&15)===15)flush();
        const rz=z0+(j+.5)*grid;
        if (!relief && Math.abs(rz-sy)>vertical+edge) continue;
        for (let i=127;i>=0;i--) {
          const pos=(j+1)*pitch+32+i;
          const y=halo[pos];
          if (y===empty) continue;
          const rx=x0+(i+.5)*grid;
          const side=rx*cosine-rz*sine;
          if (!orbit && Math.abs(side-sx)>span+edge) continue;
          const at=j*128+i, src=at*5, flags=data[src+4];
          const plant=(flags&64)!==0, leaves=(flags&32)!==0;
          const first=spans?.start[at];
          const verticalCenter=relief ? (rx*sine+rz*cosine)*Math.sqrt(1/3)-(y-altitude)*Math.sqrt(2/3) : rz;
          const top=verticalCenter-edge-(plant ? (flags&16?2:1) : 0);
          let drop=0;
          if (relief) {
            for (const dir of sides) {
              const h=base[pos+dir];
              if (h!==empty) drop=Math.max(drop,y-h);
            }
            if (first) drop=Math.max(drop,y-base[pos]+1);
            else if (leaves) drop=Math.max(drop,32);
          }
          const bottom=verticalCenter+edge+drop*Math.sqrt(2/3);
          if (orbit) {
            const range=ground?far+2:cone+Math.SQRT2*(Math.abs(y-altitude)+drop+2)+edge;
            if (rx*rx+rz*rz>range*range) continue;
          } else if (top>sy+vertical || bottom<sy-vertical) continue;
          if (Math.abs(side)<=screenW+edge && top<=screenH && bottom>=-screenH) visible=true;
          const west=halo[pos-1]-y, north=halo[pos-pitch]-y, eastRise=halo[pos+1]-y, southRise=halo[pos+pitch]-y;
          const ao=rise(west)+rise(eastRise)+rise(north)+rise(southRise);
          let shadow=0;
          for (let d=1;d<=reach;d++) {
            const excess=halo[pos+sun.sign*d]-y-(d-0.5)*grid*sun.slope;
            if (excess<=-0.3) continue;
            shadow=Math.max(shadow,(excess+0.3)/(0.6+d*grid*0.028));
            if (shadow>=1) {shadow=1;break;}
          }
          const light=Math.max(20,sun.ambient+sun.direct*(1-shadow)-Math.min(40,ao*6)*sun.ambient/140);
          const bx=ox+i,bz=oz+j;
          if(data.snow?.[at] && grid===1 && data[src+1]===shapes?.snow){
            const thick=data.snow[at]/8,soil=signed(data[src])-1;
            const top=soil+thick, side=data.support[at*2+1]||shapes.dirt;
            // Keep the real depth of the snow and repeat dirt only under the rim.
            quad(bx,bz,top,0,shapes.snow,0,flags&15,light,0,contact(west),contact(eastRise),contact(north),contact(southRise));
            if(relief) {
              walls(bx,bz,pos,top,thick,shapes.snowBlock||shapes.snow,shapes.snowBlock||shapes.snow,0,light,0,false);
              walls(bx,bz,pos,soil,0,side,side,0,light*.91);
            }
            continue;
          }
          if (first) {
            for(let k=first;k<data.length && data[k]===at;k+=7) {
              const high=signed(data[k+1]),low=signed(data[k+2]),shape=data[k+6];
              const last=data[k+7]!==at;
              const level=k===first ? light : Math.max(32,light*.68);
              let topTexture=data[k+3],eastTexture=data[k+4],southTexture=data[k+5];
              if (shapes?.grass.has(topTexture) && k>first && signed(data[k-5])===high+1 && !(data[k-1]&96)){
                topTexture=eastTexture=southTexture=shapes.dirt;
              }
              const kind=shapes?.models.get(topTexture)?.kind;
              if(last && shapes && ((shape&64) || (kind && kind!=='cube' && !(shape&32)))){
                // The last surface sample under a canopy can itself be a
                // cutout. Give it a backing surface instead of seeing sky.
                const planted=(shape&64) || kind==='cross';
                const soil=planted?shapes.turf:shapes.dirt;
                const side=planted?shapes.edge:shapes.dirt;
                quad(bx,bz,low-1,0,soil||shapes.dirt,0,0,level*.8);
                if(relief)walls(bx,bz,pos,low-1,0,side||shapes.dirt,side||shapes.dirt,0,level*.8);
              }
              if (model(topTexture,bx,bz,high,shape,level)) {
                if(high>low && !(shape&64)){
                  if(shape&32)for(let y=high-1;y>=low;y--)quad(bx,bz,y,0,topTexture,0,shape,level);
                  walls(bx,bz,pos,high-1,high-low,eastTexture,southTexture,shape,level,0,false);
                }
                if(last && kind==='cube' && !(shape&32))walls(bx,bz,pos,low-1,0,eastTexture,southTexture,shape,level);
                continue;
              }
              if (shape&64) {
                quad(bx,bz,low-1,0,data[k+3],3,shape|(high>low?16:0),level);
              } else {
                quad(bx,bz,high,0,topTexture,0,shape,level);
                if(ground && !last)quad(bx,bz,low-1,0,shapes?.grass.has(topTexture)?shapes.dirt:topTexture,0,shape,level*.55);
                if (relief) walls(bx,bz,pos,high,high-low+1,eastTexture,southTexture,shape,level,0,last && !(shape&32));
              }
            }
            continue;
          }
          const topId=data[src+1],east=data[src+2],south=data[src+3];
          const detailed=model(topId,bx,bz,plant?y+1:signed(data[src]),flags,light);
          if(detailed&&!plant&&!leaves){
            // If only the uppermost cell has explicit geometry the cliff
            // below it must not be stretched through the cell itself.
            const under=signed(data[src])-1;
            const partial=shapes.models.get(topId).kind!=='cube';
            let soil=data.support?.[at*2]||shapes.dirt;
            let side=data.support?.[at*2+1]||soil;
            if(shapes.grass.has(soil) && ['boxes','mixed'].includes(shapes.models.get(topId).kind))soil=side=shapes.dirt;
            if(partial)quad(bx,bz,under,0,soil,0,0,light*.73);
            walls(bx,bz,pos,under,0,partial?side:east,partial?side:south,0,light*.8);
            continue;
          }
          if (!detailed && plant && grid===1) quad(bx,bz,y,0,topId,3,flags,light);
          if(!detailed||plant)quad(bx,bz,y,0,plant?(data.support?.[at*2]||east):topId,0,flags,plant?light-14:light,0,
            contact(west),contact(eastRise),contact(north),contact(southRise));
          if (leaves && grid===1) {
            const thick=Math.max(1,(flags>>8)&63), wood=(flags&16)!==0;
            // Legacy sectors without spans still carry the canopy depth.
            let sum=0,weights=0;
            for(const delta of leafSearch) {
              for(let r=1;r<=10;r++) {
                const a=pos+r*delta;
                if (a<0 || a>=halo.length || halo[a]===empty) break;
                const level=halo[a];
                if (level>y-thick-1 || y-level>32) continue;
                sum+=level/r; weights+=1/r; break;
              }
            }
            const floor=weights ? Math.round(sum/weights) : y-thick;
            quad(bx,bz,floor,0,east,0,0,light*.63);
            if (!relief) continue;
            walls(bx,bz,pos,floor,0,east,east,0,light*.63);
            if (wood && y-floor>thick) walls(bx,bz,pos,y-thick,y-floor-thick,south,south,0,light*.8,0,false);
            walls(bx,bz,pos,y,thick,topId,topId,flags,light,0,false);
          } else if (relief) {
            const side=plant?(data.support?.[at*2+1]||south):south;
            walls(bx,bz,pos,y,0,plant?side:leaves?topId:east,leaves?topId:side,flags,light,leaves?south:0);
          }
        }
      }
      if (performance.now()-lastYield>10) {
        await new Promise(resolve=>setTimeout(resolve,0));
        signal?.throwIfAborted();
        lastYield=performance.now();
      }
    }
    flush();
    if(ground && params.distant?.length)await drawDistance(state,params,sun,altitude,signal);
    if (gl.isContextLost() || gl.getError()!==gl.NO_ERROR) {
      state.image=null;
      throw new Error('No se pudo dibujar el terreno en WebGL.');
    }
    if (pick) {
      const bytes=new Uint8Array(4);
      gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,bytes);
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);
      const value=bytes[0]+bytes[1]*256+bytes[2]*65536;
      if (!value) return null;
      if(ground){
        const depth=value/1024, right=2*sx*zoom/(h*lens), up=-2*sy*zoom/(h*lens);
        const cp=Math.cos(params.pitch||0),sp=Math.sin(params.pitch||0);
        const ahead=cp-up*sp;
        return {x:x+depth*(right*cosine-ahead*sine),z:z-depth*(right*sine+ahead*cosine),
                y:altitude+depth*(sp+up*cp),distant:depth*Math.hypot(right,ahead)>90};
      }
      const y=value/256-8192;
      if(!relief)return {x:x+sx,z:z+sy,y};
      const forward=sy*Math.sqrt(3)+(y-altitude)*Math.SQRT2;
      return {x:x+sx*cosine+forward*sine,z:z-sx*sine+forward*cosine,y};
    }
    if (orbit && state.geometry) {
      state.geometry.ready=true;
      state.geometry.visible=visible;
    }
    window.krakenEmpty?.(!visible);
    canvas.krakenPick=(px,py)=>window.KrakenGPU({...params,pick:[(px-w/2)/zoom,(py-h/2)/zoom]},sky,atlas,tiles);

    // Display a completed GPU frame without JPEG encoding, URL creation or decode.
    // The caller copies it synchronously before the next render reuses the buffer.
    if (present) return present(canvas,relief ? altitude : 0);
    return new Promise((resolve,reject)=>canvas.toBlob(blob=>{
      if (blob && !gl.isContextLost()) resolve(blob);
      else reject(new Error('No se pudo guardar la vista del mapa.'));
    },'image/jpeg',0.95));
  }

  let state, queue = Promise.resolve();
  window.KrakenGPU = async (params,sky,atlas,tiles,present,signal) => {
    const next = queue.then(()=>{
      if (!state || state.gl.isContextLost()) state=create();
      return render(state,params,sky,atlas,tiles,present,signal);
    });
    queue = next.then(()=>{},()=>{});
    return next;
  };
})();
