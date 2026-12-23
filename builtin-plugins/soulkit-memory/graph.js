// Only geometry and selection live here. The graph has no write API.
export function mountGraph(host, cards, edges, names, onSelect) {
  const get = selector => host.querySelector(selector);
  const canvas = get('canvas'), ctx = canvas.getContext('2d');
  const search = get('input[type=search]'), detail = get('[data-detail]'), count = get('[data-count]');
  const floating = [...host.querySelectorAll('#graphTools, #toolToggle, #appearance, #reader, #graph > .meta'),
    host.ownerDocument.getElementById('picker')].filter(Boolean);
  const nodes = cards.map(({ title, type }, i) => {
    const angle = i * 2.399963, distance = Math.sqrt(i) * 36;
    return { title, type, i, links: new Set(), x: Math.cos(angle) * distance * 1.6,
      y: Math.sin(angle) * distance, vx: 0, vy: 0 };
  });
  const links = [];
  for (const { source, target } of edges) {
    const a = nodes[source], b = nodes[target];
    if (!a || !b || a === b || a.links.has(b)) continue;
    a.links.add(b); b.links.add(a);
    links.push([a, b]);
  }
  for (const n of nodes) n.r = Math.min(26, 3 + 2.5 * Math.sqrt(n.links.size));
  // Start leaves close to their own hub to avoid strands spanning unrelated clusters.
  for (const n of nodes) {
    if (n.links.size !== 1) continue;
    const [hub] = n.links;
    if (hub.links.size < 2) continue;
    n.x = hub.x + 95 * Math.cos(n.i * 2.4);
    n.y = hub.y + 95 * Math.sin(n.i * 2.4);
  }
  const ordered = [...nodes].sort((a, b) => b.r - a.r);
  let w, h, spread = 1, zoom = 1, dx = 0, dy = 0, autoFit = true, frame = 0, heat = 1;
  let hover, selected, drag, matches = [], matchIndex = 0;
  const touches = new Map();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const size = get('[data-size]'), opacity = get('[data-opacity]'), width = get('[data-width]');
  const physics = {};
  const sliders = [...host.querySelectorAll('input[type=range]')];
  for (const input of sliders) {
    input.oninput = () => {
      const [key] = Object.keys(input.dataset);
      input.previousElementSibling.value = input.value;
      if (!['opacity','width','size'].includes(key)) {
        physics[key] = input.valueAsNumber;
        heat = Math.max(.62, heat);
      }
      schedule();
    };
    input.oninput();
  }
  get('[data-defaults]').onclick = () => {
    for (const slider of sliders) { slider.value = slider.defaultValue; slider.oninput(); }
  };
  let target, glide, lastFrame, lock, candidate, hoverTimer;
  let fade = 0, highlight, overviewZoom = 0;
  function clearHover() {
    clearTimeout(hoverTimer);
    candidate = hover = null;
    canvas.style.cursor = '';
  }
  function probe(p) {
    if (target || glide) return;
    const node = hover && Math.hypot(hover.sx-p.x, hover.sy-p.y) < hover.radius+7 ? hover : hit(p);
    canvas.style.cursor = node ? 'pointer' : 'grab';
    if (selected || node === candidate) return;
    candidate = node;
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      hover = node && Math.hypot(node.sx-p.x, node.sy-p.y) <= node.radius+7 ? node : null;
      if (!hover) candidate = null;
      schedule();
    }, node ? 150 : 80);
  }
  function moveCamera(dt) {
    if (lock) {
      const z = lock.zoom;
      target = { zoom:z, dx:(w>800 && !get('#reader').hidden ? (w-380)/2 : w/2)-lock.node.x*spread*z,
        dy:(w<=800 && !get('#reader').hidden ? h*.36 : h/2)-lock.node.y*z };
    }
    if (target) {
      const k = reduced.matches ? 1 : 1 - Math.exp(-dt / 78);
      zoom += (target.zoom - zoom) * k;
      dx += (target.dx - dx) * k;
      dy += (target.dy - dy) * k;
      if (Math.abs(target.zoom - zoom) < .0001 && Math.hypot(target.dx-dx, target.dy-dy) < .15) {
        ({ zoom, dx, dy } = target);
        target = null;
      } else schedule();
    }
    if (glide) {
      const tau = glide.node ? 105 : 140;
      const decay = Math.exp(-dt / tau);
      const x = glide.x * tau * (1-decay), y = glide.y * tau * (1-decay);
      if (glide.node) {
        glide.node.x += x / (spread*zoom);
        glide.node.y += y / zoom;
      } else { dx += x; dy += y; }
      glide.x *= decay; glide.y *= decay;
      if (Math.hypot(glide.x, glide.y) < .012) glide = null;
      else schedule();
    }
  }

  // Springs between linked cards, local repulsion using a spatial grid.
  function tick(step) {
    const cells = new Map(), size = 180;
    const damping = Math.exp(-.21 * step);
    const power = step * heat;
    const center = physics.gravity * .007;
    for (const a of nodes) {
      const col = Math.floor(a.x / size), row = Math.floor(a.y / size);
      for (let u = col - 1; u <= col + 1; u++) for (let v = row - 1; v <= row + 1; v++) {
        const near = cells.get(u + ',' + v);
        if (!near) continue;
        for (const b of near) {
          const x = a.x - b.x || 0.01, y = a.y - b.y, d = Math.hypot(x, y);
          if (d > size) continue;
          // Fade to zero at the grid cutoff. Soften close encounters and cap displacement.
          const soft = 1 - (d/size)**2;
          const repel = 660 * physics.repulsion * soft**2 / (d*d + 360);
          const collision = Math.max(0, a.r + b.r + 12 - d) * .12;
          const strength = power * (repel + collision) / d;
          a.vx += x * strength; a.vy += y * strength;
          b.vx -= x * strength; b.vy -= y * strength;
        }
      }
      const cell = col + ',' + row;
      if (!cells.has(cell)) cells.set(cell, []);
      cells.get(cell).push(a);
    }
    for (const [a, b] of links) {
      const x = a.x - b.x, y = a.y - b.y, d = Math.hypot(x, y) || 1;
      const k = power * physics.spring * .045 * (d - physics.length - a.r - b.r) / d;
      const f = b.links.size / (a.links.size + b.links.size);
      a.vx -= k * x * f; a.vy -= k * y * f;
      b.vx += k * x * (1-f); b.vy += k * y * (1-f);
    }
    for (const n of nodes) {
      if (drag?.node === n) { n.vx = n.vy = 0; continue; }
      n.vx = (n.vx - n.x * center * .55 * power) * damping;
      n.vy = (n.vy - n.y * center * 1.4 * power) * damping;
      const speed = Math.hypot(n.vx, n.vy);
      const travel = step / Math.sqrt(1 + (speed / 12)**2);
      n.x += n.vx * travel; n.y += n.vy * travel;
    }
    heat *= Math.exp(-.035 * step);
  }

  function fit() {
    const xs = nodes.map(n => n.x), ys = nodes.map(n => n.y);
    const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
    // Let broad screens use the full field, leaving short chains undistorted.
    const ratio = (w-60)/(right-left+75) / ((h-55)/(bottom-top+65));
    spread = nodes.length < 12 ? 1 : Math.max(.72, Math.min(2.2, ratio));
    zoom = Math.max(.01, Math.min(1.6, (w-60)/((right-left)*spread+75), (h-55)/(bottom-top+65)));
    overviewZoom = zoom;
    dx = (w - (left+right)*spread*zoom)/2; dy = (h - (top+bottom)*zoom)/2;
  }

  function paint(time) {
    frame = 0;
    if (!w || !h || host.hidden) return;
    const dt = Math.min(32, time - (lastFrame ?? time-16));
    lastFrame = time;
    if (heat > .003) {
      // Integrate by elapsed time. Small substeps keep the springs stable on slower frames.
      const steps = reduced.matches ? Math.ceil(Math.log(heat/.003)/.035) : Math.max(1, Math.ceil(dt / 12));
      const step = reduced.matches ? 1 : dt / (12 * steps);
      for (let i=0; i<steps; i++) tick(step);
      schedule();
    }
    if (autoFit) fit();
    moveCamera(dt);
    const theme = getComputedStyle(canvas);
    const color = key => theme.getPropertyValue('--' + key).trim();
    const ink = color('text-secondary'), accent = color('accent'), text = color('text');
    const current = selected || hover, found = new Set(matches);
    // Fade through neutral when changing focus so adjacent nodes never flash on rollover.
    if (current && (!highlight || fade === 0)) highlight = current;
    const goal = current && current === highlight ? 1 : 0;
    fade += (goal-fade) * (reduced.matches ? 1 : 1-Math.exp(-dt/52));
    if (Math.abs(fade-goal) < .015) fade = goal;
    if (!fade) highlight = current;
    if (fade !== goal || (current && !fade)) schedule();
    const threshold = nodes.length > 40 ? Math.max(.62, overviewZoom * 1.05) : .62;
    const reveal = Math.max(0, Math.min(1, (zoom-threshold)/.36));
    const labelAlpha = reveal*reveal*(3-2*reveal) * opacity.valueAsNumber;
    ctx.clearRect(0, 0, w, h);
    const radiusScale = size.valueAsNumber * Math.pow(zoom, .65);
    for (const n of nodes) {
      n.sx = n.x * spread * zoom + dx; n.sy = n.y * zoom + dy;
      n.radius = Math.max(2, n.r * radiusScale);
      n.hot = highlight === n || highlight?.links.has(n);
    }
    for (const active of [false, true]) {
      ctx.strokeStyle = active ? accent : ink;
      ctx.globalAlpha = active ? .9*fade : .29 - .22*fade;
      ctx.lineWidth = (active ? 1.35 : 0.75) * width.valueAsNumber;
      ctx.beginPath();
      for (const [a, b] of links) {
        if (active && a !== highlight && b !== highlight) continue;
        ctx.moveTo(a.sx, a.sy); ctx.lineTo(b.sx, b.sy);
      }
      ctx.stroke();
    }
    for (const n of nodes) {
      ctx.fillStyle = found.has(n) ? accent : ink;
      ctx.globalAlpha = n.hot || found.has(n) ? .95 : .95 - .74*fade;
      ctx.beginPath(); ctx.arc(n.sx, n.sy, n.radius, 0, Math.PI*2); ctx.fill();
      if (highlight === n) {
        ctx.fillStyle = accent; ctx.globalAlpha = fade; ctx.fill();
      }
    }
    // Keep each title anchored to its node. Fade the entire label before any side hits the canvas.
    const used = [];
    const panels = [];
    for (const el of floating) {
      if (el.offsetParent !== host || !el.offsetWidth || getComputedStyle(el).visibility === 'hidden') continue;
      const left = el.offsetLeft, top = el.offsetTop;
      panels.push({left, top, right:left+el.offsetWidth, bottom:top+el.offsetHeight});
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const fontSize = Math.min(16, Math.max(12, 12 * Math.sqrt(zoom)));
    ctx.font = fontSize + 'px ' + theme.fontFamily;
    const labels = highlight ? [highlight, ...highlight.links, ...ordered.filter(n => !n.hot)]
      : matches.length ? [...matches, ...ordered.filter(n => !found.has(n))] : ordered;
    const maxChange = reduced.matches ? 1 : dt / 120;
    // Keep truncation stable across zoom levels, including on a narrow screen.
    const maxChars = Math.max(3, Math.floor((w-72)/16));
    for (const n of labels) {
      const x = n.sx, y = n.sy + n.radius + 4;
      const alpha = n === highlight ? Math.max(fade, labelAlpha) : labelAlpha * (n.hot ? 1 : 1-.8*fade);
      if ((!alpha && !n.labelOpacity) || x < 0 || x > w || y < 0 || y > h) {
        n.placed = false;
        n.labelOpacity = 0;
        continue;
      }
      const limit = n === highlight ? maxChars : Math.min(24, maxChars);
      const label = n.title.length > limit ? Array.from(n.title).slice(0,limit-1).join('') + '…' : n.title;
      const half = ctx.measureText(label).width / 2;
      // Leave 12px around the canvas and 6px around floating controls.
      let clearance = Math.min(x-half, w-x-half, y, h-y-fontSize) - 12;
      for (const p of panels) {
        const gap = Math.max(p.left-x-half, x-half-p.right, p.top-y-fontSize, y-p.bottom);
        clearance = Math.min(clearance, gap-6);
      }
      const edge = Math.max(0, Math.min(1, clearance/24));
      // Require extra clearance to reappear. A small zoom reversal should not flip the
      // collision decision back and forth, or abruptly replace an entire row of titles.
      const gap = n.placed ? 2 : 6;
      n.placed = alpha > 0 && edge > 0 && !used.some(p =>
        Math.abs(p.y-y) < fontSize+gap && Math.abs(p.x-x) < half+p.half+gap*2);
      if (n.placed) used.push({x, y, half});
      const visibility = edge*edge*(3-2*edge);
      const targetAlpha = n.placed ? alpha * visibility : 0;
      const before = n.labelOpacity || 0;
      const next = Math.max(before-maxChange, Math.min(before+maxChange, targetAlpha));
      n.labelOpacity = Math.min(next, visibility);
      if (n.labelOpacity !== targetAlpha) schedule();
      if (n.labelOpacity < .01) continue;
      ctx.globalAlpha = n.labelOpacity;
      ctx.fillStyle = n.hot ? text : ink;
      ctx.fillText(label, x, y);
    }
    ctx.globalAlpha = 1;
    const message = current ? current.title + ' · ' + (names[current.type] || current.type) + ' · ' + current.links.size + ' 个关联' : '';
    if (detail.textContent !== message) detail.textContent = message;
  }
  function schedule() { if (!frame) frame = requestAnimationFrame(paint); }
  function scale(factor, x=w/2, y=h/2) {
    // Accumulate wheel deltas in the destination camera, keeping the cursor anchored.
    if (!w || !h) return;
    if (autoFit) fit();
    const from = target || { zoom, dx, dy };
    const next = Math.max(.01, Math.min(6, from.zoom*factor));
    clearHover(); lock = null;
    autoFit = false; glide = null;
    target = { zoom:next, dx:x - (x-from.dx)*next/from.zoom, dy:y - (y-from.dy)*next/from.zoom };
    schedule();
  }
  function point(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX-rect.left, y: e.clientY-rect.top };
  }
  function hit({x,y}) {
    let closest, distance = Infinity;
    for (const n of nodes) {
      const d = Math.hypot(n.sx-x, n.sy-y);
      if (d <= n.radius+3 && d < distance) { closest = n; distance = d; }
    }
    return closest;
  }
  function separation() {
    const [a,b] = touches.values();
    return Math.max(1, Math.hypot(a.x-b.x, a.y-b.y));
  }
  canvas.onpointerdown = e => {
    if (touches.size === 0 && !e.isPrimary) return;
    const p = point(e);
    touches.set(e.pointerId,p); canvas.setPointerCapture(e.pointerId);
    clearHover(); lock = target = glide = null;
    drag = touches.size === 1 ? { node: hit(p), p, moved:false, at:e.timeStamp, vx:0, vy:0 } : null;
  };
  canvas.onpointermove = e => {
    const p = point(e);
    if (touches.has(e.pointerId) && touches.size === 2) {
      const before = separation(); touches.set(e.pointerId,p);
      const [a,b] = touches.values();
      scale(separation()/before,(a.x+b.x)/2,(a.y+b.y)/2);
      return;
    }
    if (drag && touches.has(e.pointerId)) {
      const x = p.x-drag.p.x, y = p.y-drag.p.y;
      if (!drag.moved && Math.hypot(x,y)<3) return;
      const dt = Math.max(8, e.timeStamp - drag.at);
      drag.vx = .4 * drag.vx + .6 * x/dt;
      drag.vy = .4 * drag.vy + .6 * y/dt;
      drag.at = e.timeStamp;
      touches.set(e.pointerId, p);
      drag.moved = true; drag.p = p; autoFit = false;
      if (drag.node) {
        drag.node.x += x/(spread*zoom); drag.node.y += y/zoom; heat = .32;
      } else { dx += x; dy += y; }
    } else { probe(p); return; }
    schedule();
  };
  canvas.onpointerup = canvas.onpointercancel = e => {
    touches.delete(e.pointerId);
    if (drag && !drag.moved && e.type === 'pointerup') {
      const index = drag.node === selected ? null : drag.node?.i ?? null;
      const covered = w > 800 ? drag.node?.sx > w-430 : drag.node?.sy > h*.52;
      select(index, index !== null && covered, zoom);
      onSelect(index);
    }
    if (drag?.moved && e.type === 'pointerup' && !reduced.matches) {
      const speed = Math.hypot(drag.vx, drag.vy);
      const k = Math.min(1, 1.2 / (speed || 1)) * Math.exp(-(e.timeStamp-drag.at)/45);
      glide = { node:drag.node, x:k*drag.vx, y:k*drag.vy };
      if (drag.node) heat = .38;
    }
    drag = hover = null; schedule();
  };
  canvas.onpointerleave = () => { clearHover(); schedule(); };
  function wheel(e) {
    e.preventDefault();
    const p = point(e);
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? h : 1);
    scale(Math.exp(-delta * .0015),p.x,p.y);
  }
  canvas.addEventListener('wheel', wheel, { passive:false });
  const info = () => { count.textContent = search.value.trim() ? matches.length + ' 个匹配' : nodes.length+' 个节点 · '+links.length+' 条连线'; };
  function select(index, focus = false, z = Math.max(1.25, zoom)) {
    clearHover();
    selected = nodes[index] ?? null;
    lock = focus && selected ? {node:selected, zoom:z} : null;
    target = glide = null;
    if (selected) {
      autoFit = false;
      if (!get('#appearance').hidden) get('[data-options]').click();
      get('#toolToggle').setAttribute('aria-expanded','false');
    }
    schedule();
  }
  function locate() {
    if (!matches.length) return;
    const index = matches[matchIndex++ % matches.length].i;
    select(index, true);
    onSelect(index);
  }
  search.oninput = () => {
    const q = search.value.trim().toLowerCase();
    matches = q ? nodes.filter(n => n.title.toLowerCase().includes(q)) : [];
    matchIndex = 0; select(null); onSelect(null); info();
  };
  search.onkeydown = e => { if (e.key === 'Enter') locate(); };
  canvas.onkeydown = e => {
    if (e.key === 'Enter') return locate();
    if (e.key === '+' || e.key === '=') return scale(1.3);
    if (e.key === '-') return scale(1/1.3);
    if (!e.key.startsWith('Arrow')) return;
    e.preventDefault(); lock = target = glide = null; autoFit = false;
    dx += (e.key === 'ArrowLeft' ? 45 : e.key === 'ArrowRight' ? -45 : 0);
    dy += (e.key === 'ArrowUp' ? 45 : e.key === 'ArrowDown' ? -45 : 0); schedule();
  };
  get('[data-fit]').onclick = () => { target = glide = null; autoFit = true; search.value = ''; search.oninput(); };
  get('[data-in]').onclick = () => scale(1.3);
  get('[data-out]').onclick = () => scale(1/1.3);
  const full = get('[data-full]');
  full.hidden = !document.fullscreenEnabled;
  full.onclick = async () => {
    try { if (document.fullscreenElement) await document.exitFullscreen(); else await host.requestFullscreen(); }
    catch { full.hidden = true; }
  };
  host.onfullscreenchange = () => { full.textContent = document.fullscreenElement ? '退出全屏' : '全屏'; };
  const resize = new ResizeObserver(() => {
    if (!canvas.clientWidth || !canvas.clientHeight) {
      cancelAnimationFrame(frame); frame = 0; touches.clear();
      clearHover(); drag = glide = null; lastFrame = undefined;
      return;
    }
    const ratio = Math.min(devicePixelRatio,2);
    const oldW = w, oldH = h;
    w = canvas.clientWidth; h = canvas.clientHeight;
    if (!autoFit && oldW) {
      dx += (w-oldW)/2; dy += (h-oldH)/2;
      if (target) { target.dx += (w-oldW)/2; target.dy += (h-oldH)/2; }
    }
    canvas.width = w*ratio; canvas.height = h*ratio; ctx.scale(ratio,ratio); schedule();
  });
  const theme = new MutationObserver(schedule);
  theme.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
  const overlays = new ResizeObserver(schedule);
  for (const el of floating) overlays.observe(el);
  resize.observe(canvas); info();
  return { select, dispose() {
    clearHover();
    canvas.removeEventListener('wheel', wheel);
    overlays.disconnect(); resize.disconnect(); theme.disconnect(); cancelAnimationFrame(frame); host.onfullscreenchange = null;
  } };
}
