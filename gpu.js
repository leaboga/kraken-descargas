// Offline orthographic terrain renderer. A draw streams up to 32K exposed quads,
// independent of the number of tiles. World coordinates stay relative to the view.
(() => {
  'use strict';
  const VERTEX = `#version 300 es
precision highp float;
precision highp int;
layout(location=0) in ivec4 column;   // relative grid X,Z, twice height and drop
layout(location=1) in uvec4 surface; // sprite, flags & face, sunlight, lower material
layout(location=2) in vec4 contact;  // west, east, north, south
uniform vec2 pixel, offset;
uniform float grid, altitude;
uniform bool relief;
uniform vec3 sun;
out vec2 uv;
out float shade;
flat out uvec3 material;
flat out float fall;
void main() {
  int face = int(surface.y >> 14u);
  float u = float(gl_VertexID & 1);
  float v = float(gl_VertexID >> 1);
  vec2 p = vec2(column.xy)*grid-offset;
  float y = float(column.z)*0.5-altitude;
  fall = float(column.w)*0.5;
  material = surface.xyw;
  shade = float(surface.z);
  uv = vec2(u,v);
  if (face == 0) {
    p += uv*grid;
    float ao = mix(contact.x,contact.y,u) + mix(contact.z,contact.w,v);
    shade = max(shade*0.66667,shade-ao);
  } else if (face == 3) {
    // Screen-facing cutout. Its root sits on the middle of the supporting block.
    if (relief) p += vec2(u,1.0-u)*grid;
    else p += uv*grid;
    y += (1.0-v)*grid*((surface.y & 16u)!=0u ? 2.0 : 1.0);
    shade -= 30.0*v;
  } else {
    bool south = face == 2;
    p += (south ? vec2(u,1.0) : vec2(1.0,u))*grid;
    float depth = v*fall;
    y -= depth;
    uv.y = depth/grid;
    float visibility = sun.y > 0.0 ? clamp((shade-sun.x+12.0)/sun.y,0.0,1.0) : 0.0;
    shade = min(sun.x,shade)*(south?0.85:0.72) +
            visibility*(south?sun.y*0.24:sun.y*0.16+sun.z);
  }
  vec2 screen = relief ? vec2(0.70710678*(p.x-p.y),0.40824829*(p.x+p.y-2.0*y)) : p;
  float depth = relief ? -(p.x+p.y+y)/65536.0 : (face==3?-0.5:0.0);
  gl_Position = vec4(screen*pixel,depth,1.0);
}`;

  const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D atlas;
uniform vec2 sky;
uniform float grid, mip;
in vec2 uv;
in float shade;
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
    if (leaves && depth >= thick && material.z != 0u) {
      id = material.z;
      leaves = false;
    }
    if ((flags & 128u) != 0u) st.y *= 2.0;
    st.y = fract(st.y);
    light = max(shade*0.66667,shade-min(28.0,depth*4.0)-44.0*clamp(1.0-fall+depth,0.0,1.0));
  }
  // Leaves have two offset layers so that cutouts reveal a darker canopy.
  vec4 texel = sprite(id,st,mip);
  if (leaves) {
    vec4 inner=sprite(id,fract(vec2(1.0-st.y,st.x)+vec2(.17,.31)),mip);
    vec3 depthColor=mix(sprite(id,vec2(.5),5.).rgb*.57,inner.rgb*.77,inner.a);
    texel=vec4(mix(depthColor,texel.rgb,texel.a),1.);
  }
  if (face == 3u && texel.a < 0.42) discard;
  if (texel.a < 0.99 && face != 3u) {
    // The height field has no hidden voxels. Fill canopy gaps with a darker
    // sample from the same foliage rather than cutting holes in the map.
    vec4 back = sprite(id,vec2(0.5),5.0);
    texel.rgb = mix(back.rgb*(leaves?0.66:0.86),texel.rgb,texel.a);
  }
  float lamp = float(flags & 15u);
  float fire = lamp*lamp*(215.0/225.0);
  light = clamp(light,16.0,256.0);
  float warm = sky.y*light/220.0;
  vec3 sunlight = vec3(light+warm-sky.x/3.0,light+sky.x/5.0,light-warm+sky.x);
  vec3 rgb = texel.rgb*max(sunlight,fire*vec3(1.0,0.8,0.6))/256.0;
  float bounce = max(0.0,86.0/255.0-dot(rgb,vec3(0.25,0.5,0.25)))*light/256.0;
  rgb += bounce*vec3(0.16667,0.2,0.25)+vec3(lamp,lamp*0.5,sky.x*0.2)/255.0;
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
    for (const name of ['pixel','offset','grid','altitude','relief','sun','sky','mip'])
      uniforms[name] = gl.getUniformLocation(program,name);
    gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
    gl.vertexAttribIPointer(0,4,gl.SHORT,words*2,0);
    gl.vertexAttribIPointer(1,4,gl.UNSIGNED_SHORT,words*2,8);
    gl.vertexAttribPointer(2,4,gl.BYTE,false,words*2,16);
    for (let i=0; i<3; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribDivisor(i,1);
    }
    gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAX_LEVEL,5);
    const buffer = new Uint16Array(batch*words);
    return { canvas, gl, uniforms, buffer, contacts:new Int8Array(buffer.buffer), image:null };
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
      lateral: fixed ? 0 : Math.max(0,east)*clear*Math.max(0,Math.min(1,up*4))*117,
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

  // Read a horizontal shadow halo and the four adjacent strips. Empty
  // neighbors never cast a shadow or extrude an artificial cliff.
  function heights(halo, tiles, tx, tz, border) {
    halo.fill(empty);
    for (let dz=-1; dz<=1; dz++) for (let dx=-1; dx<=1; dx++) {
      if (dz && dx) continue;
      const data = tiles.get(key(tx+dx,tz+dz));
      if (!data) continue;
      const first = dx<0 ? 128-border : 0, end = dx>0 ? border : 128;
      for (let j=dz<0 ? 127 : 0; j<(dz>0?1:128); j++) {
        let at = (j+dz*128+1)*pitch+32+dx*128+first;
        let src = (j*128+first)*5;
        for (let i=first;i<end;i++,at++,src+=5) {
          const h = signed(data[src]);
          if (h===empty) continue;
          const flags = data[src+4];
          halo[at] = h - ((flags&64) ? ((flags&16)?2:1) : (flags&128) ? 0.5 : 0);
        }
      }
    }
  }

  async function render(state, params, sky, atlas, tiles, present, signal) {
    signal?.throwIfAborted();
    const {canvas, gl, uniforms:u, buffer, contacts} = state;
    const {w,h,x,z,zoom,mode,layer} = params;
    const relief = mode === '3d';
    if (!(w>0 && h>0 && w<=4096 && h<=4096 && w*h<=4000000 && zoom>0))
      throw new RangeError('Tamaño de mapa inválido.');
    const grid = tiles[0]?.step || 1;
    const blocks = new Map();
    for (const tile of tiles) {
      if (tile.step !== grid || tile.data.length !== 128*128*5) throw new Error('Región inválida.');
      blocks.set(key(tile.x,tile.z),tile.data);
    }
    const cx = Math.floor(x/grid), cz = Math.floor(z/grid);
    const center = blocks.get(key(cx>>7,cz>>7));
    const raw = center ? signed(center[((cz&127)*128+(cx&127))*5]) : empty;
    const cave = Number.isFinite(params.y) || /@-?\d+$/.test(layer);
    const altitude = raw===empty ? (cave ? params.y ?? Number(layer.split('@').pop()) : 70) : raw;
    const sun = lighting(sky || {},layer,cave);
    const dx = x-cx*grid, dz = z-cz*grid;
    if (canvas.width!==w) canvas.width=w;
    if (canvas.height!==h) canvas.height=h;
    gl.viewport(0,0,w,h);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (state.image !== atlas) {
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,atlas);
      gl.generateMipmap(gl.TEXTURE_2D);
      state.image = atlas;
    }
    const cell = grid*zoom;
    gl.uniform2f(u.pixel,2*zoom/w,-2*zoom/h);
    gl.uniform2f(u.offset,dx,dz);
    gl.uniform1f(u.grid,grid);
    gl.uniform1f(u.altitude,altitude);
    gl.uniform1i(u.relief,relief?1:0);
    gl.uniform3f(u.sun,sun.ambient,sun.direct,sun.lateral);
    gl.uniform2f(u.sky,sun.blue,sun.warmth);
    gl.uniform1f(u.mip,Math.max(0,Math.min(5,Math.log2(32/cell)+(relief?0.2:0)-0.35)));

    let count=0;
    function flush() {
      if (!count) return;
      gl.bufferData(gl.ARRAY_BUFFER,buffer,gl.STREAM_DRAW,0,count*words);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,count);
      count=0;
    }
    function quad(bx,bz,y,drop,id,face,flags,light,lower,west,east,north,south) {
      if (!id || id>=4096) return;
      const p=count*words;
      buffer[p]=bx; buffer[p+1]=bz;
      buffer[p+2]=y*2; buffer[p+3]=drop*2;
      buffer[p+4]=id; buffer[p+5]=(flags&16383)|(face<<14);
      buffer[p+6]=Math.max(16,light); buffer[p+7]=lower;
      const a=p*2+16;
      contacts[a]=west; contacts[a+1]=east; contacts[a+2]=north; contacts[a+3]=south;
      if (++count===batch) flush();
    }

    const border = Math.max(1,Math.floor(32/grid));
    const halo = new Float32Array(pitch*130);
    const span = w/(2*zoom)*(relief ? Math.SQRT2 : 1);
    const vertical = h/(2*zoom)*(relief ? Math.sqrt(6) : 1);
    const reach = sun.direct>0 && sun.slope<4096 ? border : 0;
    let lastYield = performance.now();
    // Near tiles first so depth testing can reject the hidden terrain.
    for (const tile of [...tiles].sort((a,b)=>b.x+b.z-a.x-a.z)) {
      const ox = tile.x*128-cx, oz = tile.z*128-cz;
      const x0 = ox*grid-dx, z0 = oz*grid-dz;
      if (relief ? Math.abs(x0-z0)>span+128*grid :
          x0>span || x0+128*grid < -span || z0>vertical || z0+128*grid < -vertical) continue;
      heights(halo,blocks,tile.x,tile.z,reach || 1);
      const data = tile.data;
      for (let j=127; j>=0; j--) {
        const rz = z0+j*grid;
        if (!relief && (rz>vertical || rz+grid < -vertical)) continue;
        const axis = (relief ? rz : 0)-x0;
        const first = Math.max(0,Math.floor((axis-span)/grid)-1);
        const end = Math.min(127,Math.ceil((axis+span)/grid));
        for (let i=end;i>=first;i--) {
          const pos=(j+1)*pitch+32+i;
          const y=halo[pos];
          if (y===empty) continue;
          const src=(j*128+i)*5, flags=data[src+4];
          const plant=(flags&64)!==0;
          const e=halo[pos+1], s=halo[pos+pitch];
          const eastDrop = e===empty ? 0 : y-e;
          const southDrop = s===empty ? 0 : y-s;
          if (relief) {
            const top = x0+i*grid+rz-2*(y-altitude);
            if (top>vertical+(plant ? (flags&16 ? 4 : 2)*grid : 0) ||
                top+2*(grid+Math.max(0,eastDrop,southDrop)) < -vertical) continue;
          }
          const west=halo[pos-1]-y, north=halo[pos-pitch]-y;
          const ao=rise(west)+rise(e-y)+rise(north)+rise(s-y);
          let shadow=0;
          for (let d=1;d<=reach;d++) {
            const excess = halo[pos+sun.sign*d]-y-(d-0.5)*grid*sun.slope;
            if (excess<=-0.3) continue;
            shadow=Math.max(shadow,(excess+0.3)/(0.6+d*grid*0.028));
            if (shadow>=1) { shadow=1; break; }
          }
          const light=Math.max(20,sun.ambient+sun.direct*(1-shadow)-Math.min(40,ao*6)*sun.ambient/140);
          const bx=ox+i,bz=oz+j;
          const top=data[src+1], east=data[src+2], south=data[src+3];
          const leaves=(flags&32)!==0;
          // Plants store the supporting surface and its edge in slots 2/3.
          // Foliage uses slot 3 below the measured canopy thickness.
          // Coarse overviews represent a 4x4 or 16x16 area by its substrate.
          // A billboard there would turn a single flower into a tree-sized sprite.
          if (plant && grid===1) quad(bx,bz,y,0,top,3,flags,light,0,0,0,0,0);
          quad(bx,bz,y,0,plant?east:top,0,flags,plant?light-14:light,0,
               contact(west),contact(e-y),contact(north),contact(s-y));
          if (!relief) continue;
          if (leaves && grid===1) {
            const thick=Math.max(1,flags>>8), wood=(flags&16)!==0;
            // Use measured crown depth and interpolate only the hidden floor.
            let sum=0,weights=0;
            for(const delta of [-1,1,-pitch,pitch]){
              for(let r=1;r<=10;r++){
                const a=pos+r*delta;
                if(a<0 || a>=halo.length || halo[a]===empty)break;
                const level=halo[a];
                if(level>y-thick-1 || y-level>32)continue;
                sum+=level/r;weights+=1/r;break;
              }
            }
            const floor=weights?Math.round(sum/weights):y-thick;
            const below=Math.max(thick,y-floor);
            if(below>thick){
              quad(bx,bz,floor,0,east,0,0,light*.63,0,0,0,0,0);
              if(floor>e && e!==empty)quad(bx,bz,floor,floor-e,east,1,0,light*.63,0,0,0,0,0);
              if(floor>s && s!==empty)quad(bx,bz,floor,floor-s,east,2,0,light*.63,0,0,0,0,0);
              if(wood){
                quad(bx,bz,y-thick,below-thick,south,1,0,light*.8,0,0,0,0,0);
                quad(bx,bz,y-thick,below-thick,south,2,0,light*.8,0,0,0,0,0);
              }
            }
            quad(bx,bz,y,thick,top,1,flags,light,0,0,0,0,0);
            quad(bx,bz,y,thick,top,2,flags,light,0,0,0,0,0);
            continue;
          }
          if (eastDrop>0) quad(bx,bz,y,eastDrop,plant?south:leaves?top:east,1,flags,light,leaves?south:0,0,0,0,0);
          if (southDrop>0) quad(bx,bz,y,southDrop,leaves?top:south,2,flags,light,leaves?south:0,0,0,0,0);
        }
      }
      // Let the browser process pan/zoom events while a large view is being built.
      if (performance.now()-lastYield>10) {
        await new Promise(resolve=>setTimeout(resolve,0));
        signal?.throwIfAborted();
        lastYield=performance.now();
      }
    }
    flush();
    if (gl.isContextLost() || gl.getError()!==gl.NO_ERROR) {
      state.image=null;
      throw new Error('No se pudo dibujar el terreno en WebGL.');
    }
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
