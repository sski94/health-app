/* liquid-glass.js  v1.9
 * WebGL2 glass for web apps, including iOS Safari (no SVG backdrop filters).
 * The page behind each control is repainted into a small canvas, then bent, blurred,
 * split into colours and lit by a fragment shader.
 *
 *   LiquidGlass.tabBar(nav, options)  adopts the <button class="tab"> children already in nav (svg icon,
 *                                     .tab-label, optional .badge, .active); or pass items:[{label, icon}]
 *   LiquidGlass.surfaces({buttons, bars, off})  glass behind elements the page already has (their own content stays)
 *   No-code use: load it with a script tag carrying data-tabbar="#tabbar" data-ignore="#nav-dock".
 *   LiquidGlass.menu(button, {label, items})  the button turns into a glass menu; items are
 *                                     {label, value, checked, danger, action}, {section} or {note}.
 *                                     Returns false without WebGL2, so the page can show its own menu.
 *   LiquidGlass.touch({switches, sliders})  segmented switches and range sliders the page already has:
 *                                     a glass lens appears under the finger and follows it.
 *   LiquidGlass.splitButton(host, {label, left:{label,onClick}, right:{label,onClick}})
 *   LiquidGlass.slider(host, {min, max, value, onInput})
 *   LiquidGlass.setSource(element)   the content the glass looks through
 *   LiquidGlass.refresh()            call after content changes without a DOM mutation
 */
(function () {
  'use strict';
  const DPR = Math.min(window.devicePixelRatio || 1, 3);
  const SHARP = DPR * 1.5;                // loupe labels: the loupe magnifies them
  const stages = new Set();
  let source = null, ops = [], dirty = true, raf = 0, held = 0, touched = 0, readAt = 0, later = 0;
  const colours = new Map();
  const ownStyle = new Set();              // elements this file restyles every frame while they move
  let quietUntil = 0, settle = 0;          // just after a tab change: don't chase the new page's entrance

  /* ---------- 1. Record what is near the glass ---------- */
  const visibleColour = c => c && c !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(c);
  // Scroll offset including the rubber band: Safari reports it as a negative scrollY, and the visual viewport
  // is a second source for when a webview clamps scrollY at 0.
  const vv = window.visualViewport;
  // What the page reports: scrollY, the visual viewport and the page's own position (negative while pulled past the top).
  function scrollTopReal() {
    let t = scrollY;
    if (vv && vv.scale <= 1.01 && vv.pageTop < t - .5) t = vv.pageTop;
    const fromPage = -document.documentElement.getBoundingClientRect().top;
    return fromPage < t - .5 ? fromPage : t;
  }
  // Some webviews (a Home Screen app among them) show no sign of the rubber band to the page at all. So the band is
  // also modelled from the finger: pulling past the top or bottom stretches by WebKit's own curve, letting go springs back.
  const realOut = t => t < -.5 || t > document.documentElement.scrollHeight - innerHeight + .5;   // the page itself reports the band
  const bounce = { pull: 0, pullEnd: 0, y: 0, over: 0, vel: 0, down: false };
  const stretch = d => d <= 0 ? 0 : (1 - 1 / (d * .55 / innerHeight + 1)) * innerHeight;
  const roomedInside = el => {                 // a touch inside something that scrolls on its own is not the page's band
    for (; el && el !== document.body && el.nodeType === 1; el = el.parentElement) {
      const o = getComputedStyle(el).overflowY;
      if ((o === 'auto' || o === 'scroll') && el.scrollHeight > el.clientHeight + 1) return true;
    }
    return false;
  };
  function bandTouch(e) {
    const t = e.touches && e.touches[0] || e.changedTouches && e.changedTouches[0];
    if (e.type === 'touchstart') {
      dbg.ts++; dbg.minY = dbg.minPT = dbg.minDoc = dbg.maxOver = 0;
      const inner = roomedInside(e.target); dbg.roomed = inner ? 'YES' : 'no';
      bounce.pull = bounce.pullEnd = 0; bounce.down = !!t && e.touches.length === 1 && !inner; bounce.y = t ? t.clientY : 0; return;
    }
    if (e.type === 'touchend' || e.type === 'touchcancel') {
      dbg.te++; bounce.down = false; bounce.pull = bounce.pullEnd = 0;
      const now = performance.now(), hit = [...stages].some(st => !st.surface && st.host.contains(e.target));   // six quick taps on the bar
      if (hit && e.type === 'touchend') { dbg.taps = dbg.taps.filter(x => now - x < 3000); dbg.taps.push(now); if (dbg.taps.length >= 6) { dbg.taps = []; dbg.on = !dbg.on; try { localStorage.setItem('lg-debug', dbg.on ? '1' : '0'); } catch (err) {} dbgShow(); } }
      return;
    }
    dbg.tm++;
    if (realOut(scrollTopReal())) { bounce.pull = bounce.pullEnd = bounce.over = bounce.vel = 0; stAt = -9; return; }   // the real band is showing: no model
    if (!bounce.down || !t) return;
    const dy = t.clientY - bounce.y; bounce.y = t.clientY;
    const top = scrollY <= 2, room = document.documentElement.scrollHeight - innerHeight, bottom = room > 0 && scrollY >= room - 1;
    if (bounce.pull > 0 || (top && dy > 0)) bounce.pull = Math.max(0, bounce.pull + dy);
    if (bounce.pullEnd > 0 || (bottom && dy < 0)) bounce.pullEnd = Math.max(0, bounce.pullEnd - dy);
    bounce.over = stretch(bounce.pull) - stretch(bounce.pullEnd); bounce.vel = 0; stAt = -9;
  }

  // Diagnostics for devices I cannot reach: tap the tab bar six times quickly to show or hide a small read-out.
  const dbg = { ft: 16, wk: 0, on: false, el: null, taps: [], ts: 0, tm: 0, te: 0, minY: 0, minPT: 0, minDoc: 0, maxOver: 0, roomed: '-', downOk: '-', frames: 0 };
  try { dbg.on = localStorage.getItem('lg-debug') === '1' || /lgdebug/.test(location.search); } catch (e) {}
  function dbgShow() {
    if (!dbg.on) { if (dbg.el) { dbg.el.remove(); dbg.el = null; } return; }
    if (!dbg.el) {
      dbg.el = document.createElement('pre');
      dbg.el.style.cssText = 'position:fixed;left:6px;top:calc(env(safe-area-inset-top,0px) + 4px);z-index:2147483647;margin:0;padding:6px 8px;font:10px/1.35 ui-monospace,monospace;color:#0f0;background:rgba(0,0,0,.78);border-radius:8px;pointer-events:none;white-space:pre';
      document.documentElement.appendChild(dbg.el);
      dbg.el.style.pointerEvents = 'auto';          // tap the read-out to step the look-ahead
      dbg.el.addEventListener('click', () => { const l = [0, 8, 16, 24, 32, 48]; lead = l[(l.indexOf(lead) + 1) % l.length]; try { localStorage.setItem('lg-lead', String(lead)); } catch (e) {} });
    }
    const v = window.visualViewport;
    dbg.minY = Math.min(dbg.minY, scrollY); dbg.minPT = Math.min(dbg.minPT, v ? v.pageTop : 0);
    dbg.minDoc = Math.min(dbg.minDoc, -document.documentElement.getBoundingClientRect().top); dbg.maxOver = Math.max(dbg.maxOver, Math.abs(bounce.over));
    dbg.el.textContent = 'lg 1.9.8  frames ' + dbg.frames + '\n' +
      'scrollY ' + scrollY.toFixed(1) + '  min ' + dbg.minY.toFixed(1) + '\n' +
      'vv.pageTop ' + (v ? v.pageTop.toFixed(1) : 'none') + '  min ' + dbg.minPT.toFixed(1) + '\n' +
      'doc.top min ' + dbg.minDoc.toFixed(1) + '\n' +
      'touch s/m/e ' + dbg.ts + '/' + dbg.tm + '/' + dbg.te + '\n' +
      'inner scroller ' + dbg.roomed + '  down ' + bounce.down + '\n' +
      'frame ' + dbg.ft.toFixed(1) + 'ms  work ' + dbg.wk.toFixed(1) + 'ms  lead ' + lead + 'ms (' + (dbg.ld || 0).toFixed(1) + 'px v' + (dbg.pv || 0).toFixed(2) + ', tap)\n' +
      'pin ' + (dbg.pin || 0).toFixed(1) + '  bar.top ' + (dbg.barTop || 0).toFixed(1) + '  use ' + (dbg.useTop || 0).toFixed(1) + '\n' +
      'reads ' + (dbg.reads || 0) + '  pull ' + bounce.pull.toFixed(0) + '  over ' + bounce.over.toFixed(1) + '  max ' + dbg.maxOver.toFixed(1);
  }
  function bandStep(dt) {                      // after letting go: a critically damped spring back to rest
    if (bounce.down || (!bounce.over && !bounce.vel)) return false;
    for (let i = 0; i < 4; i++) { bounce.vel += (-150 * bounce.over - 24.5 * bounce.vel) * dt / 4; bounce.over += bounce.vel * dt / 4; }
    if (Math.abs(bounce.over) < .15 && Math.abs(bounce.vel) < 1) { bounce.over = bounce.vel = 0; for (const st of stages) st.stale = true; }   // one last exact repaint at rest
    stAt = -9; return true;
  }
  let stAt = -9, stVal = 0;
  function scrollTopNow() {
    const n = performance.now();
    if (n - stAt < 2) return stVal;
    let t = scrollTopReal();
    if (realOut(t)) { if (bounce.over || bounce.vel || bounce.down) { bounce.pull = bounce.pullEnd = bounce.over = bounce.vel = 0; bounce.down = false; } }
    else if (bounce.over > 0) t = Math.min(t, -bounce.over);
    else if (bounce.over < 0) t = Math.max(t, document.documentElement.scrollHeight - innerHeight - bounce.over);
    stAt = n; return stVal = t;
  }
  // A pinned (position:fixed) control stays put on screen while the page is pulled past its end, but WebKit can report its
  // rect as displaced with the page. Treating that as real motion cancels the slide behind it, so measure the displacement
  // against where it sat when the page was last at rest and take it back out.
  const pinned = new WeakMap(), fixedOf = new WeakMap();
  function pinShift(el) {
    let c = fixedOf.get(el);
    const n = performance.now();
    if (!c || n - c.at > 600 || (c.a && !c.a.isConnected)) {          // which ancestor is pinned changes rarely
      let a = el;
      while (a && a.nodeType === 1 && getComputedStyle(a).position !== 'fixed') a = a.parentElement;
      fixedOf.set(el, c = { a: a && a.nodeType === 1 ? a : null, at: n });
    }
    const a = c.a;
    if (!a) return 0;
    const top = a.getBoundingClientRect().top;
    if (!realOut(scrollTopReal())) { pinned.set(a, top); return dbg.pin = 0; }
    const p = pinned.get(a);
    return dbg.pin = p === undefined ? 0 : top - p;
  }
  // The screen is moved by the compositor a little ahead of what the page can read, so a control that stays put on screen
  // while the page scrolls behind it would show the page slightly behind. Cover that by reading the scroll speed and
  // looking a few milliseconds ahead. Only pinned controls: anything inside the page moves with it and needs no lead.
  let lead = 0;                 // tried on a phone: any look-ahead jitters, so it stays off unless set by hand
  try { const v = localStorage.getItem('lg-lead'); if (v !== null && v !== '') lead = Math.max(0, +v || 0); } catch (e) {}
  let pv = 0, pVal = NaN, pT = 0, ldAt = -9, ldVal = 0, paintLead = 0;
  function leadNow() {
    if (!lead) return 0;
    const n = performance.now();
    if (n - ldAt < 2) return ldVal;
    ldAt = n;
    const t = scrollTopReal();
    if (!lead || realOut(t) || bounce.over) { pVal = NaN; pv = 0; return ldVal = 0; }
    if (t !== pVal) {
      if (pVal === pVal && n - pT > .5 && n - pT < 120) pv = pv * .4 + (t - pVal) / (n - pT) * .6; else pv = 0;
      pVal = t; pT = n;
    } else if (n - pT > 140) pv = 0;
    dbg.pv = pv;
    if (Math.abs(pv) < .03) return ldVal = 0;
    const room = document.documentElement.scrollHeight - innerHeight;
    const want = Math.max(-60, Math.min(60, pv * Math.min(n - pT + lead, 50)));
    return ldVal = Math.max(-t, Math.min(room - t, want));
  }
  const fixedLead = el => { const c = fixedOf.get(el); return c && c.a ? leadNow() : 0; };
  const MARGIN = 500;                      // how far beyond the glass is recorded, so scrolling needs no re-read
  let ignore = '[data-lg-ignore]', band = null;
  const svgCache = new WeakMap();
  function wanted() {                      // vertical slice of the viewport that any control can see
    let top = Infinity, bottom = -Infinity;
    for (const s of stages) {
      if ((s.off && s.off()) || (s.when && !s.when())) continue;
      const r = s.host.getBoundingClientRect();
      const ps = pinShift(s.host);                  // a pinned control that WebKit reports as pushed off-screen is still on screen
      if (!r.width || r.bottom - ps < -60 || r.top - ps > innerHeight + 60) continue;
      top = Math.min(top, r.top - ps - 60); bottom = Math.max(bottom, r.bottom - ps + 60);
    }
    return top < bottom ? { top, bottom } : null;
  }
  function record() {
    ops = []; dirty = false;
    const need = wanted();
    if (!source || !need) { band = null; return; }
    const lo = need.top - MARGIN, hi = need.bottom + MARGIN, sx = scrollX, sy = scrollTopReal();
    band = { top: lo + sy, bottom: hi + sy };
    const walk = (el, alpha, fixed) => {
      if (el.matches(ignore)) return;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'CANVAS' || tag === 'TEMPLATE') return;
      const r = el.getBoundingClientRect();
      // a box can be shorter than what it holds (a full-height body, say), so measure the content too
      if (el !== source && r.height > 0 && (r.top > hi || Math.max(r.bottom, r.top + (el.scrollHeight || 0)) < lo)) return;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      alpha *= +cs.opacity;
      if (alpha < .02 || (r.height === 0 && cs.overflowY !== 'visible')) return;
      fixed = fixed || cs.position === 'fixed';
      const box = { x: r.left + (fixed ? 0 : sx), y: r.top + (fixed ? 0 : sy), w: r.width, h: r.height, a: alpha, fixed };
      if (tag.toLowerCase() === 'svg') {
        if (r.width && r.height) {
          const sig = el.outerHTML + cs.color + r.width;
          let hit = svgCache.get(el);
          if (!hit || hit.sig !== sig) svgCache.set(el, hit = { sig, img: svgImage(el, r.width, r.height, cs.color, 1, true) });
          ops.push({ ...box, t: 'img', img: hit.img });
        }
        return;
      }
      if (r.width && r.height && visibleColour(cs.backgroundColor))
        ops.push({ ...box, t: 'rect', c: cs.backgroundColor, r: parseFloat(cs.borderTopLeftRadius) || 0 });
      if (tag === 'IMG' && el.complete) ops.push({ ...box, t: 'img', img: el });
      for (const n of el.childNodes) {
        if (n.nodeType === 1) walk(n, alpha, fixed);
        else if (n.nodeType === 3 && n.textContent.trim()) textOps(n, cs, alpha, fixed, lo, hi);
      }
    };
    walk(source, 1, false);
  }
  function textOps(node, cs, alpha, fixed, lo, hi) {
    const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const range = document.createRange(), re = /\S+/g, sx = fixed ? 0 : scrollX, sy = fixed ? 0 : scrollTopReal();
    let m;
    while ((m = re.exec(node.textContent))) {
      range.setStart(node, m.index); range.setEnd(node, m.index + m[0].length);
      const r = range.getBoundingClientRect();
      if (!r.width || r.top > hi || r.bottom < lo) continue;
      const s = cs.textTransform === 'uppercase' ? m[0].toUpperCase() : m[0];
      ops.push({ t: 'text', s, font, c: cs.color, ls: cs.letterSpacing, x: r.left + sx, y: r.top + sy, w: r.width, h: r.height, a: alpha, fixed });
    }
  }
  const PAINTS = ['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'opacity',
    'fill-opacity', 'stroke-opacity', 'display', 'visibility', 'font-family', 'font-size', 'font-weight', 'text-anchor', 'paint-order'];
  function svgImage(svg, w, h, colour, scale = SHARP, styled = false) {
    const copy = svg.cloneNode(true);
    if (styled) {
      const from = svg.querySelectorAll('*'), to = copy.querySelectorAll('*');
      if (from.length < 3000) from.forEach((el, i) => {
        const cs = getComputedStyle(el);
        for (const p of PAINTS) to[i].style.setProperty(p, cs.getPropertyValue(p));
      });
    }
    copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    if (!copy.getAttribute('viewBox')) copy.setAttribute('viewBox', `0 0 ${w} ${h}`);
    copy.setAttribute('width', Math.ceil(w * scale)); copy.setAttribute('height', Math.ceil(h * scale));
    copy.style.color = colour; copy.style.opacity = 1;
    const img = new Image();
    img.onload = () => { for (const s of stages) s.stale = true; wake(); };
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(copy));
    return img;
  }

  /* Replay only the strip behind one control. */
  function paint(ctx, left, top, w, h) {
    const own = getComputedStyle(document.body).backgroundColor, root = getComputedStyle(document.documentElement);
    ctx.fillStyle = visibleColour(own) ? own : visibleColour(root.backgroundColor) ? root.backgroundColor : (root.getPropertyValue('--bg').trim() || '#fff');
    ctx.fillRect(0, 0, w, h);
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    for (const o of ops) {
      const x = o.x - (o.fixed ? left - scrollX : left), y = o.y - (o.fixed ? top - scrollTopNow() - paintLead : top);
      if (x > w || y > h || x + o.w < 0 || y + o.h < 0) continue;
      ctx.globalAlpha = o.a;
      if (o.t === 'rect') { ctx.fillStyle = o.c; roundRect(ctx, x, y, o.w, o.h, o.r); ctx.fill(); }
      else if (o.t === 'text') {
        ctx.fillStyle = o.c; ctx.font = o.font;
        if ('letterSpacing' in ctx) ctx.letterSpacing = o.ls === 'normal' ? '0px' : o.ls;
        ctx.fillText(o.s, x, y + o.h / 2);
      } else if (o.img.complete && o.img.naturalWidth) ctx.drawImage(o.img, x, y, o.w, o.h);
    }
    ctx.globalAlpha = 1;
  }
  function roundRect(ctx, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /* ---------- 2. Optics ---------- */
  const VS = `#version 300 es
  void main(){ vec2 p = vec2((gl_VertexID<<1)&2, gl_VertexID&2); gl_Position = vec4(p*2.-1., 0, 1); }`;
  const FS = `#version 300 es
  precision highp float;
  uniform sampler2D uBack, uFront, uTint;   // page behind, labels, labels as seen through the loupe
  uniform vec2 uSize; uniform float uDpr, uMelt, uFrost, uDark, uLensA;
  uniform vec4 uShape[3]; uniform int uCount;   // centre x,y, half width, half height
  uniform vec4 uLens; uniform float uMag, uRadius, uWash, uShadow, uOnly;
  uniform sampler2D uBar; uniform int uBake;   // the frosted body, drawn only when it changes
  out vec4 o;

  float box(vec2 p, vec4 s, float r){
    r = min(r, min(s.z, s.w)); vec2 q = abs(p - s.xy) - s.zw + r;
    return length(max(q, 0.)) + min(max(q.x, q.y), 0.) - r;
  }
  float capsule(vec2 p, vec4 s){ return box(p, s, 1e4); }
  float smin(float a, float b, float k){   // smooth union: this is what makes shapes melt
    if (k <= 0.) return min(a, b);
    float h = clamp(.5 + .5*(b - a)/k, 0., 1.); return mix(b, a, h) - k*h*(1. - h);
  }
  float body(vec2 p){
    float d = 1e5;
    for (int i = 0; i < uCount; i++) d = smin(d, box(p, uShape[i], uRadius), uMelt);
    return d;
  }
  // Refraction through a rounded bevel: flat in the middle, steep at the rim.
  vec2 bend(float d, vec2 n, float bevel, float strength){
    float t = clamp(1. + d/bevel, 0., 1.);
    float slope = t / sqrt(max(1. - t*t*.96, .04));
    return -n * min(slope, 4.) * strength;
  }
  vec3 frost(vec2 p, float radius){
    float lod = log2(max(radius*uDpr*(radius > 6. ? .22 : .5), 1.));
    vec3 c = vec3(0); float w = 0.;
    int n = radius > 6. ? 64 : int(radius*.9 + 3.);   // a small blur needs few taps; only the big ones need 64
    for (int i = 0; i < 64; i++){
      if (i >= n) break;
      float f = sqrt((float(i) + .5)/float(n)), a = float(i)*2.39996;
      float g = 1. - f*.6;
      c += textureLod(uBack, (p + vec2(cos(a), sin(a))*f*radius)/uSize, lod).rgb * g; w += g;
    }
    return c/w;
  }
  // Light from the upper left: bright rim, faint opposite rim.
  float rim(float d, vec2 n){
    float edge = smoothstep(-1.8, -.2, d);
    vec2 L = normalize(vec2(-.55, -.83));
    return edge * (pow(max(dot(n, L), 0.), 2.) * .85 + pow(max(dot(n, -L), 0.), 3.) * .45 + .12);
  }
  // The body of the glass: boosted colour under a milky wash. The lens uses the same, so in and out of it match.
  vec3 milk(vec3 c){
    float l = dot(c, vec3(.2126, .7152, .0722));
    c = mix(vec3(l), c, 1.6);
    return mix(c, uDark > .5 ? vec3(.14,.155,.16) : vec3(.98), uWash > 0. ? uWash : uDark > .5 ? .52 : .46);
  }
  vec4 glass(vec2 p){
    float d = body(p);
    vec4 col = vec4(0);
    if (d < 1.){
      vec2 e = vec2(.75, 0);
      vec2 n = normalize(vec2(body(p+e.xy) - body(p-e.xy), body(p+e.yx) - body(p-e.yx)) + 1e-5);
      vec2 off = bend(d, n, 10., 3.4);
      vec3 c;
      c = frost(p + off, uFrost);
      if (dot(off, off) > .6){                   // each colour bends by a different amount
        c.r = frost(p + off*1.05, uFrost).r;
        c.b = frost(p + off*.95,  uFrost).b;
      }
      c = milk(c);
      c += rim(d, n) * (uDark > .5 ? .35 : .8);
      c += smoothstep(-9., 0., d) * .03;
      float aa = .6/uDpr;
      col = vec4(c, 1) * (1. - smoothstep(-aa, aa, d));
    }
    return col;
  }
  // Everything under the moving lens: frosted body plus the labels.
  vec4 scene(vec2 p, float tint){
    vec4 col = texture(uBar, vec2(p.x/uSize.x, 1. - p.y/uSize.y));
    if (uOnly < .5 && tint > 0.){                  // under the lens the glass is clear: the page itself, sharp
      vec3 pg = textureLod(uBack, p/uSize, 0.).rgb;
      pg = milk(pg);
      col = vec4(mix(col.rgb, pg, clamp(tint, 0., 1.) * .92), 1.);
    }
    vec4 f = mix(texture(uFront, p/uSize), texture(uTint, p/uSize), tint);   // premultiplied
    return f + col*(1. - f.a);
  }
  void main(){
    vec2 p = vec2(gl_FragCoord.x, uSize.y*uDpr - gl_FragCoord.y) / uDpr;
    if (uBake == 1){
      vec4 g = glass(p);
      float sd = body(p - vec2(0, 6));           // soft drop shadow
      float shadow = (1. - smoothstep(-6., 16., sd)) * (uDark > .5 ? .28 : .09) * uShadow;
      o = clamp(g + vec4(0,0,0,shadow) * (1. - g.a), 0., 1.);
      return;
    }
    vec4 col = uOnly > .5 ? vec4(0) : scene(p, 0.);
    if (uLensA > .001){
      float d = capsule(p, uLens);
      float ls = (1. - smoothstep(-5., 12., capsule(p - vec2(0, 5), uLens))) * .16 * uLensA;
      if (d > 0.) col = vec4(col.rgb*(1.-ls), col.a + ls*(1.-col.a));
      if (d < 1.){
        vec2 e = vec2(.75, 0);
        vec2 n = normalize(vec2(capsule(p+e.xy,uLens) - capsule(p-e.xy,uLens), capsule(p+e.yx,uLens) - capsule(p-e.yx,uLens)) + 1e-5);
        vec2 off = bend(d, n, min(uLens.z, uLens.w)*.3, 2.5) * uLensA;
        vec2 q = uLens.xy + (p - uLens.xy) * (1. - uMag*uLensA);   // slight magnification
        float k = clamp(uLensA, 0., 1.);
        vec4 g = scene(q + off, k);
        // chromatic aberration: seven wavelengths, so the fringe blends instead of banding
        float split = .15 * smoothstep(-9., -1., d);
        if (split > .004){
          vec3 sum = vec3(0), weight = vec3(0); float alpha = 0.;
          for (int i = 0; i < 7; i++){
            float t = float(i)/3. - 1.;
            vec3 w = clamp(1. - abs(vec3(t - .67, t, t + .67))*1.25, 0., 1.);
            vec4 c = scene(q + off*(1. + t*split), k);
            sum += c.rgb*w; weight += w; alpha += c.a/7.;
          }
          g = vec4(sum/weight, alpha);
        }
        g += vec4(1) * (rim(d, n)*.7 + .006) * uLensA;
        // a trace of colour in the rim reflection itself
        float band = smoothstep(-6., -1., d) * (1. - smoothstep(-1., 0., d));
        vec3 hue = .5 + .5*cos(6.2832*(vec3(0, .33, .67) + n.x*.7 + p.x*.006));
        g.rgb = mix(g.rgb, hue, band * .08 * abs(n.y) * uLensA);
        // faint dark outline just inside the highlight
        float line = smoothstep(-1.4, -.7, d) * (1. - smoothstep(-.7, 0., d));
        float shade = line * .16 * uLensA;
        g = vec4(g.rgb*(1. - shade), g.a + shade*(1. - g.a));
        g = clamp(g, 0., 1.);
        float aa = .6/uDpr;
        col = mix(col, uOnly > .5 ? g*clamp(uLensA, 0., 1.) : g, 1. - smoothstep(-aa, aa, d));
      }
    }
    o = clamp(col, 0., 1.);
  }`;

  /* ---------- 3. One canvas per control ---------- */
  function makeStage(host, draw, opts) {
    const canvas = document.createElement('canvas');
    canvas.className = 'lg-canvas';
    canvas.style.cssText = 'position:absolute;pointer-events:none;';
    canvas.setAttribute('aria-hidden', 'true');
    host.prepend(canvas);
    const back = document.createElement('canvas'), front = document.createElement('canvas');
    const bctx = back.getContext('2d'), fctx = front.getContext('2d');
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: false });
    const stage = { host, canvas, stale: true, ok: !!gl };
    if (!gl) { host.classList.add('lg-fallback'); canvas.remove(); return stage; }
    let prog, U = {}, tex, bar, fbo, baked = '';
    function init() {
      prog = gl.createProgram();
      for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]]) {
        const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error(gl.getShaderInfoLog(s));
        gl.attachShader(prog, s);
      }
      gl.linkProgram(prog); gl.useProgram(prog);
      for (const n of ['uBack','uFront','uTint','uSize','uDpr','uMelt','uFrost','uDark','uShape','uCount','uLens','uLensA','uMag','uBar','uBake','uRadius','uWash','uShadow','uOnly'])
        U[n] = gl.getUniformLocation(prog, n);
      tex = [0, 1, 2].map(i => {
        const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, i ? gl.LINEAR : gl.LINEAR_MIPMAP_LINEAR);
        return t;
      });
      gl.uniform1i(U.uBack, 0); gl.uniform1i(U.uFront, 1); gl.uniform1i(U.uTint, 2); gl.uniform1i(U.uBar, 3);
      bar = gl.createTexture(); gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, bar);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      fbo = gl.createFramebuffer(); baked = '';
    }
    canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); stage.onState && stage.onState(false); });
    canvas.addEventListener('webglcontextrestored', () => { init(); stage.stale = true; stage.onState && stage.onState(true); wake(); });
    init();
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { stage.ok = false; host.classList.add('lg-fallback'); canvas.remove(); return stage; }
    stage.off = opts.off;
    const dims = [];
    const upload = (i, c) => {
      gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, tex[i]);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      const dim = c.width + 'x' + c.height;
      if (dims[i] === dim) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, c);
      else { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c); dims[i] = dim; }
      if (i === 0) {
        const mips = opts.frost * DPR * .5 > 1;        // a sharp bar only ever reads the base level
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
        if (mips) gl.generateMipmap(gl.TEXTURE_2D);
      }
    };
    let lastBack = '', lastFront = '';
    stage.render = () => {
      const P = opts.pad, PR = opts.padRight || P, hw = host.offsetWidth, hh = host.offsetHeight;
      if (!hw || (opts.off && opts.off())) return false;
      const W = hw + P + PR, H = hh + P * 2;
      if (canvas.width !== Math.round(W * DPR) || canvas.height !== Math.round(H * DPR)) {
        for (const c of [canvas, back]) { c.width = Math.round(W * DPR); c.height = Math.round(H * DPR); }
        baked = '';
        Object.assign(canvas.style, { left: -P + 'px', top: -P + 'px', width: canvas.width / DPR + 'px', height: canvas.height / DPR + 'px' });
        stage.stale = true;
      }
      const f = draw.frame(hw, hh);          // shapes in host coordinates
      const r = host.getBoundingClientRect();
      dbg.barTop = r.top;
      const left = r.left + r.width / 2 - hw / 2 + scrollX - P, ps = pinShift(host), ld = fixedLead(host), top = r.top - ps + r.height / 2 - hh / 2 + scrollTopNow() + ld - P;
      dbg.useTop = top; dbg.ld = ld;
      // While the page is moving the strip behind the bar is read at a lower resolution (a third of the pixels to copy
      // and draw); it sharpens again the moment the page rests.
      const k = performance.now() - scrolledAt < 320 ? .75 : 1;
      const backKey = left.toFixed(1) + ',' + top.toFixed(1) + ',' + k;
      if (stage.stale || stage.moved || backKey !== lastBack) {
        baked = '';
        const bw = Math.round(canvas.width * k), bh = Math.round(canvas.height * k);
        if (back.width !== bw || back.height !== bh) { back.width = bw; back.height = bh; }
        bctx.setTransform(DPR * k, 0, 0, DPR * k, 0, 0); paintLead = ld; paint(bctx, left, top, W, H); paintLead = 0; upload(0, back);
        lastBack = backKey;
      }
      if (stage.stale || f.frontKey !== lastFront) {
        const layer = (unit, fn, k) => {
          front.width = Math.round(canvas.width * k / DPR); front.height = Math.round(canvas.height * k / DPR);
          fctx.setTransform(k, 0, 0, k, P * k, P * k); fn.call(draw, fctx, hw, hh); upload(unit, front);
        };
        layer(1, draw.front, DPR); layer(2, draw.tint || draw.front, SHARP);
        lastFront = f.frontKey;
      }
      stage.stale = stage.moved = false;
      const shapes = new Float32Array(12);
      f.shapes.forEach((s, i) => shapes.set([s[0] + P, s[1] + P, s[2], s[3]], i * 4));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(U.uSize, canvas.width / DPR, canvas.height / DPR);
      gl.uniform1f(U.uDpr, DPR);
      gl.uniform1f(U.uRadius, f.radius || 1e4); gl.uniform1f(U.uWash, f.wash || 0); gl.uniform1f(U.uShadow, 1);
      gl.uniform4fv(U.uShape, shapes);
      gl.uniform1i(U.uCount, f.shapes.length);
      gl.uniform1f(U.uMelt, f.melt || 0);
      gl.uniform1f(U.uFrost, opts.frost);
      gl.uniform1f(U.uDark, matchMedia('(prefers-color-scheme: dark)').matches ? 1 : 0);
      const l = f.lens || [0, 0, 1, 1, 0];
      gl.uniform4f(U.uLens, l[0] + P, l[1] + P, l[2], l[3]);
      gl.uniform1f(U.uLensA, l[4]);
      gl.uniform1f(U.uMag, f.mag || .12);
      gl.uniform1f(U.uOnly, opts.only ? 1 : 0);
      const bakeKey = [canvas.width, canvas.height, shapes.join(), f.radius, f.wash, (f.melt || 0).toFixed(2), matchMedia('(prefers-color-scheme: dark)').matches].join('|');
      if (bakeKey !== baked) {
        gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, bar);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, canvas.width, canvas.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, bar, 0);
        gl.bindTexture(gl.TEXTURE_2D, null);        // not readable while being drawn into
        gl.uniform1i(U.uBake, 1);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, bar);
        gl.uniform1i(U.uBake, 0);
        baked = bakeKey;
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return f.moving;
    };
    stages.add(stage);
    return stage;
  }

  /* ---------- 4. Motion ---------- */
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  function spring(v, k = 260, c = 22) {
    return {
      v, to: v, vel: 0,
      step(dt, k2 = k, c2 = c) {
        if (calm.matches) { this.v = this.to; this.vel = 0; return false; }
        for (let i = 0; i < 4; i++) {
          this.vel += (k2 * (this.to - this.v) - c2 * this.vel) * dt / 4;
          this.v += this.vel * dt / 4;
        }
        if (Math.abs(this.to - this.v) < .002 && Math.abs(this.vel) < .02) { this.v = this.to; this.vel = 0; return false; }
        return true;
      }
    };
  }
  // Animations move the page without changing it, so nothing else would say that the glass is out of date.
  function stirring() {                    // the glass that has something moving behind it
    if (!document.getAnimations) return null;
    const list = document.getAnimations();
    if (!list.length) return null;
    const near = [], hit = new Set();
    for (const s of stages) {
      if ((s.off && s.off()) || (s.when && !s.when())) continue;
      const r = s.host.getBoundingClientRect();
      if (r.width && r.bottom > 0 && r.top < innerHeight) near.push([s, r]);
    }
    if (!near.length) return null;
    for (const a of list) {
      if (a.playState !== 'running') continue;
      const e = a.effect, t = e && e.target;
      if (!t || !t.isConnected || t.closest(ignore + ', .lg-canvas')) continue;
      if (!isFinite(e.getComputedTiming().endTime)) continue;      // spinners and carets never finish
      const r = t.getBoundingClientRect();
      for (const [s, n] of near) if (r.left < n.right && r.right > n.left && r.top < n.bottom && r.bottom > n.top) hit.add(s);
    }
    return hit.size ? hit : null;
  }
  let last = 0, following = false, readCost = 0, beat = 0, lastTop = 0, scrolledAt = 0;
  function loop(now) {
    raf = 0;
    const w0 = performance.now(), dt = Math.min((now - last) / 1000 || .016, .032); last = now;
    const need = wanted();
    const outside = need && (!band || need.top + scrollTopNow() < band.top || need.bottom + scrollTopNow() > band.bottom);
    let flying = false;                      // reading the page costs frames, which a moving lens cannot spare
    for (const s of stages) if (s.busy && s.busy()) flying = true;
    const hit = held || flying || now < quietUntil ? null : stirring(), live = !!hit;
    // every frame while something behind is moving (every other one if reading is slow), and once more when it stops
    const keepUp = live ? readCost < 7 || (beat ^= 1) : following && !held;
    // while the page is pulled past its end, the strip simply slides over what was already read: reading again then would
    // bake the pull into the recorded positions and cancel the slide
    const rt = scrollTopReal();
    if (bounce.down && !realOut(rt) && now - fingerAt > 350) { bounce.down = false; bounce.pull = bounce.pullEnd = 0; }
    const stretched = rt < -.5 || bounce.over !== 0 || rt > document.documentElement.scrollHeight - innerHeight + .5;
    if (!held && !flying && !stretched && (keepUp || outside || (dirty && (now - touched > 120 || now - readAt > 600)))) {
      const t0 = performance.now();
      const only = live && !outside && !dirty;
      if (!only) colours.clear();
      record(); readAt = now; dbg.reads = (dbg.reads || 0) + 1;
      for (const s of stages) { if (!only) s.stale = true; else if (hit.has(s)) s.moved = true; }
      readCost = performance.now() - t0;
    } else if (dirty && !held && !later) later = setTimeout(() => { later = 0; wake(); }, 140);
    following = live;
    let moving = false;
    for (const s of stages) {
      if (s.surface && !s.host.isConnected) { stages.delete(s); continue; }
      if (s.tick) moving = s.tick(dt) || moving;
      const r = s.host.getBoundingClientRect();
      const ps = pinShift(s.host);
      if (r.bottom - ps > -60 && r.top - ps < innerHeight + 60) moving = s.render() || moving;
    }
    dbg.frames++; dbg.ft = dbg.ft * .9 + dt * 100; dbg.wk = dbg.wk * .9 + (performance.now() - w0) * .1; dbgShow();
    const springing = bandStep(dt), top = scrollTopNow();
    if (top !== lastTop) { lastTop = top; scrolledAt = now; }
    if (moving || following || flying || now - touched < 600 || now - scrolledAt < 360 || now - fingerAt < 1600 || springing || bounce.over || top < 0) wake();
  }
  function wake() { if (!raf) raf = requestAnimationFrame(loop); }
  function refresh() { dirty = true; touched = performance.now(); wake(); }
  const release = () => { if (held) { held = 0; wake(); } };
  let fingerAt = -9e9;
  for (const ev of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) addEventListener(ev, e => { fingerAt = performance.now(); bandTouch(e); wake(); }, { passive: true, capture: true });
  addEventListener('pointerup', release, true);
  addEventListener('pointercancel', release, true);
  addEventListener('scroll', e => { if (e.target === document) wake(); else refresh(); }, { passive: true, capture: true });
  addEventListener('resize', refresh);
  if (vv) { vv.addEventListener('scroll', wake, { passive: true }); vv.addEventListener('resize', refresh); }
  addEventListener('animationstart', wake, true);
  addEventListener('transitionrun', wake, true);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { colours.clear(); refresh(); });
  document.fonts && document.fonts.ready.then(refresh);

  const css = document.createElement('style');
  css.textContent = `
  .lg{position:relative;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent}
  .lg>button{position:absolute;margin:0;padding:0;border:0;background:transparent;color:transparent;font:inherit;border-radius:999px;cursor:pointer;touch-action:none}
  .lg>button:focus-visible{outline:2px solid #2140D9;outline-offset:2px}
  .lg.lg-fallback{background:rgba(128,128,128,.2);border-radius:999px}
  .lg.lg-fallback>button{color:inherit}
  .lg-on.lg-rel{position:relative!important}
  .lg-on{background:transparent!important;border-color:transparent!important;box-shadow:none!important;-webkit-backdrop-filter:none!important;backdrop-filter:none!important;overflow:visible!important;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
  .lg-on>button{position:relative;z-index:1;background:transparent!important;color:transparent!important;touch-action:none;-webkit-tap-highlight-color:transparent}
  .lg-on>button>*{opacity:0!important}
  .lg-on>.lg-canvas{z-index:0}
  .lg-on>button:focus-visible{outline:2px solid #2140D9;outline-offset:-2px}
  .lg-buddy{position:relative;z-index:1;background:transparent!important;border-color:transparent!important;box-shadow:none!important;-webkit-backdrop-filter:none!important;backdrop-filter:none!important;animation:lg-arrive .45s ease-out}
  @keyframes lg-arrive{0%,35%{opacity:0}100%{opacity:1}}
  .lg-glass{background:transparent!important;border-color:transparent!important;box-shadow:none!important;-webkit-backdrop-filter:none!important;backdrop-filter:none!important;isolation:isolate;overflow:visible!important}
  .lg-glass.lg-rel{position:relative}
  .lg-glass>.lg-surface{position:absolute;z-index:-1;pointer-events:none;max-width:none;max-height:none}
  .lg-press{transition:scale .45s cubic-bezier(.3,1.9,.45,1),transform .2s}
  .lg-press:active:not(:disabled){scale:1.17;transition-duration:.18s}
  @media (prefers-reduced-motion:reduce){.lg-press{transition:none}.lg-press:active:not(:disabled){scale:none}.lg-buddy{animation:none}}
  .lg-menu-wrap{position:fixed;inset:0;z-index:90;touch-action:none;-webkit-tap-highlight-color:transparent}
  .lg-menu{position:absolute;isolation:isolate;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
  .lg-menu>.lg-canvas{z-index:-1}
  .lg-menu-list{box-sizing:border-box;width:100%;overflow-y:auto;overscroll-behavior:contain;touch-action:pan-y;padding:8px;color:var(--ink,CanvasText);font-family:var(--font,-apple-system,sans-serif)}
  .lg-menu-list button{display:flex;align-items:center;gap:10px;box-sizing:border-box;width:100%;min-height:46px;margin:0;padding:8px 14px;border:0;border-radius:20px;background:transparent;color:inherit;font:inherit;font-size:16px;line-height:1.25;text-align:left;cursor:pointer}
  .lg-menu-list button:active,.lg-menu-list button:focus-visible{background:rgba(128,128,128,.18);outline:none}
  @media (hover:hover){.lg-menu-list button:hover{background:rgba(128,128,128,.13)}}
  .lg-menu-list button.lg-danger{color:var(--bad,#c0392b)}
  .lg-menu-l{flex:1;min-width:0}
  .lg-menu-v{font-size:12px;opacity:.55;text-align:right}
  .lg-menu-ck{color:var(--teal,currentColor);display:inline-flex}
  .lg-menu-sec{font-size:12px;opacity:.55;padding:10px 14px 4px;border-top:1px solid rgba(128,128,128,.22);margin-top:6px}
  .lg-menu-note{font-size:12px;opacity:.65;padding:6px 14px}
  .lg-menu-ghost{position:absolute;display:flex;align-items:center;justify-content:center;pointer-events:none;color:var(--ink,CanvasText)}
  .lg-lens{position:fixed;pointer-events:none;z-index:2147482000}
  .lg-lifting>button.active,.lg-lifting>button.on,.lg-lifting>button[aria-pressed=true]{background:transparent!important;box-shadow:none!important;border-color:transparent!important;color:inherit!important}
  input[type=range].lg-range.lg-range{-webkit-appearance:none;appearance:none;height:30px;margin-left:0;margin-right:0;padding:0;border:0;cursor:pointer;-webkit-tap-highlight-color:transparent;
    background:linear-gradient(to right,var(--teal,#0a7d74) calc(19px + (100% - 38px)*var(--lg-p,0)),rgba(128,128,128,.28) calc(19px + (100% - 38px)*var(--lg-p,0))) center/100% 6px no-repeat;border-radius:3px}
  input.lg-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:38px;height:24px;border-radius:12px;border:0;background:#fff;box-shadow:0 1px 5px rgba(0,0,0,.28),0 0 0 .5px rgba(0,0,0,.08)}
  input.lg-range::-moz-range-thumb{width:38px;height:24px;border-radius:12px;border:0;background:#fff;box-shadow:0 1px 5px rgba(0,0,0,.28)}
  input.lg-range::-moz-range-track{background:transparent}
  input.lg-range:disabled{cursor:default}
  input.lg-range.lg-lifting::-webkit-slider-thumb{background:transparent;box-shadow:none}
  input.lg-range.lg-lifting::-moz-range-thumb{background:transparent;box-shadow:none}
  .lg-built{display:flex;padding:3px}.lg-built>button{flex:1 1 0;border:0;border-radius:999px;font:inherit}`;
  document.head.append(css);

  const ink = (name, fallback) => {
    if (!colours.has(name)) colours.set(name, getComputedStyle(document.documentElement).getPropertyValue(name).trim());
    return colours.get(name) || fallback;
  };
  const label = (ctx, s, x, y, size, colour, weight = 500) => {
    ctx.fillStyle = colour; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = `${weight} ${size}px ${ink('--font', '-apple-system, sans-serif')}`;
    ctx.fillText(s, x, y);
  };
  const button = (host, text, onClick) => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = text;
    if (onClick) b.addEventListener('click', onClick);
    host.append(b); return b;
  };

  /* ---------- 5. Components ---------- */
  function tabBar(nav, { items, index = 0, onChange, activeVar = '--teal', loupeVar = activeVar,
    labelVar = '--font', labelSize = 9.5, labelWeight = 600, tracking = 0, labelCase = 'upper', offQuery, buddy } = {}) {
    if (items) {                                   // build the buttons when the page has none
      nav.classList.add('lg-built');
      items.forEach((it, i) => {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'tab' + (i === index ? ' active' : '');
        b.innerHTML = (it.icon || '') + '<span class="tab-label"></span>';
        b.querySelector('.tab-label').textContent = it.label;
        b.addEventListener('click', () => { buttons.forEach(x => x.classList.toggle('active', x === b)); onChange && onChange(i); });
        nav.append(b);
      });
    }
    const buttons = [...nav.querySelectorAll(':scope > button')];
    for (const b of buttons) {                     // a label written as bare text gets a box that can be measured
      if (b.querySelector('.tab-label')) continue;
      for (const n of [...b.childNodes]) {
        if (n.nodeType !== 3 || !n.textContent.trim()) continue;
        const span = document.createElement('span'); span.className = 'tab-label'; span.textContent = n.textContent.trim();
        n.replaceWith(span);
      }
    }
    const worded = t => labelCase === 'upper' ? t.toUpperCase() : t;
    const off = offQuery ? matchMedia(offQuery) : null;
    const activeIndex = () => buttons.findIndex(b => b.matches('.active, .on, [aria-current]:not([aria-current="false"])'));
    let selected = activeIndex();                  // -1 when no tab is current
    const pos = spring(Math.max(0, selected), 230, 21), lift = spring(0, 300, 21);
    const squash = spring(0, 420, 18);            // loosely damped, so the loupe wobbles on arrival
    const swell = spring(0, 380, 23);             // the whole bar grows a little under a finger
    let size = 1, pending = null;
    let dragging = false, moved = false, downX = 0, version = 0, resting = true;
    const icons = new Map();
    const mate = buddy ? document.querySelector(buddy) : null;
    const shown = () => !!mate && mate.style.display !== 'none' && mate.offsetWidth > 0;
    const split = spring(0, 190, 21);
    let fullW = 0, partW = 0, mateX = 0, mateR = 27;

    let vertical = false;                          // a side rail: items stacked, the lens runs up and down
    const iconOf = (i, colour) => {
      const svg = buttons[i].querySelector(':scope > svg');
      if (!svg) return null;
      const key = i + colour;
      if (!icons.has(key)) icons.set(key, svgImage(svg, 20, 20, colour));
      return icons.get(key);
    };
    const cells = () => buttons.map(b => ({
      x: b.offsetLeft + b.offsetWidth / 2, w: b.offsetWidth, y: b.offsetTop + b.offsetHeight / 2, h: b.offsetHeight,
      text: (b.querySelector('.tab-label') || {}).offsetWidth || 0
    }));
    const at = i => {                              // geometry part way between two items
      const c = cells(), a = Math.max(0, Math.min(c.length - 1, Math.floor(i))), b = Math.min(c.length - 1, a + 1), t = i - a;
      const mix = k => c[a][k] + (c[b][k] - c[a][k]) * t;
      return { x: mix('x'), y: mix('y'), w: mix('w'), h: mix('h'), text: mix('text') };
    };
    const drawItems = (ctx, h, colourOf, badgeY = 5) => {
      const c = cells(), font = ink(labelVar, '-apple-system, sans-serif');
      buttons.forEach((b, i) => {
        const colour = colourOf(i), x = c[i].x, mid = vertical ? c[i].y : h / 2;
        const name = b.querySelector('.tab-label'), showName = name && name.offsetWidth > 0;
        if (showName && vertical && getComputedStyle(b).flexDirection === 'row') {   // icon and words side by side
          const n = nav.getBoundingClientRect(), svg = b.querySelector(':scope > svg'), img = iconOf(i, colour);
          if (svg && img && img.complete && img.naturalWidth) {
            const q = svg.getBoundingClientRect();
            ctx.drawImage(img, q.left - n.left, q.top - n.top, q.width, q.height);
          }
          const q = name.getBoundingClientRect(), cs = getComputedStyle(name);
          ctx.fillStyle = colour; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
          ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
          ctx.fillText(cs.textTransform === 'uppercase' ? name.textContent.trim().toUpperCase() : name.textContent.trim(), q.left - n.left, q.top - n.top + q.height / 2);
          return;
        }
        const icon = iconOf(i, colour), iy = showName ? mid - 18 : mid - 10;
        if (icon && icon.complete && icon.naturalWidth) ctx.drawImage(icon, x - 10, iy, 20, 20);
        if (showName) {
          ctx.fillStyle = colour; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.font = `${labelWeight} ${labelSize}px ${font}`;
          if ('letterSpacing' in ctx) ctx.letterSpacing = tracking * labelSize + 'px';
          ctx.fillText(worded(name.textContent.trim()), x + tracking * labelSize / 2, icon ? mid + 12 : mid);
          if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
        }
        const badge = b.querySelector('.badge');
        if (badge && getComputedStyle(badge).display !== 'none') {
          const cs = getComputedStyle(badge), n = badge.textContent.trim();
          ctx.font = `600 9.5px ${font}`;
          const bw = Math.max(16, ctx.measureText(n).width + 9), bx = vertical ? Math.min(x + 4, x + 24 - bw) : x + 6;
          const by = vertical ? mid - c[i].h / 2 + badgeY - 3 : badgeY;
          ctx.fillStyle = cs.backgroundColor; roundRect(ctx, bx, by, bw, 16, 8); ctx.fill();
          ctx.fillStyle = cs.color; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(n, bx + bw / 2, by + 8.5);
        }
      });
    };

    const stage = makeStage(nav, {
      frame(w, h) {
        const here = at(pos.v), a = Math.max(0, Math.min(1, lift.v));
        const q = Math.max(-.35, Math.min(1.15, squash.v));   // + wide and flat, - tall and narrow
        const grow = Math.max(0, Math.min(1.18, lift.v));      // lets the loupe overshoot as it lifts
        const key = () => [version, vertical, resting ? selected + '/' + pos.v.toFixed(3) : 'lifted', w, h,
          ink('--ink-soft', ''), ink(activeVar, ''), ink(loupeVar, '')].join('|');
        if (vertical) {                            // the same lens, turned: tall and narrow while it travels
          resting = a < .5;
          const halfH = here.h / 2 + (here.h * .12) * grow + 12 * q, halfW = w / 2 - 6 + 12 * grow - 7 * q;
          const y = Math.max(halfH - 6, Math.min(h - halfH + 6, here.y));
          return { shapes: [[w / 2, h / 2, w / 2, h / 2]], radius: 24, wash: .7, lens: [w / 2, y, halfW, halfH, a], mag: .1, frontKey: key() };
        }
        const rest = here.w / 2;
        const full = Math.max(here.w * .76, here.text / 2 + 28);
        const half = rest + (full - rest) * grow + 20 * q;
        const x = Math.max(half - 8, Math.min(w - half + 8, here.x));
        resting = a < .5;
        let shapes = [[w / 2, h / 2, w / 2, h / 2]], melt = 0;
        if (mate && !vertical) {                     // two shapes while the back button is out or on its way
          if (shown()) {
            const m = mate.getBoundingClientRect(), n = nav.getBoundingClientRect();
            mateX = (m.left + m.width / 2 - n.left - n.width / 2) / size + w / 2; mateR = mate.offsetWidth / 2; partW = w;
          } else fullW = w;
          const t = split.v;
          if (partW && Math.abs(t) > .002) {
            const whole = fullW || partW + mateR * 2 + 8;
            const right = whole + (partW - whole) * t;
            const cx = right - mateR + (mateX - (right - mateR)) * t;
            shapes = [[right / 2, h / 2, right / 2, h / 2], [cx, h / 2, mateR, mateR]];
            melt = 34 * Math.max(0, Math.sin(Math.PI * Math.max(0, Math.min(1, t))));
          }
        }
        return {
          shapes, melt, wash: .7,
          lens: [grow > .02 ? x : here.x, h / 2, half, h / 2 - 4 + 10 * grow - 11 * q, a],
          mag: .1,
          frontKey: key()
        };
      },
      front(ctx, w, h) {
        if (resting && selected >= 0) {            // selection pill
          const here = at(pos.v);
          ctx.fillStyle = 'rgba(128,128,128,.17)';
          if (vertical) roundRect(ctx, 5, here.y - here.h / 2, w - 10, here.h, 18);
          else roundRect(ctx, here.x - here.w / 2, 4, here.w, h - 8, h);
          ctx.fill();
        }
        drawItems(ctx, h, i => i === selected && resting ? ink(activeVar, '#306F75') : ink('--ink-soft', '#6f6f6c'));
      },
      tint(ctx, w, h) { drawItems(ctx, h, () => ink(loupeVar, '#306F75'), 9); }   // badge kept clear of the bending rim
    }, { pad: 40, padRight: buddy ? 96 : 40, frost: .1, off: () => off && off.matches });
    if (!stage.ok) { nav.classList.remove('lg-fallback'); return stage; }   // no WebGL2: the page's own bar stays
    ownStyle.add(nav); mate && ownStyle.add(mate);

    const changed = () => { version++; stage.stale = true; wake(); };
    const relabel = () => { version++; wake(); };   // only the labels or the choice: the glass body stays as it is
    const weigh = () => buttons.forEach(b => {     // item widths follow their text
      const name = b.querySelector('.tab-label');
      b.style.flex = vertical || (off && off.matches) ? '' : `${Math.max(name ? name.offsetWidth : 0, 22) + 30} 1 0px`;
    });
    let lost = false;
    const mode = () => {
      const on = !lost && !(off && off.matches);
      vertical = getComputedStyle(nav).flexDirection === 'column';
      nav.classList.remove('lg-on', 'lg-rel');
      if (on && getComputedStyle(nav).position === 'static') nav.classList.add('lg-rel');
      nav.classList.toggle('lg-on', on);
      stage.canvas.style.display = on ? '' : 'none';
      mate && mate.classList.toggle('lg-buddy', on && !vertical);
      weigh(); changed();
    };
    stage.onState = ok => { lost = !ok; mode(); };
    off && off.addEventListener('change', mode);
    new ResizeObserver(mode).observe(nav);
    addEventListener('resize', mode);
    document.fonts && document.fonts.ready.then(mode);
    new MutationObserver(list => {
      // our own changes (canvas, lg-on, button widths) must not count
      if (!list.some(m => m.target !== stage.canvas && !(m.type === 'attributes' && m.attributeName === 'style' && (m.target === nav || m.target.parentNode === nav)))) return;
      weigh();
      vertical = getComputedStyle(nav).flexDirection === 'column';
      const now = activeIndex();
      if (!dragging && !pending && now !== selected) { selected = now; if (now >= 0) pos.to = now; }
      relabel();
    }).observe(nav, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'aria-current'] });
    mode();
    if (mate) {
      split.v = split.to = shown() ? 1 : 0;
      new MutationObserver(() => { const next = shown() ? 1 : 0; if (next === split.to) return; split.to = next; if (calm.matches) split.v = split.to; changed(); })
        .observe(mate, { attributes: true, attributeFilter: ['style'] });
    }

    const along = e => vertical ? e.clientY : e.clientX;
    const indexAt = e => {
      const c = cells(), k = vertical ? 'y' : 'x', r = nav.getBoundingClientRect();
      const x = along(e) - (vertical ? r.top + r.height / 2 - nav.offsetHeight / 2 : r.left + r.width / 2 - nav.offsetWidth / 2);
      if (x <= c[0][k]) return 0;
      for (let i = 1; i < c.length; i++) if (x <= c[i][k]) return i - 1 + (x - c[i - 1][k]) / (c[i][k] - c[i - 1][k]);
      return c.length - 1;
    };
    const active = () => nav.classList.contains('lg-on');
    // A finger or mouse is handled here; the matching native click would run the tab twice, so it is dropped.
    nav.addEventListener('click', e => { if (active() && e.isTrusted && e.detail > 0) { e.stopPropagation(); e.preventDefault(); } }, true);
    nav.addEventListener('pointerdown', e => {
      if (!active() || e.button) return;
      held = 1; dragging = true; moved = false; downX = along(e); nav.setPointerCapture(e.pointerId);
      clearTimeout(pending && pending.timer); pending = null;   // a new press replaces a tab not yet opened
      swell.to = vertical || calm.matches ? 0 : 1;
      const i = Math.round(indexAt(e));
      if (selected < 0) { pos.v = pos.to = i; }
      pos.to = i; selected = i; lift.to = 1; relabel();
    });
    nav.addEventListener('pointermove', e => {
      if (!dragging) return;
      if (Math.abs(along(e) - downX) > 4) moved = true;
      if (moved) { pos.to = indexAt(e); selected = Math.round(pos.to); wake(); }
    });
    const end = e => {
      if (!dragging) return;
      dragging = false;
      const cancelled = e.type === 'pointercancel';
      const i = cancelled ? activeIndex() : Math.round(indexAt(e));
      selected = i; if (i >= 0) pos.to = i;
      setTimeout(() => { if (!dragging) { lift.to = 0; swell.to = 0; wake(); } }, calm.matches ? 0 : 160);
      if (!cancelled) {
        // Opening a page stalls drawing, so it waits (a fifth of a second at most) for the loupe to get there.
        pending = { i, timer: setTimeout(open, calm.matches ? 0 : 200) };
      }
      relabel();
    };
    function open() {
      if (!pending) return;
      const { i, timer } = pending; clearTimeout(timer); pending = null;
      quietUntil = performance.now() + 900;
      clearTimeout(settle); settle = setTimeout(refresh, 920);
      buttons[i].click();                          // runs the page's own handler
    }
    stage.busy = () => dragging || !!pending || lift.v > .05 || Math.abs(pos.to - pos.v) > .02;
    nav.addEventListener('pointerup', end);
    nav.addEventListener('pointercancel', end);
    stage.tick = dt => {
      const a = dragging && moved ? pos.step(dt, 1600, 76) : pos.step(dt), b = lift.step(dt);
      // deform with speed, and a little whenever it sits between two items
      const between = Math.abs(Math.sin(Math.PI * pos.v));
      squash.to = calm.matches ? 0 : Math.min(1, Math.max(Math.abs(pos.vel) / 8, .4 * between)) * Math.max(0, Math.min(1, lift.v));
      const c = squash.step(dt), d = split.step(dt), f = swell.step(dt);
      const next = 1 + .05 * swell.v;
      if (next !== size) {
        size = next;
        const plain = size === 1;
        nav.style.scale = plain ? '' : size.toFixed(4);
        if (mate) {                               // the back button is part of the same piece of glass
          mate.style.scale = plain ? '' : size.toFixed(4);
          mate.style.translate = plain ? '' : ((mateX - nav.offsetWidth / 2) * (size - 1)).toFixed(2) + 'px 0';
        }
      }
      if (pending && !calm.matches && Math.abs(pos.to - pos.v) < .08) setTimeout(open, 0);
      return a || b || c || d || f;
    };
    wake();
    return stage;
  }

  /* ---------- 6. Glass behind the page's own buttons and bars ---------- */
  // All of them share one WebGL context (a phone allows only a handful) and copy the result to a plain canvas each.
  function surfaces({ buttons = '', bars = '', wideButtons = '', wideBars = '', wideQuery = '(min-width: 860px)', off: offQuery } = {}) {
    const off = offQuery ? matchMedia(offQuery) : null, dark = matchMedia('(prefers-color-scheme: dark)');
    const glc = document.createElement('canvas'), back = document.createElement('canvas'), bctx = back.getContext('2d');
    const gl = glc.getContext('webgl2', { premultipliedAlpha: true, antialias: false });
    if (!gl) return false;
    let U = {}, tex, ok = false, lost = false;
    const PAD = 24, made = new WeakMap(), join = (...l) => l.filter(Boolean).join(',');
    const all = join(buttons, bars, wideButtons, wideBars), anyBar = join(bars, wideBars), wideOnly = join(wideButtons, wideBars);
    const wide = matchMedia(wideQuery);
    function init() {
      const prog = gl.createProgram();
      for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]]) {
        const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh); gl.attachShader(prog, sh);
      }
      gl.linkProgram(prog);
      ok = gl.getProgramParameter(prog, gl.LINK_STATUS);
      if (!ok) return;
      gl.useProgram(prog);
      for (const n of ['uBack','uFront','uTint','uBar','uSize','uDpr','uMelt','uFrost','uDark','uShape','uCount','uLensA','uBake','uRadius','uWash','uShadow'])
        U[n] = gl.getUniformLocation(prog, n);
      tex = [0, 1].map(i => {
        const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, i ? gl.NEAREST : gl.LINEAR_MIPMAP_LINEAR);
        if (i) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        return t;
      });
      gl.uniform1i(U.uBack, 0); gl.uniform1i(U.uFront, 1); gl.uniform1i(U.uTint, 1); gl.uniform1i(U.uBar, 1);
      gl.uniform1i(U.uBake, 1); gl.uniform1i(U.uCount, 1); gl.uniform1f(U.uMelt, 0); gl.uniform1f(U.uLensA, 0);
    }
    init();
    if (!ok) return false;

    const live = () => !lost && !(off && off.matches);
    const lit = st => live() && (!st.wide || wide.matches);
    function dress(st) {
      const on = lit(st);
      st.host.classList.toggle('lg-glass', on);
      st.host.classList.toggle('lg-press', on && st.press);
      st.canvas.style.display = on ? '' : 'none';
      st.stale = true;
    }
    function attach(el) {
      let st = made.get(el);
      if (!st) {
        const canvas = document.createElement('canvas');
        canvas.className = 'lg-surface'; canvas.setAttribute('aria-hidden', 'true');
        const ctx = canvas.getContext('2d'), bar = !!anyBar && el.matches(anyBar);
        if (getComputedStyle(el).position === 'static') el.classList.add('lg-rel');
        let last = '';
        st = { host: el, canvas, surface: true, stale: true, press: !bar, wide: !!wideOnly && el.matches(wideOnly) };
        st.off = () => !lit(st);
        st.when = () => getComputedStyle(el).opacity !== '0' || el.getAnimations().length > 0;
        st.render = () => {
          if (!lit(st) || !el.offsetWidth || !st.when()) return false;
          const hw = el.offsetWidth, hh = el.offsetHeight, W = hw + PAD * 2, H = hh + PAD * 2;
          const r = el.getBoundingClientRect();                       // centred, so a pressed (scaled) button lines up
          const left = r.left + r.width / 2 - hw / 2 + scrollX - PAD, ps = pinShift(el), ld = fixedLead(el), top = r.top - ps + r.height / 2 - hh / 2 + scrollTopNow() + ld - PAD;
          const key = [left.toFixed(1), top.toFixed(1), hw, hh, dark.matches].join();
          const moved = key !== last;
          if (!moved && !st.stale) return false;
          const w = Math.round(W * DPR), h = Math.round(H * DPR);
          if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w; canvas.height = h;
            Object.assign(canvas.style, { left: -PAD + 'px', top: -PAD + 'px', width: w / DPR + 'px', height: h / DPR + 'px' });
          }
          if (back.width !== w || back.height !== h) { back.width = w; back.height = h; }
          bctx.setTransform(DPR, 0, 0, DPR, 0, 0); paintLead = ld; paint(bctx, left, top, W, H); paintLead = 0;
          if (glc.width < w || glc.height < h) { glc.width = Math.max(glc.width, w); glc.height = Math.max(glc.height, h); }
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex[0]);
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, back);
          gl.generateMipmap(gl.TEXTURE_2D);
          gl.viewport(0, 0, w, h);
          gl.uniform2f(U.uSize, w / DPR, h / DPR); gl.uniform1f(U.uDpr, DPR);
          gl.uniform4fv(U.uShape, new Float32Array([PAD + hw / 2, PAD + hh / 2, hw / 2, hh / 2, 0, 0, 0, 0, 0, 0, 0, 0]));
          gl.uniform1f(U.uRadius, bar ? Math.max(22, parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0) : 1e4);
          gl.uniform1f(U.uWash, bar ? (dark.matches ? .72 : .68) : 0);   // bars carry small text, so they are milkier
          gl.uniform1f(U.uFrost, 9); gl.uniform1f(U.uDark, dark.matches ? 1 : 0); gl.uniform1f(U.uShadow, .55);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          ctx.clearRect(0, 0, w, h);
          ctx.drawImage(glc, 0, glc.height - h, w, h, 0, 0, w, h);
          last = key; st.stale = false;
          return moved;
        };
        made.set(el, st);
        dress(st);
      }
      if (st.canvas.parentNode !== el) el.prepend(st.canvas);     // re-added after the page rewrote the element
      if (lit(st) && !el.classList.contains('lg-glass')) dress(st); // or reset its classes
      if (!stages.has(st)) { st.stale = true; stages.add(st); }
    }
    const scan = () => { document.querySelectorAll(all).forEach(attach); wake(); };
    const redo = () => { document.querySelectorAll(all).forEach(el => made.get(el) && dress(made.get(el))); refresh(); };
    glc.addEventListener('webglcontextlost', e => { e.preventDefault(); lost = true; redo(); });
    glc.addEventListener('webglcontextrestored', () => { init(); lost = false; redo(); });
    off && off.addEventListener('change', redo);
    wide.addEventListener('change', redo);
    new MutationObserver(scan).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    scan();
    return true;
  }

  const ease = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

  function splitButton(host, { label: closed, left, right }) {
    host.classList.add('lg');
    const open = spring(0, 90, 14);
    let isOpen = false;
    const geometry = (w, h) => {
      const t = open.v, half = (w - 18) / 4;
      const mainHalf = Math.min(w / 2, 76);
      const squeeze = 16 * Math.sin(Math.PI * Math.max(0, Math.min(1, t)));
      const hw = mainHalf + (half - mainHalf) * t - squeeze;   // one pill becomes two
      const gap = (half + 9) * t;
      return { t, hw, l: w / 2 - gap, r: w / 2 + gap, h };
    };
    const stage = makeStage(host, {
      frame(w, h) {
        const g = geometry(w, h);
        return {
          shapes: [[g.l, h / 2, g.hw, h / 2], [g.r, h / 2, g.hw, h / 2]],
          melt: 42 * Math.min(1, Math.max(0, g.t) * 4) * (1 - ease(.72, .98, g.t)),
          frontKey: g.t.toFixed(3) + ink('--ink', '#141414')
        };
      },
      front(ctx, w, h) {
        const g = geometry(w, h), c = ink('--ink', '#141414'), t = Math.max(0, Math.min(1, g.t));
        ctx.globalAlpha = Math.max(0, 1 - t * 2.5); label(ctx, closed, w / 2, h / 2, 15, c, 600);
        ctx.globalAlpha = Math.max(0, (t - .55) / .45);
        label(ctx, left.label, g.l, h / 2, 15, c, 600); label(ctx, right.label, g.r, h / 2, 15, c, 600);
        ctx.globalAlpha = 1;
      }
    }, { pad: 28, frost: 9 });
    const set = v => {
      isOpen = v; open.to = v ? 1 : 0;
      main.hidden = v; a.hidden = b.hidden = !v;
      wake();
    };
    const main = button(host, closed, () => { set(true); a.focus({ preventScroll: true }); });
    const a = button(host, left.label, () => { left.onClick && left.onClick(); set(false); });
    const b = button(host, right.label, () => { right.onClick && right.onClick(); set(false); });
    Object.assign(main.style, { top: 0, bottom: 0, left: 'calc(50% - 76px)', width: '152px' });
    Object.assign(a.style, { top: 0, bottom: 0, left: 0, width: 'calc(50% - 9px)' });
    Object.assign(b.style, { top: 0, bottom: 0, right: 0, width: 'calc(50% - 9px)' });
    set(false);
    host.addEventListener('keydown', e => { if (e.key === 'Escape' && isOpen) set(false); });
    stage.tick = dt => open.step(dt);
    return stage;
  }

  function slider(host, { min = 0, max = 100, value = 50, step = 1, onInput, name = 'Slider' }) {
    host.classList.add('lg');
    const pos = spring((value - min) / (max - min), 420, 30), lift = spring(0, 300, 20);
    let down = false, current = value;
    const KW = 19, KH = 13;                       // resting knob half size
    const stage = makeStage(host, {
      frame(w, h) {
        const a = Math.max(0, Math.min(1.15, lift.v));
        const x = KW + (w - KW * 2) * pos.v;
        const stretch = Math.min(Math.abs(pos.vel) * 5, 9);
        return {
          shapes: [],
          lens: [x, h / 2, KW + 11 * a + stretch, KH + 7 * a - stretch * .25, Math.min(1, a)],
          frontKey: pos.v.toFixed(4) + '|' + a.toFixed(2)
        };
      },
      front(ctx, w, h) {
        const x = KW + (w - KW * 2) * pos.v, a = Math.max(0, Math.min(1, lift.v));
        ctx.fillStyle = 'rgba(128,128,128,.32)'; roundRect(ctx, 2, h / 2 - 3, w - 4, 6, 3); ctx.fill();
        ctx.fillStyle = ink('--teal', '#306F75'); roundRect(ctx, 2, h / 2 - 3, x - 2, 6, 3); ctx.fill();
        if (a < 1) {                              // solid white knob fades into glass
          ctx.globalAlpha = 1 - a; ctx.fillStyle = '#fff';
          ctx.shadowColor = 'rgba(0,0,0,.28)'; ctx.shadowBlur = 8 * DPR; ctx.shadowOffsetY = 2 * DPR;
          roundRect(ctx, x - KW, h / 2 - KH, KW * 2, KH * 2, KH); ctx.fill();
          ctx.shadowColor = 'transparent'; ctx.globalAlpha = 1;
        }
      }
    }, { pad: 24, frost: 1 });

    const input = document.createElement('input');   // keyboard and screen reader access
    Object.assign(input, { type: 'range', min, max, step, value });
    input.setAttribute('aria-label', name);
    input.style.cssText = 'position:absolute;inset:0;width:100%;margin:0;opacity:0;pointer-events:none';
    host.append(input);
    const set = v => {
      v = Math.round((v - min) / step) * step + min;
      v = Math.max(min, Math.min(max, v));
      current = v; input.value = v; pos.to = (v - min) / (max - min);
      onInput && onInput(v); wake();
    };
    input.addEventListener('input', () => set(+input.value));
    const fromPointer = e => {
      const r = host.getBoundingClientRect();
      set(min + (e.clientX - r.left - KW) / (r.width - KW * 2) * (max - min));
    };
    host.addEventListener('pointerdown', e => { held = 1; down = true; host.setPointerCapture(e.pointerId); lift.to = 1; fromPointer(e); });
    host.addEventListener('pointermove', e => { if (down) fromPointer(e); });
    const end = () => { down = false; lift.to = 0; wake(); };
    host.addEventListener('pointerup', end);
    host.addEventListener('pointercancel', end);
    stage.tick = dt => { const a = pos.step(dt), b = lift.step(dt); return a || b; };
    onInput && onInput(current);
    wake();
    return stage;
  }

  let observer;
  /* ---------- 7. A button that turns into a menu ---------- */
  let pop = null;
  const TICK = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  function makeMenu() {
    const wrap = document.createElement('div'); wrap.className = 'lg-menu-wrap';
    wrap.setAttribute('data-lg-ignore', ''); wrap.style.display = 'none';
    const host = document.createElement('div'); host.className = 'lg-menu';
    const list = document.createElement('div'); list.className = 'lg-menu-list'; list.setAttribute('role', 'menu');
    const ghost = document.createElement('div'); ghost.className = 'lg-menu-ghost'; ghost.setAttribute('aria-hidden', 'true');
    host.append(list, ghost); wrap.append(host); document.body.append(wrap);
    // width and height run on their own springs, so the shape stretches on the way
    const across = spring(0, 330, 27), down = spring(0, 250, 24);
    const m = { wrap, host, list, ghost, open: false, shown: false };
    let W = 0, H = 0, from = 0, tall = 0, fromRight = false;
    const clamp = v => Math.max(0, Math.min(1, v));
    function shape() {
      const tx = Math.max(-.02, across.v), ty = Math.max(-.02, down.v);
      const w = from + (W - from) * tx, h = tall + (H - tall) * ty;
      const radius = tall / 2 + (28 - tall / 2) * clamp(ty);
      return { w, h, radius, cx: fromRight ? W - w / 2 : w / 2, t: ty };
    }
    function pose() {                                  // the words follow the shape
      const g = shape(), seen = clamp((g.t - .4) / .5);
      const cut = Math.max(0, W - g.w), low = Math.max(0, H - g.h);
      list.style.clipPath = `inset(0 ${fromRight ? 0 : cut}px ${low}px ${fromRight ? cut : 0}px round ${g.radius}px)`;
      list.style.opacity = seen;
      list.style.transform = `scale(${.92 + .08 * clamp(g.t)})`;
      ghost.style.opacity = 1 - clamp(g.t * 3);
      wrap.style.background = `rgba(0,0,0,${(.07 * clamp(g.t)).toFixed(3)})`;
    }
    const stage = makeStage(host, {
      frame() {
        const g = shape();
        return { shapes: [[g.cx, g.h / 2, g.w / 2, g.h / 2]], radius: g.radius, wash: matchMedia('(prefers-color-scheme: dark)').matches ? .7 : .76, frontKey: 'menu' + W + 'x' + H };
      },
      front() {}
    }, { pad: 40, frost: 15 });
    if (!stage.ok) { wrap.remove(); return null; }
    m.stage = stage;
    function finish() {
      m.shown = false; wrap.style.display = 'none';
      if (m.anchor) m.anchor.style.opacity = m.was;
      m.anchor = null; refresh();
    }
    stage.tick = dt => {
      if (!m.shown) return false;
      const a = across.step(dt), b = down.step(dt);
      pose();
      if (!m.open && Math.abs(down.v) < .03 && Math.abs(across.v) < .05) { finish(); return false; }
      return a || b;
    };
    m.close = (now) => {
      if (!m.shown) return;
      m.open = false; across.to = down.to = 0; wrap.style.pointerEvents = 'none';
      document.removeEventListener('keydown', onKey, true);
      if (m.keyboard && m.anchor) m.anchor.focus({ preventScroll: true });
      if (now || calm.matches) { across.v = down.v = 0; finish(); } else wake();
    };
    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); m.close(); return; }
      if (e.key === 'Tab') { m.close(); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const all = [...list.querySelectorAll('button')], i = all.indexOf(document.activeElement);
      e.preventDefault(); e.stopPropagation();
      all[(i + (e.key === 'ArrowDown' ? 1 : i < 0 ? 0 : -1) + all.length) % all.length].focus();
    }
    m.show = (anchor, { label: name = 'Menu', items }, keyboard) => {
      m.close(true);
      list.textContent = ''; list.setAttribute('aria-label', name);
      for (const it of items) {
        if (it.note || it.section) {
          const d = document.createElement('div'); d.className = it.note ? 'lg-menu-note' : 'lg-menu-sec'; d.textContent = it.note || it.section; list.append(d); continue;
        }
        const b = button(list, '', () => { m.close(); if (it.action) setTimeout(it.action, 30); });
        b.setAttribute('role', it.checked === undefined ? 'menuitem' : 'menuitemcheckbox');
        if (it.checked !== undefined) b.setAttribute('aria-checked', !!it.checked);
        if (it.danger) b.className = 'lg-danger';
        const l = document.createElement('span'); l.className = 'lg-menu-l'; l.textContent = it.label; b.append(l);
        if (it.value) { const v = document.createElement('span'); v.className = 'lg-menu-v'; v.textContent = it.value; b.append(v); }
        if (it.checked) { const c = document.createElement('span'); c.className = 'lg-menu-ck'; c.innerHTML = TICK; b.append(c); }
      }
      const r = anchor.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = innerHeight;
      from = anchor.offsetWidth; tall = anchor.offsetHeight;
      const left = r.left + r.width / 2 - from / 2, top = r.top + r.height / 2 - tall / 2;   // where it sits when not pressed
      fromRight = left + from / 2 > vw / 2;
      W = Math.min(300, vw - 24);
      wrap.style.display = ''; wrap.style.pointerEvents = '';
      host.style.width = W + 'px'; host.style.height = list.style.height = 'auto';
      list.style.maxHeight = Math.max(160, vh - Math.max(8, top) - 24) + 'px';
      list.style.transform = 'none';
      H = Math.max(tall, list.offsetHeight);
      host.style.height = list.style.height = H + 'px';
      host.style.left = Math.max(8, Math.min(vw - W - 8, fromRight ? left + from - W : left)) + 'px';
      host.style.top = Math.max(8, top) + 'px';
      list.style.transformOrigin = fromRight ? '100% 0' : '0 0';
      list.scrollTop = 0;
      Object.assign(ghost.style, { width: from + 'px', height: tall + 'px', top: '0', left: (fromRight ? W - from : 0) + 'px' });
      const icon = anchor.querySelector(':scope > svg');
      ghost.innerHTML = icon ? icon.outerHTML : '';
      m.anchor = anchor; m.was = anchor.style.opacity; anchor.style.opacity = '0';
      m.open = m.shown = true; m.keyboard = keyboard;
      across.v = down.v = calm.matches ? 1 : 0; across.to = down.to = 1;
      document.addEventListener('keydown', onKey, true);
      band = null; dirty = true; stage.stale = true; pose(); wake();
      if (keyboard) { const first = list.querySelector('button'); first && first.focus({ preventScroll: true }); }
    };
    // a tap outside closes it and goes no further
    wrap.addEventListener('click', e => { if (e.target === wrap) m.close(); });
    wrap.addEventListener('wheel', e => { if (!list.contains(e.target)) e.preventDefault(); }, { passive: false });
    addEventListener('resize', () => m.close(true));
    stage.onState = ok => { if (!ok) { m.close(true); m.lost = true; } else m.lost = false; };
    return m;
  }
  function menu(anchor, options) {
    if (!anchor || !source) return false;
    if (pop === null) pop = makeMenu() || false;
    if (!pop || pop.lost) return false;
    const keyboard = anchor.matches(':focus-visible');
    pop.show(anchor, options, keyboard);
    return true;
  }

  /* ---------- 8. Switches and sliders: glass only while touched ---------- */
  function touch({ switches = '', sliders = '' } = {}) {
    const host = document.createElement('div'); host.className = 'lg-lens'; host.setAttribute('data-lg-ignore', '');
    host.style.display = 'none'; host.setAttribute('aria-hidden', 'true'); document.body.append(host);
    const pos = spring(0, 260, 23), lift = spring(0, 300, 21), squash = spring(0, 420, 18);
    let job = null, serial = 0, lost = false;
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const under = (ctx, w, h, el) => {                  // the colour the control sits on
      const chain = [];
      for (let n = el.parentElement; n; n = n.parentElement) chain.push(getComputedStyle(n).backgroundColor);
      ctx.fillStyle = ink('--bg', '') || (matchMedia('(prefers-color-scheme: dark)').matches ? '#101112' : '#fff');
      ctx.fillRect(-40, -40, w + 80, h + 80);
      for (const c of chain.reverse()) if (visibleColour(c)) { ctx.fillStyle = c; ctx.fillRect(-40, -40, w + 80, h + 80); }
    };
    const words = (ctx, colour) => {
      for (const c of job.cells) {
        ctx.fillStyle = colour || c.colour; ctx.font = c.font; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        if ('letterSpacing' in ctx) ctx.letterSpacing = c.spacing;
        ctx.fillText(c.text, c.x, c.y);
        if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
      }
    };
    const art = (ctx, w, h, lit) => {
      if (!job) return;
      under(ctx, w, h, job.el);
      if (job.kind === 'switch') {
        if (visibleColour(job.track)) { ctx.fillStyle = job.track; roundRect(ctx, 0, 0, w, h, job.round); ctx.fill(); }
        words(ctx, lit ? ink('--teal', '#0a7d74') : '');
      } else {
        const x = 19 + (w - 38) * job.share;
        ctx.fillStyle = 'rgba(128,128,128,.28)'; roundRect(ctx, 0, h / 2 - 3, w, 6, 3); ctx.fill();
        ctx.fillStyle = ink('--teal', '#0a7d74'); roundRect(ctx, 0, h / 2 - 3, x, 6, 3); ctx.fill();
      }
    };
    const at = i => {                                   // geometry part way between two segments
      const c = job.cells, a = clamp(Math.floor(i), 0, c.length - 1), b = Math.min(c.length - 1, a + 1), t = i - a;
      const mix = k => c[a][k] + (c[b][k] - c[a][k]) * t;
      return { x: mix('x'), y: mix('y'), w: mix('w'), h: mix('h') };
    };
    const stage = makeStage(host, {
      frame(w, h) {
        const a = clamp(lift.v, 0, 1), grow = clamp(lift.v, 0, 1.18), q = clamp(squash.v, -.35, 1.1);
        let lens = [0, 0, 1, 1, 0], mag = .1;
        if (job && job.kind === 'switch') {
          const here = at(pos.v);
          lens = job.column                             // a stacked switch: the same lens, turned on its side
            ? [w / 2, here.y, w / 2 - 1 + 8 * grow - 6 * q, here.h / 2 + 5 * grow + 8 * q, a]
            : [here.x, h / 2, here.w / 2 + 7 * grow + 11 * q, h / 2 - 1 + 8 * grow - 6 * q, a];
        } else if (job) {
          lens = [19 + (w - 38) * pos.v, h / 2, 19 + 9 * grow + 10 * q, 12 + 8 * grow - 5 * q, a]; mag = .16;
        }
        return { shapes: [], lens, mag, frontKey: serial + '/' + (job && job.kind === 'range' ? job.share.toFixed(4) : '') + w + 'x' + h };
      },
      front(ctx, w, h) { art(ctx, w, h, false); },
      tint(ctx, w, h) { art(ctx, w, h, true); }
    }, { pad: 28, frost: 1, only: true });
    if (!stage.ok) { host.remove(); return false; }
    stage.onState = ok => { lost = !ok; if (!ok) drop(); };
    stage.busy = () => !!job;
    const place = () => {
      const r = job.el.getBoundingClientRect();
      Object.assign(host.style, { display: '', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    };
    function drop() {
      if (!job) return;
      job.el.classList.remove('lg-lifting'); job = null; host.style.display = 'none'; lift.v = lift.to = lift.vel = 0;
    }
    function start(next) {
      drop(); job = next; serial++; stage.stale = true; place();
      job.el.classList.add('lg-lifting'); lift.to = 1; band = null; wake();
    }
    const release = () => {
      if (!job || job.done) return;
      job.done = true;
      const mine = job;
      setTimeout(() => { if (job === mine) { lift.to = 0; wake(); } }, calm.matches ? 0 : 170);
      wake();
    };
    stage.tick = dt => {
      if (!job) return false;
      if (job.kind === 'range') {
        job.share = shareOf(job.el);
        pos.to = job.share; if (job.fresh) { pos.v = job.share; job.fresh = false; }
      }
      const a = pos.step(dt, job.dragged ? 1500 : 260, job.dragged ? 74 : 23), b = lift.step(dt);
      squash.to = calm.matches ? 0 : Math.min(1, Math.abs(pos.vel) / (job.kind === 'range' ? 1.6 : 7)) * clamp(lift.v, 0, 1);
      const c = squash.step(dt);
      if (job.done && lift.to === 0 && lift.v < .02) { drop(); return false; }
      if (job.el.isConnected) place();                  // a page may rebuild the control as the choice lands
      return a || b || c || !job.done;
    };

    /* switches: this takes over the press, then clicks the chosen button for the page */
    const chosen = b => b.matches('.active, .on, [aria-pressed="true"]');
    const parts = el => [...el.querySelectorAll(':scope > button')];
    function measure(el) {
      const r = el.getBoundingClientRect(), list = parts(el), now = list.findIndex(chosen);
      if (list.length < 2 || list.filter(chosen).length > 1 || el.scrollWidth > el.clientWidth + 1) return null;
      const column = list.every((b, i) => !i || b.offsetTop >= list[i - 1].offsetTop + list[i - 1].offsetHeight - 1);
      if (list.some(b => b.disabled || (!column && Math.abs(b.offsetTop - list[0].offsetTop) > 4))) return null;
      const cs = getComputedStyle(el);
      const cells = list.map(b => {
        const s = getComputedStyle(b), q = b.getBoundingClientRect(), text = b.textContent.trim();
        return { x: q.left - r.left + q.width / 2, y: q.top - r.top + q.height / 2, w: q.width, h: q.height,
          text: s.textTransform === 'uppercase' ? text.toUpperCase() : text, colour: s.color,
          font: `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`, spacing: s.letterSpacing === 'normal' ? '0px' : s.letterSpacing };
      });
      // data-lg-flip: a two way switch where a tap anywhere means "the other one"
      return { kind: 'switch', el, list, now, cells, column, flip: el.hasAttribute('data-lg-flip') && list.length === 2 && now >= 0, track: cs.backgroundColor, round: parseFloat(cs.borderTopLeftRadius) || 0 };
    }
    const indexAt = (j, e) => {
      const c = j.cells, r = j.el.getBoundingClientRect(), k = j.column ? 'y' : 'x';
      const v = j.column ? e.clientY - r.top : e.clientX - r.left;
      if (v <= c[0][k]) return 0;
      for (let i = 1; i < c.length; i++) if (v <= c[i][k]) return i - 1 + (v - c[i - 1][k]) / (c[i][k] - c[i - 1][k]);
      return c.length - 1;
    };
    let finger = null, swallow = null, swallowUntil = 0;
    if (switches) {
      const rule = document.createElement('style');     // without this the browser takes a sideways drag for a scroll
      rule.textContent = `:is(${switches}){touch-action:pan-y;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent}`;
      document.head.append(rule);
      document.addEventListener('pointerdown', e => {
        if (lost || e.button || !e.target.closest) return;
        const el = e.target.closest(switches);
        if (!el || !e.target.closest('button')) return;
        const next = measure(el);
        if (!next) return;
        const i = next.flip ? 1 - next.now : Math.round(indexAt(next, e));
        pos.v = next.now < 0 ? i : next.now; pos.vel = 0; pos.to = i;
        finger = { id: e.pointerId, x: e.clientX, y: e.clientY, job: next };
        swallow = el; swallowUntil = Infinity;
        try { el.setPointerCapture(e.pointerId); } catch (err) { /* not this kind of pointer */ }
        start(next);
      }, true);
      document.addEventListener('pointermove', e => {
        if (!finger || e.pointerId !== finger.id) return;
        if (Math.abs(finger.job.column ? e.clientY - finger.y : e.clientX - finger.x) > 4) finger.job.dragged = true;
        if (finger.job.dragged) { pos.to = indexAt(finger.job, e); wake(); }
      }, true);
      const end = e => {
        if (!finger || e.pointerId !== finger.id) return;
        const j = finger.job; finger = null; swallowUntil = performance.now() + 350;
        const cancelled = e.type === 'pointercancel';
        const i = cancelled ? j.now : j.flip && !j.dragged ? 1 - j.now : Math.round(indexAt(j, e));
        if (i >= 0) pos.to = i;
        j.dragged = false;
        if (!cancelled && !(j.flip && i === j.now) && j.list[i].isConnected) setTimeout(() => j.list[i].click(), 0);
        release();
      };
      document.addEventListener('pointerup', end, true);
      document.addEventListener('pointercancel', end, true);
      addEventListener('click', e => {                 // the browser's own click would pick a second time
        if (swallow && e.isTrusted && e.detail > 0 && performance.now() < swallowUntil && e.target.closest && e.target.closest(switches) === swallow) {
          e.stopPropagation(); e.preventDefault(); swallow = null;
        }
      }, true);
    }

    /* sliders: the page's own input still does the work, the lens just rides on its thumb */
    function shareOf(el) {
      const lo = el.min === '' ? 0 : +el.min, hi = el.max === '' ? 100 : +el.max;
      return hi > lo ? clamp((+el.value - lo) / (hi - lo), 0, 1) : 0;
    }
    if (sliders) {
      const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      const paintRange = el => el.style.setProperty('--lg-p', shareOf(el).toFixed(4));
      const adopt = el => {
        if (!el.classList.contains('lg-range')) {
          el.classList.add('lg-range');
          // pages also move sliders from code, which fires no event
          Object.defineProperty(el, 'value', { configurable: true, get() { return native.get.call(this); }, set(v) { native.set.call(this, v); paintRange(this); } });
        }
        paintRange(el);
      };
      const scan = root => {
        if (root.nodeType !== 1) return;
        if (root.matches(sliders)) adopt(root);
        root.querySelectorAll(sliders).forEach(adopt);
      };
      new MutationObserver(list => { for (const m of list) m.addedNodes.forEach(scan); }).observe(document.body, { childList: true, subtree: true });
      scan(document.body);
      document.addEventListener('input', e => { if (e.target.matches && e.target.matches(sliders)) { paintRange(e.target); wake(); } }, true);
      document.addEventListener('reset', () => setTimeout(() => scan(document.body)), true);
      const grab = e => {
        const el = e.target;
        if (lost || !el.matches || !el.matches(sliders) || el.disabled || (e.type === 'mousedown' && (e.button || (job && job.el === el)))) return;
        start({ kind: 'range', el, share: shareOf(el), fresh: true, dragged: true });
      };
      const letGo = () => { if (job && job.kind === 'range') release(); };
      document.addEventListener('touchstart', grab, { passive: true, capture: true });
      document.addEventListener('mousedown', grab, true);
      for (const t of ['touchend', 'touchcancel', 'mouseup']) addEventListener(t, letGo, true);
    }
    addEventListener('resize', drop);
    return true;
  }

  function setSource(el, skip) {
    source = el;
    if (skip) ignore = '[data-lg-ignore], ' + skip;
    observer && observer.disconnect();
    observer = new MutationObserver(list => {
      for (const m of list) {
        const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
        if (m.attributeName === 'style' && ownStyle.has(t)) continue;
        if (t && !t.closest(ignore + ', .lg-canvas')) { refresh(); return; }
      }
    });
    observer.observe(el, { subtree: true, childList: true, characterData: true, attributes: true });
    refresh();
  }

  window.LiquidGlass = { setSource, refresh, tabBar, surfaces, splitButton, slider, menu, touch };

  const tag = document.currentScript, d = tag && tag.dataset;
  if (d && (d.tabbar || d.buttons || d.bars || d.switches || d.sliders)) {
    const nav = d.tabbar ? document.querySelector(d.tabbar) : null;
    if (nav || !d.tabbar) {
      try {
        setSource(document.body, d.ignore);
        if (nav) tabBar(nav, { labelVar: d.labelFont || '--font', labelSize: +d.labelSize || 9.5,
          labelWeight: +d.labelWeight || 600, tracking: +d.tracking || 0, labelCase: d.labelCase, offQuery: d.offQuery,
          buddy: d.buddy });
        if (d.buttons || d.bars) surfaces({ buttons: d.buttons, bars: d.bars, wideButtons: d.wideButtons, wideBars: d.wideBars,
          wideQuery: d.wideQuery, off: d.offQuery });
        if (d.switches || d.sliders) touch({ switches: d.switches, sliders: d.sliders });
      } catch (err) { console.error('liquid-glass', err); nav && nav.classList.remove('lg-on'); }
    }
  }
})();
