// Studio vidéo : montage non destructif d'une vidéo LocalShot, entièrement dans le navigateur.
// Le projet (passages, vitesses, zooms, flous, textes, caméra, style) est gardé avec la capture ;
// la vidéo d'origine n'est jamais modifiée.
// L'export rejoue la vidéo montée sur un canvas et la réenregistre (MediaRecorder), sans rien envoyer sur Internet.
import { getCapture, updateCapture, addCapture, newId } from '../db.js';
import { toast, makeThumb } from './common.js';
import { tr } from './i18n.js';
import { saveCapture } from './savefolder.js';
import { svg, setIcon } from './icons.js';

const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('id');
let c = id && (await getCapture(id));
if (!c || c.kind !== 'video') {
  document.body.innerHTML = '<p style="padding:40px">Vidéo introuvable.</p>';
  throw new Error('vidéo introuvable');
}
$('name').textContent = c.title;
$('back').href = `viewer.html?id=${encodeURIComponent(id)}`;

// ---------- Vidéo source ----------
// Le montage s'applique toujours à la même vidéo : celle d'origine, ou celle déjà découpée avec l'ancien outil.
const src = c.editSource || c.blob;
const srcUrl = URL.createObjectURL(src);

// Les vidéos de travail sont dans la page (invisibles) : Chrome ne charge et ne cadence de façon fiable
// (requestVideoFrameCallback) que les vidéos présentes dans le document.
function loadVideo(url) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    v.preload = 'auto';
    v.playsInline = true;
    v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
    document.body.append(v);
    v.src = url;
    v.onloadedmetadata = () => {
      if (v.duration !== Infinity) return resolve(v);
      // WebM de MediaRecorder sans durée : on la fait calculer.
      v.ondurationchange = () => { v.ondurationchange = null; v.currentTime = 0; resolve(v); };
      v.currentTime = 1e101;
    };
    v.onerror = () => reject(new Error(tr('vidéo illisible')));
  });
}
const seek = (v, t) => new Promise((r) => {
  if (Math.abs(v.currentTime - t) < 0.001) return r();
  v.addEventListener('seeked', r, { once: true });
  v.currentTime = t;
});

const v = await loadVideo(srcUrl);
const D = v.duration;
const VW = v.videoWidth || c.width || 1280, VH = v.videoHeight || c.height || 720;
const clamp = (x, a, b) => Math.min(Math.max(x, a), b);

// Caméra enregistrée à part (onglet ou fenêtre) : une vidéo de plus, calée sur la même horloge.
const camUrl = c.cam ? URL.createObjectURL(c.cam) : null;
const camV = camUrl ? await loadVideo(camUrl).catch(() => null) : null;
if (camV) camV.muted = true;
const camD = camV?.duration || 0;
// Clics enregistrés (effet de clic activé) : temps et position dans l'image, pour les zooms automatiques.
const clicks = (c.clicks || []).filter((k) => k.t <= D);
// Sous-titres dans le temps de la vidéo d'origine.
const srcCaps = (c.original ? c.originalMeta?.captions : c.captions) || [];

// ---------- Projet ----------
const BGS = [
  { id: 'none', label: 'Aucun' },
  { id: 'light', label: 'Clair', stops: ['#f1f5f9', '#e2e8f0'] },
  { id: 'night', label: 'Nuit', stops: ['#1e293b', '#0f172a'] },
  { id: 'sunset', label: 'Couchant', stops: ['#f97316', '#db2777'] },
  { id: 'ocean', label: 'Océan', stops: ['#0ea5e9', '#6366f1'] },
  { id: 'mint', label: 'Menthe', stops: ['#10b981', '#0ea5e9'] },
  { id: 'sand', label: 'Sable', stops: ['#fde68a', '#fca5a5'] },
  { id: 'violet', label: 'Violet', stops: ['#7c3aed', '#c026d3'] },
];
const fresh = () => ({
  v: 1, segs: [{ start: 0, end: D, speed: 1, on: true }], zooms: [], blurs: [], notes: [],
  cam: { on: true, pos: 'bl', size: 0.24, shape: 'circle', fx: 0, fy: 1 },
  style: { bg: 'none', pad: 0.06, radius: 16, shadow: true, aspect: 'auto', fit: 'fit', subs: false },
});
// Projets créés avant les flous, textes, caméra et formats : on complète avec les valeurs par défaut.
function normalize(p) {
  const f = fresh();
  p.zooms ||= []; p.blurs ||= []; p.notes ||= [];
  p.cam = { ...f.cam, ...(p.cam || {}) };
  p.style = { ...f.style, ...(p.style || {}) };
  return p;
}
// Brouillon : le montage en cours est gardé à chaque modification, même sans export.
const start0 = c.draft?.v === 1 ? c.draft : c.edit?.v === 1 ? c.edit : null;
let P = normalize(start0 ? structuredClone(start0) : fresh());
let draftTimer;
const saveDraft = () => { clearTimeout(draftTimer); draftTimer = setTimeout(() => updateCapture(id, { draft: JSON.parse(saved) }).catch(() => {}), 600); };
P.segs[P.segs.length - 1].end = D; // durée recalculée parfois légèrement différente

// Annuler / rétablir : instantanés du projet.
const past = [], future = [];
let saved = JSON.stringify(P);
function commit() {
  const now = JSON.stringify(P);
  if (now === saved) return;
  past.push(saved);
  if (past.length > 100) past.shift();
  future.length = 0;
  saved = now;
  saveDraft();
  refresh();
}
function travel(from, to) {
  if (!from.length) return;
  to.push(saved);
  saved = from.pop();
  P = JSON.parse(saved);
  if (sel && !items(sel.kind)[sel.i]) sel = null;
  saveDraft();
  refresh();
}

let sel = null; // { kind: 'seg' | 'zoom' | 'blur' | 'note', i }

// Calques posés sur la timeline : zooms, flous, textes et flèches.
const LAYERS = {
  zoom: { list: () => P.zooms, box: 'zooms', icon: () => 'zoom', label: () => tr('Zoom'), badge: (z) => `×${String(z.scale).replace('.', ',')}` },
  blur: { list: () => P.blurs, box: 'blurs', icon: () => 'blur', label: () => tr('Flou'), badge: () => tr('Flou') },
  note: { list: () => P.notes, box: 'notes', icon: (n) => (n.type === 'arrow' ? 'arrow' : 'text'), label: (n) => (n.type === 'arrow' ? tr('Flèche') : tr('Texte')), badge: (n) => (n.type === 'arrow' ? tr('Flèche') : n.text || tr('Texte')) },
};
const items = (kind) => (kind === 'seg' ? P.segs : LAYERS[kind].list());
const selItem = () => sel && items(sel.kind)[sel.i];

// ---------- Temps monté ----------
const kept = () => P.segs.filter((s) => s.on);
const outDuration = () => kept().reduce((a, s) => a + (s.end - s.start) / s.speed, 0);
const segIndexAt = (t) => { const i = P.segs.findIndex((s) => t >= s.start && t < s.end); return i < 0 ? P.segs.length - 1 : i; };
function srcToOut(t) {
  let out = 0;
  for (const s of P.segs) {
    if (t <= s.start) break;
    if (s.on) out += (Math.min(t, s.end) - s.start) / s.speed;
  }
  return out;
}

// ---------- Rendu (aperçu et export) ----------
const ease = (x) => (x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2);
// Point visé par un zoom : fixe, ou qui suit les clics (zooms automatiques), avec une transition douce.
function focusAt(z, t) {
  const k = z.keys;
  if (!k?.length) return [z.x, z.y];
  let i = -1;
  while (i < k.length - 1 && t >= k[i + 1].t - 0.5) i++;
  if (i < 0) return [k[0].x, k[0].y];
  const p = (t - (k[i].t - 0.5)) / 0.5;
  if (i === 0 || p >= 1) return [k[i].x, k[i].y];
  const e = ease(p), a = k[i - 1], b = k[i];
  return [a.x + (b.x - a.x) * e, a.y + (b.y - a.y) * e];
}
function zoomAt(t) {
  for (const z of P.zooms) {
    if (t < z.start || t > z.end) continue;
    const ramp = Math.min(0.45, (z.end - z.start) / 2);
    const k = ease(Math.min(1, (t - z.start) / ramp, (z.end - t) / ramp));
    const [x, y] = focusAt(z, t);
    return { s: 1 + (z.scale - 1) * k, x, y };
  }
  return { s: 1, x: 0.5, y: 0.5 };
}
// Formats d'image : celui de la vidéo, ou un format imposé (le cadrage « Remplir » recadre la vidéo).
const ASPECTS = { auto: null, '16:9': [1920, 1080], '1:1': [1080, 1080], '9:16': [1080, 1920] };
const outSize = () => {
  if (ASPECTS[P.style.aspect]) return ASPECTS[P.style.aspect];
  const s = Math.min(1, 1920 / VW, 1080 / VH);
  return [Math.round(VW * s / 2) * 2, Math.round(VH * s / 2) * 2];
};
const framed = () => P.style.bg !== 'none';
// Rectangle où la vidéo est dessinée dans l'image finale.
function innerRect(W, H) {
  const st = P.style;
  const m = framed() ? Math.min(W, H * 16 / 9) * st.pad : 0;
  const aw = W - 2 * m, ah = H - 2 * m;
  const r = framed() ? st.radius * Math.max(Math.min(W, H) / 1080, 0.4) : 0;
  if (st.fit === 'fill') return { x: m, y: m, w: aw, h: ah, r };
  let w = aw, h = w * VH / VW;
  if (h > ah) { h = ah; w = h * VW / VH; }
  return { x: (W - w) / 2, y: (H - h) / 2, w, h, r };
}
// Partie de la vidéo affichée à l'instant t (zoom et recadrage compris).
function frameGeom(W, H, t) {
  const r = innerRect(W, H), z = zoomAt(t);
  let cw = VW, ch = VH;
  if (P.style.fit === 'fill') { const a = r.w / r.h; if (VW / VH > a) cw = VH * a; else ch = VW / a; }
  const sw = cw / z.s, sh = ch / z.s;
  return { r, sw, sh, sx: clamp(z.x * VW - sw / 2, 0, VW - sw), sy: clamp(z.y * VH - sh / 2, 0, VH - sh) };
}
// Coordonnées : point de la vidéo (0 à 1) ↔ point de l'image finale.
const toCanvas = (g, nx, ny) => [g.r.x + ((nx * VW - g.sx) / g.sw) * g.r.w, g.r.y + ((ny * VH - g.sy) / g.sh) * g.r.h];
const toVideo = (g, px, py) => [clamp((g.sx + ((px - g.r.x) / g.r.w) * g.sw) / VW, 0, 1), clamp((g.sy + ((py - g.r.y) / g.r.h) * g.sh) / VH, 0, 1)];

function paintBg(ctx, W, H) {
  const bg = BGS.find((b) => b.id === P.style.bg);
  if (!bg?.stops) { ctx.fillStyle = '#000'; return ctx.fillRect(0, 0, W, H); }
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, bg.stops[0]);
  g.addColorStop(1, bg.stops[1]);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
}

// Flou : la zone est réduite à quelques pixels puis floutée. Le texte d'origine ne peut pas être reconstitué.
const tiny = document.createElement('canvas');
const tctx = tiny.getContext('2d');
tctx.imageSmoothingQuality = 'high';
function drawBlurs(ctx, g, video, t) {
  for (const b of P.blurs) {
    if (t < b.start || t > b.end || b.w <= 0 || b.h <= 0) continue;
    const [x1, y1] = toCanvas(g, b.x, b.y), [x2, y2] = toCanvas(g, b.x + b.w, b.y + b.h);
    const cw = x2 - x1, ch = y2 - y1;
    if (cw < 2 || ch < 2) continue;
    tiny.width = Math.max(2, Math.round(cw / 28));
    tiny.height = Math.max(2, Math.round(ch / 28));
    tctx.drawImage(video, b.x * VW, b.y * VH, b.w * VW, b.h * VH, 0, 0, tiny.width, tiny.height);
    const k = Math.max(6, Math.min(cw, ch) / 6);
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x1, y1, cw, ch, Math.min(cw, ch) * 0.12);
    ctx.clip();
    ctx.filter = `blur(${k}px)`;
    ctx.drawImage(tiny, x1 - k, y1 - k, cw + 2 * k, ch + 2 * k);
    ctx.restore();
  }
}

// Textes et flèches : apparaissent et disparaissent en fondu, suivent le zoom.
const NOTE_COLORS = ['#f97316', '#ffffff', '#1b2a4a', '#dc2626', '#16a34a'];
const ink = (bg) => (bg === '#ffffff' ? '#1b2a4a' : '#ffffff');
function wrap(ctx, text, maxW) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const w of para.split(/\s+/)) {
      const next = line ? `${line} ${w}` : w;
      if (line && ctx.measureText(next).width > maxW) { out.push(line); line = w; } else line = next;
    }
    out.push(line);
  }
  return out;
}
function drawNotes(ctx, g, W, H, t) {
  const u = Math.min(W, H * 16 / 9) / 1920;
  for (const n of P.notes) {
    if (t < n.start || t > n.end) continue;
    // Fondu seulement en lecture et à l'export : à l'arrêt, le calque reste visible pour être placé.
    const a = playing || exporting ? clamp(Math.min((t - n.start) / 0.2, (n.end - t) / 0.2), 0, 1) : 1;
    ctx.save();
    ctx.globalAlpha = a;
    ctx.shadowColor = 'rgba(15,23,42,.35)';
    ctx.shadowBlur = 18 * u;
    ctx.shadowOffsetY = 4 * u;
    if (n.type === 'arrow') {
      const [x1, y1] = toCanvas(g, n.x, n.y), [x2, y2] = toCanvas(g, n.x2, n.y2);
      const lw = 10 * u * n.size, ang = Math.atan2(y2 - y1, x2 - x1), hl = lw * 3.2;
      ctx.strokeStyle = ctx.fillStyle = n.color;
      ctx.lineWidth = lw;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2 - Math.cos(ang) * hl * 0.6, y2 - Math.sin(ang) * hl * 0.6);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - hl * Math.cos(ang - 0.45), y2 - hl * Math.sin(ang - 0.45));
      ctx.lineTo(x2 - hl * Math.cos(ang + 0.45), y2 - hl * Math.sin(ang + 0.45));
      ctx.closePath();
      ctx.fill();
    } else {
      const fs = 44 * u * n.size, pad = fs * 0.5, lh = fs * 1.25;
      ctx.font = `700 ${fs}px -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;
      const lines = wrap(ctx, n.text || ' ', W * 0.7);
      const tw = Math.max(...lines.map((l) => ctx.measureText(l).width));
      const [cx, cy] = toCanvas(g, n.x, n.y);
      const bw = tw + 2 * pad, bh = lines.length * lh + pad * 1.2;
      const bx = clamp(cx - bw / 2, 0, W - bw), by = clamp(cy - bh / 2, 0, H - bh);
      ctx.fillStyle = n.color;
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, fs * 0.35);
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.fillStyle = ink(n.color);
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      lines.forEach((l, i) => ctx.fillText(l, bx + bw / 2, by + pad * 0.6 + lh * (i + 0.5)));
    }
    ctx.restore();
  }
}

// Bulle caméra : coin (ou position libre, glissée sur l'aperçu), taille et forme choisis dans le Studio ;
// masquée sur les passages choisis. Place de la bulle à l'instant t (null si elle est masquée).
// En position libre, fx et fy vont de 0 à 1 dans l'espace où la bulle tient entière, quel que soit le format.
function camBox(W, H, t, cv = camV) {
  if (!cv || !P.cam.on || P.segs[segIndexAt(t)]?.cam === false || t > camD - 0.05) return null;
  const m = Math.min(W, H), d = m * P.cam.size, pad = m * 0.035;
  const [fx, fy] = P.cam.pos === 'free' ? [P.cam.fx, P.cam.fy] : [P.cam.pos[1] === 'l' ? 0 : 1, P.cam.pos[0] === 't' ? 0 : 1];
  return { x: pad + fx * (W - 2 * pad - d), y: pad + fy * (H - 2 * pad - d), d, pad };
}
function drawCam(ctx, W, H, cv, t) {
  const box = camBox(W, H, t, cv);
  if (!box || cv.readyState < 2) return;
  const { x, y, d } = box;
  const path = () => {
    ctx.beginPath();
    if (P.cam.shape === 'circle') ctx.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2);
    else ctx.roundRect(x, y, d, d, d * 0.18);
  };
  const cw = cv.videoWidth, ch = cv.videoHeight, s = Math.min(cw, ch);
  ctx.save();
  ctx.shadowColor = 'rgba(15,23,42,.4)';
  ctx.shadowBlur = d * 0.12;
  ctx.shadowOffsetY = d * 0.03;
  ctx.fillStyle = '#0f172a';
  path();
  ctx.fill();
  ctx.restore();
  ctx.save();
  path();
  ctx.clip();
  ctx.translate(x + d, y);
  ctx.scale(-1, 1); // effet miroir, comme dans la bulle
  ctx.drawImage(cv, (cw - s) / 2, (ch - s) / 2, s, s, 0, 0, d, d);
  ctx.restore();
  ctx.save();
  path();
  ctx.lineWidth = Math.max(2, d * 0.025);
  ctx.strokeStyle = '#fff';
  ctx.stroke();
  ctx.restore();
}

// Sous-titres incrustés : en bas de l'image, sur un fond sombre.
function drawSubs(ctx, W, H, t, cam) {
  if (!P.style.subs) return;
  // Bulle caméra en bas : les sous-titres se centrent à côté d'elle.
  const box = camBox(W, H, t, cam);
  const low = box && box.y + box.d > H * 0.7;
  const left = box && box.x + box.d / 2 < W / 2;
  const x0 = low && left ? box.x + box.d + box.pad : 0;
  const x1 = low && !left ? box.x - box.pad : W;
  const cxs = (x0 + x1) / 2;
  const q = srcCaps.find((x) => t >= x.start && t < x.end);
  if (!q?.text) return;
  const fs = Math.round(Math.min(W, H) * 0.042), lh = fs * 1.3, pad = fs * 0.45;
  ctx.save();
  ctx.font = `600 ${fs}px -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;
  const lines = wrap(ctx, q.text, (x1 - x0) * 0.9 - 2 * pad).slice(0, 3);
  const tw = Math.max(...lines.map((l) => ctx.measureText(l).width));
  const bw = tw + 2 * pad, bh = lines.length * lh + pad;
  const bx = cxs - bw / 2, by = H - H * 0.06 - bh;
  ctx.fillStyle = 'rgba(15,23,42,.8)';
  ctx.beginPath();
  ctx.roundRect(bx, by, bw, bh, fs * 0.3);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  lines.forEach((l, i) => ctx.fillText(l, cxs, by + pad / 2 + lh * (i + 0.5)));
  ctx.restore();
}

function render(ctx, W, H, video, t, cam = camV) {
  paintBg(ctx, W, H);
  const g = frameGeom(W, H, t), { r } = g;
  if (P.style.shadow && framed()) {
    ctx.save();
    ctx.shadowColor = 'rgba(15,23,42,.35)';
    ctx.shadowBlur = W * 0.025;
    ctx.shadowOffsetY = W * 0.008;
    ctx.fillStyle = '#000';
    ctx.beginPath();
    ctx.roundRect(r.x, r.y, r.w, r.h, r.r);
    ctx.fill();
    ctx.restore();
  }
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.w, r.h, r.r);
  ctx.clip();
  ctx.drawImage(video, g.sx, g.sy, g.sw, g.sh, r.x, r.y, r.w, r.h);
  drawBlurs(ctx, g, video, t);
  ctx.restore();
  drawNotes(ctx, g, W, H, t);
  drawCam(ctx, W, H, cam, t);
  drawSubs(ctx, W, H, t, cam);
}

// ---------- Aperçu ----------
const view = $('view');
const vctx = view.getContext('2d');
[view.width, view.height] = outSize();
const draw = () => render(vctx, view.width, view.height, v, v.currentTime);
let playing = false, exporting = false;
// Format changé : l'aperçu prend la nouvelle taille.
function sizeView() {
  const [w, h] = outSize();
  if (view.width !== w || view.height !== h) { view.width = w; view.height = h; }
}
// La caméra suit la vidéo principale (lecture, pause, vitesse, position).
function syncCam() {
  if (!camV) return;
  const t = v.currentTime;
  if (t >= camD - 0.05) { if (!camV.paused) camV.pause(); return; }
  if (playing) {
    if (camV.playbackRate !== v.playbackRate) camV.playbackRate = v.playbackRate;
    if (camV.paused) camV.play().catch(() => {});
  } else if (!camV.paused) camV.pause();
  if (!camV.seeking && Math.abs(camV.currentTime - t) > (playing ? 0.25 : 0.03)) camV.currentTime = t;
}

function loop() {
  if (playing) {
    const t = v.currentTime, i = segIndexAt(t), s = P.segs[i];
    if (!s.on || t >= s.end - 0.02) {
      // Passage supprimé ou fini : on saute au prochain passage gardé, sinon on revient au début.
      const n = P.segs.slice(s.on ? i + 1 : i).find((x) => x.on);
      if (!n) { stopPlay(); seekTo(kept()[0]?.start ?? 0); }
      else { v.currentTime = n.start; v.playbackRate = n.speed; }
    } else if (v.playbackRate !== s.speed) v.playbackRate = s.speed;
    if (v.ended) { stopPlay(); seekTo(kept()[0]?.start ?? 0); }
  }
  syncCam();
  draw();
  syncHead();
  requestAnimationFrame(loop);
}
function startPlay() {
  if (!kept().length) return toast(tr('Tous les passages sont supprimés.'), 'error');
  const s = P.segs[segIndexAt(v.currentTime)];
  if (!s.on || v.currentTime >= D - 0.05) { const n = P.segs.slice(segIndexAt(v.currentTime)).find((x) => x.on && x.end > v.currentTime) || kept()[0]; v.currentTime = Math.max(n.start, v.currentTime < D - 0.05 ? v.currentTime : n.start); }
  playing = true;
  v.play().catch(() => (playing = false));
  syncPlay();
}
function stopPlay() { playing = false; v.pause(); syncPlay(); }
function syncPlay() {
  setIcon($('play'), playing ? 'pause' : 'play');
  const l = tr(playing ? 'Pause (espace)' : 'Lecture (espace)');
  $('play').title = l;
  $('play').setAttribute('aria-label', l);
}
async function seekTo(t) { await seek(v, Math.min(Math.max(t, 0), D - 0.01)); draw(); syncHead(); }
$('play').addEventListener('click', () => (playing ? stopPlay() : startPlay()));

// ---------- Timeline ----------
const tracks = $('tracks');
const pct = (t) => `${(t / D) * 100}%`;
const fmt = (s) => { s = Math.max(0, s); return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`; };
function tAt(clientX) {
  const r = $('segs').getBoundingClientRect();
  return Math.min(Math.max((clientX - r.left) / r.width, 0), 1) * D;
}
function syncHead() {
  $('playhead').style.left = pct(v.currentTime);
  $('time').textContent = `${fmt(srcToOut(v.currentTime))} / ${fmt(outDuration())}`;
}

function ruler() {
  const w = tracks.clientWidth || 800;
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const step = steps.find((s) => (s / D) * w >= 70) || 600;
  const marks = [];
  for (let t = 0; t <= D; t += step) marks.push(Object.assign(document.createElement('span'), { textContent: fmt(t), style: `left:${pct(t)}` }));
  $('ruler').replaceChildren(...marks);
}

function renderSegs() {
  const box = $('segs');
  const kids = [];
  P.segs.forEach((s, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `st-seg${s.on ? '' : ' off'}${sel?.kind === 'seg' && sel.i === i ? ' sel' : ''}`;
    b.style.left = pct(s.start);
    b.style.width = pct(s.end - s.start);
    b.dataset.seg = i;
    const label = `${tr(s.on ? 'Passage' : 'Passage supprimé')} ${fmt(s.start)}–${fmt(s.end)}${s.speed !== 1 ? ` ×${s.speed}` : ''}`;
    b.title = label;
    b.setAttribute('aria-label', label);
    if (s.speed !== 1 && s.on) b.append(Object.assign(document.createElement('span'), { className: 'sp', textContent: `×${String(s.speed).replace('.', ',')}` }));
    kids.push(b);
    // Poignée entre deux passages : déplace la coupe.
    if (i > 0) {
      const h = document.createElement('div');
      h.className = 'st-handle';
      h.style.left = pct(s.start);
      h.dataset.cut = i;
      h.title = tr('Déplacer la coupe');
      // Recoller : enlève la coupe, les deux passages n'en font plus qu'un.
      const j = document.createElement('button');
      j.type = 'button';
      j.className = 'st-join';
      j.dataset.join = i;
      j.title = tr('Recoller les deux passages');
      j.setAttribute('aria-label', j.title);
      j.append(svg('link'));
      h.append(j);
      kids.push(h);
    }
  });
  box.replaceChildren(...kids);
}

function renderLayer(kind) {
  const L = LAYERS[kind], list = L.list();
  // Blocs qui se chevauchent : chacun sur sa ligne, dans la hauteur de la piste.
  const lane = [], ends = [];
  [...list.keys()].sort((a, b) => list[a].start - list[b].start).forEach((i) => {
    let k = ends.findIndex((e) => e <= list[i].start + 0.001);
    if (k < 0) k = ends.length;
    ends[k] = list[i].end;
    lane[i] = k;
  });
  const n = Math.max(1, ends.length);
  $(L.box).replaceChildren(...list.map((it, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `st-item st-${kind}${sel?.kind === kind && sel.i === i ? ' sel' : ''}`;
    b.style.left = pct(it.start);
    b.style.width = pct(it.end - it.start);
    if (n > 1) { b.style.top = `calc(3px + ${lane[i]} * (100% - 6px) / ${n})`; b.style.bottom = 'auto'; b.style.height = `calc((100% - 6px) / ${n} - 1px)`; }
    b.dataset.layer = kind;
    b.dataset.i = i;
    setIcon(b, L.icon(it), L.badge(it));
    const label = `${L.label(it)} ${fmt(it.start)}–${fmt(it.end)}`;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.append(Object.assign(document.createElement('span'), { className: 'zh l' }), Object.assign(document.createElement('span'), { className: 'zh r' }));
    return b;
  }));
}
const renderLayers = () => Object.keys(LAYERS).forEach(renderLayer);

// Miniatures de la vidéo (une deuxième vidéo, pour ne pas déranger l'aperçu).
async function renderStrip() {
  const cv = $('strip');
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  const dpr = devicePixelRatio || 1;
  cv.width = w * dpr; cv.height = h * dpr;
  const ctx = cv.getContext('2d');
  const tw = h * dpr * VW / VH, n = Math.ceil(cv.width / tw);
  const v2 = await loadVideo(srcUrl);
  for (let i = 0; i < n; i++) {
    await seek(v2, Math.min(D - 0.05, ((i + 0.5) / n) * D));
    ctx.drawImage(v2, i * tw, 0, tw, cv.height);
  }
  v2.removeAttribute('src');
  v2.load();
  v2.remove();
}
// Son décodé une fois (8 kHz, une voie) : forme d'onde et détection des silences.
let audio8k = null;
async function decodeAudio() {
  if (audio8k) return audio8k;
  try {
    const ac = new OfflineAudioContext(1, 1, 8000);
    audio8k = (await ac.decodeAudioData(await src.arrayBuffer())).getChannelData(0);
  } catch { audio8k = new Float32Array(0); } // vidéo sans son
  return audio8k;
}
let peaks = null;
async function renderWave() {
  const cv = $('wave');
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w) return;
  const dpr = devicePixelRatio || 1;
  cv.width = w * dpr; cv.height = h * dpr;
  if (!peaks) {
    const d = await decodeAudio();
    if (!d.length) peaks = new Float32Array(0);
    else {
      const N = 2000, step = Math.max(1, Math.floor(d.length / N));
      peaks = new Float32Array(N);
      for (let i = 0; i < N; i++) { let m = 0; for (let j = i * step; j < (i + 1) * step && j < d.length; j += 4) m = Math.max(m, Math.abs(d[j])); peaks[i] = m; }
      const max = Math.max(...peaks) || 1;
      for (let i = 0; i < N; i++) peaks[i] /= max;
    }
  }
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#fb923c';
  const bw = 2 * dpr;
  for (let x = 0; x < cv.width; x += bw + dpr) {
    const p = peaks[Math.floor((x / cv.width) * peaks.length)] || 0;
    const bh = Math.max(dpr, p * cv.height * 0.9);
    ctx.fillRect(x, (cv.height - bh) / 2, bw, bh);
  }
}

// Glisser : coupes, zooms, tête de lecture.
let drag = null;
tracks.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const join = e.target.closest('[data-join]');
  if (join) { e.preventDefault(); return joinAt(+join.dataset.join); }
  const cut = e.target.closest('[data-cut]');
  const lb = e.target.closest('[data-layer]');
  const t = tAt(e.clientX);
  if (cut) {
    drag = { kind: 'cut', i: +cut.dataset.cut };
  } else if (lb) {
    const kind = lb.dataset.layer, i = +lb.dataset.i, it = items(kind)[i];
    sel = { kind, i };
    const edge = e.target.classList.contains('l') ? 'l' : e.target.classList.contains('r') ? 'r' : 'm';
    drag = { kind: 'layer', layer: kind, i, edge, t0: t, start: it.start, end: it.end, keys: it.keys ? structuredClone(it.keys) : null };
    refresh();
  } else {
    if (playing) stopPlay();
    const si = e.target.closest('[data-seg]');
    sel = si ? { kind: 'seg', i: +si.dataset.seg } : null;
    drag = { kind: 'head' };
    seekTo(t);
    refresh();
  }
  tracks.setPointerCapture(e.pointerId);
  e.preventDefault();
});
tracks.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const t = tAt(e.clientX);
  if (drag.kind === 'head') seekTo(t);
  else if (drag.kind === 'cut') {
    const a = P.segs[drag.i - 1], b = P.segs[drag.i];
    const x = Math.min(Math.max(t, a.start + 0.2), b.end - 0.2);
    a.end = b.start = x;
    renderSegs();
    seekTo(x);
  } else if (drag.kind === 'layer') {
    const z = items(drag.layer)[drag.i], d = t - drag.t0;
    if (drag.edge === 'm') {
      const len = drag.end - drag.start;
      z.start = clamp(drag.start + d, 0, D - len);
      z.end = z.start + len;
      // Zoom qui suit les clics : ses points se déplacent avec lui.
      if (drag.keys) z.keys = drag.keys.map((k) => ({ ...k, t: k.t + (z.start - drag.start) }));
    } else if (drag.edge === 'l') z.start = clamp(drag.start + d, 0, z.end - 0.5);
    else z.end = clamp(drag.end + d, z.start + 0.5, D);
    renderLayer(drag.layer);
    seekTo(drag.edge === 'r' ? z.end : z.start);
  }
});
const endDrag = () => { if (drag && drag.kind !== 'head') commit(); drag = null; };
tracks.addEventListener('pointerup', endDrag);
tracks.addEventListener('pointercancel', endDrag);
$('ruler').addEventListener('pointerdown', (e) => { if (playing) stopPlay(); seekTo(tAt(e.clientX)); });
// Clavier sur un passage ou un zoom (Entrée / espace : sélection).
tracks.addEventListener('click', (e) => {
  if (e.detail !== 0) return; // souris : déjà traité
  const jb = e.target.closest('[data-join]');
  if (jb) return joinAt(+jb.dataset.join);
  const si = e.target.closest('[data-seg]'), lb = e.target.closest('[data-layer]');
  if (si) { sel = { kind: 'seg', i: +si.dataset.seg }; seekTo(P.segs[sel.i].start); }
  else if (lb) { sel = { kind: lb.dataset.layer, i: +lb.dataset.i }; seekTo(selItem().start); }
  refresh();
});

// ---------- Actions ----------
function split() {
  const t = v.currentTime, i = segIndexAt(t), s = P.segs[i];
  if (t - s.start < 0.2 || s.end - t < 0.2) return toast(tr('Placez le curseur plus loin d\'une coupe existante.'));
  P.segs.splice(i, 1, { ...s, end: t }, { ...s, start: t });
  sel = { kind: 'seg', i: i + 1 };
  commit();
}
// Recolle le passage i au précédent : la coupe disparaît. Un passage supprimé recollé à un passage gardé est remis.
function joinAt(i) {
  const a = P.segs[i - 1], b = P.segs[i];
  if (!a || !b) return;
  P.segs.splice(i - 1, 2, { ...a, end: b.end, on: a.on || b.on });
  sel = { kind: 'seg', i: i - 1 };
  commit();
  toast(tr('Passages recollés'));
}
function addZoom() {
  const t = v.currentTime;
  const start = Math.min(t, Math.max(0, D - 2)), end = Math.min(D, start + 2.5);
  if (P.zooms.some((z) => start < z.end && end > z.start)) return toast(tr('Un zoom existe déjà à cet endroit.'));
  P.zooms.push({ start, end, scale: 1.8, x: 0.5, y: 0.5 });
  P.zooms.sort((a, b) => a.start - b.start);
  sel = { kind: 'zoom', i: P.zooms.findIndex((z) => z.start === start) };
  commit();
}
// Ajoute un calque (flou, texte, flèche) au curseur et le sélectionne : on le place ensuite sur l'aperçu.
function addLayer(kind, it) {
  const start = Math.min(v.currentTime, Math.max(0, D - 1)), end = Math.min(D, start + 3);
  const list = items(kind);
  list.push({ start, end, ...it });
  sel = { kind, i: list.length - 1 };
  commit();
}
const addBlur = () => addLayer('blur', { x: 0.35, y: 0.42, w: 0.3, h: 0.12 });
const addText = () => addLayer('note', { type: 'text', x: 0.5, y: 0.2, text: tr('Votre texte'), color: NOTE_COLORS[0], size: 1 });
const addArrow = () => addLayer('note', { type: 'arrow', x: 0.38, y: 0.32, x2: 0.52, y2: 0.48, color: NOTE_COLORS[0], size: 1 });

// Zooms automatiques : un zoom par groupe de clics rapprochés, qui suit les clics du groupe.
function autoZooms() {
  if (!clicks.length) return toast(tr('Aucun clic enregistré dans cette vidéo.'));
  const groups = [];
  for (const k of [...clicks].sort((a, b) => a.t - b.t)) {
    const g = groups.at(-1);
    if (g && k.t - g.at(-1).t < 2.5) g.push(k); else groups.push([k]);
  }
  let n = 0;
  for (const g of groups) {
    const start = Math.max(0, g[0].t - 0.7), end = Math.min(D, g.at(-1).t + 1.6);
    if (end - start < 1 || P.zooms.some((z) => start < z.end && end > z.start)) continue;
    const xs = g.map((k) => k.x), ys = g.map((k) => k.y);
    const spread = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
    P.zooms.push({ start, end, scale: spread > 0.4 ? 1.4 : spread > 0.2 ? 1.6 : 1.8, x: g[0].x, y: g[0].y, keys: g.length > 1 ? g.map(({ t, x, y }) => ({ t, x, y })) : null, auto: true });
    n++;
  }
  if (!n) return toast(tr('Les clics sont déjà couverts par des zooms.'));
  P.zooms.sort((a, b) => a.start - b.start);
  sel = null;
  commit();
  toast(`${n} ${tr(n > 1 ? 'zooms ajoutés' : 'zoom ajouté')}`);
}

// Coupe [a, b] : découpe les passages à ces deux instants et supprime ce qui est entre les deux.
function splitAt(t) {
  const i = segIndexAt(t), s = P.segs[i];
  if (t - s.start > 0.05 && s.end - t > 0.05) P.segs.splice(i, 1, { ...s, end: t }, { ...s, start: t });
}
function cutRange(a, b) {
  splitAt(a); splitAt(b);
  let hit = false;
  for (const s of P.segs) if (s.on && s.start >= a - 0.01 && s.end <= b + 0.01) { s.on = false; hit = true; }
  return hit;
}
// Silences : passages où le son reste sous le seuil plus de 0,7 s (on garde 0,2 s de chaque côté).
async function cutSilences() {
  const d = await decodeAudio();
  if (!d.length) return toast(tr('Cette vidéo n\'a pas de son.'));
  const W = 400, n = Math.floor(d.length / W), rms = new Float32Array(n);
  for (let i = 0; i < n; i++) { let q = 0; for (let j = i * W; j < (i + 1) * W; j++) q += d[j] * d[j]; rms[i] = Math.sqrt(q / W); }
  const sorted = [...rms].sort((a, b) => a - b), peak = sorted[Math.floor(n * 0.98)] || 0;
  if (!peak) return toast(tr('Cette vidéo n\'a pas de son.'));
  const thr = Math.max(sorted[Math.floor(n * 0.1)] * 2.5, peak * 0.05);
  const step = W / 8000, ranges = [];
  let from = -1;
  for (let i = 0; i <= n; i++) {
    const quiet = i < n && rms[i] < thr;
    if (quiet && from < 0) from = i;
    if (!quiet && from >= 0) { if ((i - from) * step >= 0.7) ranges.push([from * step, i * step]); from = -1; }
  }
  const before = JSON.stringify(P.segs);
  let count = 0;
  for (const [a, b] of ranges) if (b - a - 0.4 >= 0.3 && cutRange(a + 0.2, Math.min(b - 0.2, D))) count++;
  if (!kept().length) { P.segs = JSON.parse(before); return toast(tr('Toute la vidéo est silencieuse.'), 'error'); }
  if (!count) return toast(tr('Aucun silence de plus de 0,7 s.'));
  sel = null;
  commit();
  toast(`${count} ${tr(count > 1 ? 'silences coupés' : 'silence coupé')} (${tr('Annuler')} : ⌘Z)`);
}

function removeSel() {
  if (!sel) return;
  if (sel.kind !== 'seg') { items(sel.kind).splice(sel.i, 1); sel = null; }
  else {
    const s = P.segs[sel.i];
    if (s.on && kept().length === 1) return toast(tr('Gardez au moins un passage.'), 'error');
    s.on = !s.on;
  }
  commit();
}
// Capture d'écran : l'image affichée (fond, marges et zoom compris) devient une photo dans la galerie.
async function screenshot() {
  draw();
  const blob = await new Promise((r) => view.toBlob(r, 'image/png'));
  if (!blob) return toast(tr('Capture impossible'), 'error');
  const at = fmt(srcToOut(v.currentTime));
  const shot = {
    id: newId(),
    title: `${c.title} — ${tr('image à')} ${at}`.slice(0, 300),
    sourceUrl: '',
    mode: 'video-frame',
    width: view.width,
    height: view.height,
    size: blob.size,
    createdAt: new Date().toISOString(),
    blob,
    thumb: await makeThumb(view),
  };
  await addCapture(shot);
  await saveCapture(shot, { fallback: true }).catch((e) => console.warn('LocalShot enregistrement :', e));
  toast(`${tr('Capture d\'écran enregistrée dans la galerie')} (${at})`);
}
$('shot').addEventListener('click', screenshot);
$('split').addEventListener('click', split);
$('addZoom').addEventListener('click', addZoom);
$('addBlur').addEventListener('click', addBlur);
$('addText').addEventListener('click', addText);
$('addArrow').addEventListener('click', addArrow);
$('autoZoom').addEventListener('click', autoZooms);
$('cutSil').addEventListener('click', cutSilences);
$('delLayer').addEventListener('click', removeSel);
$('segCam').addEventListener('change', (e) => { if (sel?.kind === 'seg') { P.segs[sel.i].cam = e.target.checked ? undefined : false; commit(); } });
$('noteText').addEventListener('input', (e) => { const n = selItem(); if (n?.type === 'text') { n.text = e.target.value; renderLayer('note'); draw(); } });
$('noteText').addEventListener('change', commit);
$('noteSize').addEventListener('input', (e) => { const n = selItem(); if (n) { n.size = +e.target.value; draw(); } });
$('noteSize').addEventListener('change', commit);
for (const col of NOTE_COLORS) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'st-color';
  b.style.background = col;
  b.dataset.color = col;
  b.setAttribute('role', 'radio');
  b.setAttribute('aria-label', col);
  b.addEventListener('click', () => { const n = selItem(); if (n) { n.color = col; commit(); } });
  $('noteColors').append(b);
}
$('toggleSeg').addEventListener('click', removeSel);
$('joinPrev').addEventListener('click', () => sel?.kind === 'seg' && joinAt(sel.i));
$('joinNext').addEventListener('click', () => sel?.kind === 'seg' && joinAt(sel.i + 1));
$('delZoom').addEventListener('click', removeSel);
$('speed').addEventListener('change', (e) => { if (sel?.kind === 'seg') { P.segs[sel.i].speed = +e.target.value; commit(); } });
$('scale').addEventListener('input', (e) => { if (sel?.kind === 'zoom') { P.zooms[sel.i].scale = +e.target.value; renderSide(); renderLayer('zoom'); draw(); } });
$('scale').addEventListener('change', commit);
$('undo').addEventListener('click', () => travel(past, future));
$('redo').addEventListener('click', () => travel(future, past));
$('reset').addEventListener('click', () => {
  if (!confirm(tr('Effacer tout le montage (coupes, vitesses, zooms, flous, textes, caméra, style) ?'))) return;
  P = fresh(); sel = null; commit();
});

// Sur l'aperçu, selon le calque sélectionné : point de zoom (clic), zone de flou (glisser),
// position du texte (clic ou glisser), flèche (tracer du départ à la pointe).
let pdrag = null;
function viewPoint(e, g) {
  const b = view.getBoundingClientRect();
  return toVideo(g, ((e.clientX - b.left) / b.width) * view.width, ((e.clientY - b.top) / b.height) * view.height);
}
// La bulle caméra se déplace en la glissant sur l'aperçu ; lâchée près d'un coin, elle s'y range.
let cdrag = null;
const viewXY = (e) => { const b = view.getBoundingClientRect(); return [((e.clientX - b.left) / b.width) * view.width, ((e.clientY - b.top) / b.height) * view.height]; };
const onCam = (x, y) => { const b = camBox(view.width, view.height, v.currentTime); return b && Math.hypot(x - b.x - b.d / 2, y - b.y - b.d / 2) <= b.d / 2 ? b : null; };
view.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const [x, y] = viewXY(e), b = onCam(x, y);
  if (!b) return;
  e.stopImmediatePropagation();
  if (playing) stopPlay();
  cdrag = { dx: x - b.x, dy: y - b.y, pad: b.pad, d: b.d };
  view.setPointerCapture(e.pointerId);
  view.style.cursor = 'grabbing';
});
view.addEventListener('pointermove', (e) => {
  const [x, y] = viewXY(e);
  if (!cdrag) { if (!pdrag) view.style.cursor = onCam(x, y) ? 'grab' : ''; return; }
  e.stopImmediatePropagation();
  const { dx, dy, pad, d } = cdrag;
  P.cam.pos = 'free';
  P.cam.fx = clamp((x - dx - pad) / (view.width - 2 * pad - d), 0, 1);
  P.cam.fy = clamp((y - dy - pad) / (view.height - 2 * pad - d), 0, 1);
  draw();
});
const endCam = (e) => {
  if (!cdrag) return;
  e.stopImmediatePropagation();
  cdrag = null;
  view.style.cursor = '';
  const near = (f) => (f < 0.06 ? 0 : f > 0.94 ? 1 : null);
  const cx = near(P.cam.fx), cy = near(P.cam.fy);
  if (P.cam.pos === 'free' && cx !== null && cy !== null) P.cam.pos = (cy ? 'b' : 't') + (cx ? 'r' : 'l');
  commit();
};
view.addEventListener('pointerup', endCam);
view.addEventListener('pointercancel', endCam);
view.addEventListener('pointerdown', (e) => {
  const it = selItem();
  if (!it || sel.kind === 'seg' || e.button !== 0) return;
  // La géométrie dépend du zoom : on la fige à un instant où le calque est visible.
  const tt = v.currentTime >= it.start && v.currentTime <= it.end ? v.currentTime : (it.start + it.end) / 2;
  if (tt !== v.currentTime) seekTo(tt);
  const g = frameGeom(view.width, view.height, tt);
  const [x, y] = viewPoint(e, g);
  if (sel.kind === 'zoom') { it.x = x; it.y = y; it.keys = null; it.auto = false; return commit(); }
  if (sel.kind === 'blur') pdrag = { g, x0: x, y0: y, old: { ...it } };
  else if (it.type === 'arrow') { Object.assign(it, { x, y, x2: x, y2: y }); pdrag = { g }; }
  else { it.x = x; it.y = y; pdrag = { g }; }
  view.setPointerCapture(e.pointerId);
  draw();
});
view.addEventListener('pointermove', (e) => {
  if (!pdrag) return;
  const it = selItem(), [x, y] = viewPoint(e, pdrag.g);
  if (sel.kind === 'blur') Object.assign(it, { x: Math.min(x, pdrag.x0), y: Math.min(y, pdrag.y0), w: Math.abs(x - pdrag.x0), h: Math.abs(y - pdrag.y0) });
  else if (it.type === 'arrow') { it.x2 = x; it.y2 = y; }
  else { it.x = x; it.y = y; }
  draw();
});
const endView = () => {
  if (!pdrag) return;
  const it = selItem();
  // Simple clic sur un flou : on garde la zone précédente, centrée sur le clic.
  if (sel.kind === 'blur' && (it.w < 0.01 || it.h < 0.01)) {
    const o = pdrag.old;
    Object.assign(it, { w: o.w, h: o.h, x: clamp(pdrag.x0 - o.w / 2, 0, 1 - o.w), y: clamp(pdrag.y0 - o.h / 2, 0, 1 - o.h) });
  }
  if (it?.type === 'arrow' && Math.hypot(it.x2 - it.x, it.y2 - it.y) < 0.02) { it.x2 = Math.min(1, it.x + 0.12); it.y2 = Math.min(1, it.y + 0.12); }
  pdrag = null;
  commit();
};
view.addEventListener('pointerup', endView);
view.addEventListener('pointercancel', endView);

// ---------- Style ----------
for (const bg of BGS) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `st-bg${bg.id === 'none' ? ' none' : ''}`;
  b.setAttribute('role', 'radio');
  b.dataset.bg = bg.id;
  b.title = tr(bg.label);
  b.setAttribute('aria-label', tr(bg.label));
  if (bg.stops) b.style.background = `linear-gradient(135deg, ${bg.stops[0]}, ${bg.stops[1]})`;
  b.addEventListener('click', () => { P.style.bg = bg.id; commit(); });
  $('bgs').append(b);
}
$('pad').addEventListener('input', (e) => { P.style.pad = +e.target.value; renderSide(); draw(); });
$('rad').addEventListener('input', (e) => { P.style.radius = +e.target.value; renderSide(); draw(); });
$('pad').addEventListener('change', commit);
$('rad').addEventListener('change', commit);
$('shadow').addEventListener('change', (e) => { P.style.shadow = e.target.checked; commit(); });
$('aspect').addEventListener('change', (e) => { P.style.aspect = e.target.value; commit(); });
$('fit').addEventListener('change', (e) => { P.style.fit = e.target.value; commit(); });
$('subs').addEventListener('change', (e) => { P.style.subs = e.target.checked; commit(); });
// Caméra
$('camCard').hidden = !camV;
$('camOn').addEventListener('change', (e) => { P.cam.on = e.target.checked; commit(); });
$('camPos').addEventListener('change', (e) => { P.cam.pos = e.target.value; commit(); });
$('camShape').addEventListener('change', (e) => { P.cam.shape = e.target.value; commit(); });
$('camSize').addEventListener('input', (e) => { P.cam.size = +e.target.value; renderSide(); draw(); });
$('camSize').addEventListener('change', commit);
// Montage automatique
$('autoZoom').disabled = !clicks.length;
$('autoHint').textContent = clicks.length
  ? `${clicks.length} ${tr(clicks.length > 1 ? 'clics enregistrés' : 'clic enregistré')}.`
  : tr('Pour les zooms automatiques, cochez « Effet de clic » avant d\'enregistrer.');

function renderSide() {
  const st = P.style, framed = st.bg !== 'none';
  for (const b of $('bgs').children) b.setAttribute('aria-checked', String(b.dataset.bg === st.bg));
  $('pad').value = st.pad; $('rad').value = st.radius; $('shadow').checked = st.shadow;
  $('pad').disabled = $('rad').disabled = $('shadow').disabled = !framed;
  $('aspect').value = st.aspect;
  $('fit').value = st.fit;
  $('fitField').hidden = st.aspect === 'auto';
  $('subs').checked = st.subs;
  $('subs').disabled = !srcCaps.length;
  $('subsHint').hidden = !!srcCaps.length;
  if (camV) {
    $('camOn').checked = P.cam.on;
    $('camPos').value = P.cam.pos;
    $('camShape').value = P.cam.shape;
    $('camSize').value = P.cam.size;
    $('camSizeVal').textContent = `${Math.round(P.cam.size * 100)} %`;
    $('camPos').disabled = $('camShape').disabled = $('camSize').disabled = !P.cam.on;
  }
  $('padVal').textContent = `${Math.round(st.pad * 100)} %`;
  $('radVal').textContent = `${st.radius} px`;
  $('selPanel').hidden = !sel;
  $('segTools').hidden = sel?.kind !== 'seg';
  $('zoomTools').hidden = sel?.kind !== 'zoom';
  $('layerTools').hidden = sel?.kind !== 'blur' && sel?.kind !== 'note';
  view.classList.toggle('picking', !!sel && sel.kind !== 'seg');
  const it = selItem();
  const hint = sel?.kind === 'zoom' ? 'Cliquez sur l\'image pour choisir où zoomer'
    : sel?.kind === 'blur' ? 'Dessinez sur l\'image la zone à flouter'
    : it?.type === 'arrow' ? 'Tracez la flèche sur l\'image, du départ vers la pointe'
    : sel?.kind === 'note' ? 'Cliquez sur l\'image pour placer le texte' : '';
  $('focusHint').hidden = !hint;
  $('focusHint').textContent = tr(hint);
  if (sel?.kind === 'seg') {
    const s = P.segs[sel.i];
    $('selTitle').textContent = `${tr(s.on ? 'Passage' : 'Passage supprimé')} ${fmt(s.start)}–${fmt(s.end)}`;
    $('speed').value = String(s.speed);
    $('speed').disabled = !s.on;
    setIcon($('toggleSeg'), s.on ? 'trash' : 'undo', tr(s.on ? 'Supprimer ce passage' : 'Remettre ce passage'));
    $('joinPrev').hidden = sel.i === 0;
    $('joinNext').hidden = sel.i === P.segs.length - 1;
    $('segCamField').hidden = !camV || !s.on;
    $('segCam').checked = s.cam !== false;
  } else if (sel?.kind === 'zoom') {
    const z = P.zooms[sel.i];
    $('selTitle').textContent = `${tr('Zoom')} ${fmt(z.start)}–${fmt(z.end)}`;
    $('scale').value = z.scale;
    $('scaleVal').textContent = `×${String(z.scale).replace('.', ',')}`;
    $('followHint').hidden = !z.keys;
  } else if (it) {
    $('selTitle').textContent = `${LAYERS[sel.kind].label(it)} ${fmt(it.start)}–${fmt(it.end)}`;
    const note = sel.kind === 'note';
    $('noteFields').hidden = !note;
    $('noteTextField').hidden = it.type !== 'text';
    if (note) {
      if (document.activeElement !== $('noteText')) $('noteText').value = it.text || '';
      $('noteSize').value = it.size;
      for (const b of $('noteColors').children) b.setAttribute('aria-checked', String(b.dataset.color === it.color));
    }
    setIcon($('delLayer'), 'trash', tr(sel.kind === 'blur' ? 'Supprimer ce flou' : it.type === 'arrow' ? 'Supprimer cette flèche' : 'Supprimer ce texte'));
  }
  $('undo').disabled = !past.length;
  $('redo').disabled = !future.length;
}

function refresh() {
  sizeView();
  renderSegs();
  renderLayers();
  renderSide();
  draw();
  syncHead();
}

// ---------- Clavier ----------
addEventListener('keydown', (e) => {
  if (e.target.closest('input, select, textarea') || !$('exporting').hidden) return;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); return e.shiftKey ? travel(future, past) : travel(past, future); }
  if (mod) return;
  if (e.key === ' ' && !e.target.closest('button')) { e.preventDefault(); playing ? stopPlay() : startPlay(); }
  else if (e.key === 's' || e.key === 'S') split();
  else if (e.key === 'z' || e.key === 'Z') addZoom();
  else if (e.key === 'b' || e.key === 'B') addBlur();
  else if (e.key === 't' || e.key === 'T') addText();
  else if (e.key === 'f' || e.key === 'F') addArrow();
  else if (e.key === 'c' || e.key === 'C') screenshot();
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeSel(); }
  else if (e.key === 'ArrowLeft') seekTo(v.currentTime - 1);
  else if (e.key === 'ArrowRight') seekTo(v.currentTime + 1);
  else if (e.key === 'Escape') { sel = null; refresh(); }
});
addEventListener('beforeunload', (e) => { if (!$('exporting').hidden) e.preventDefault(); });

// ---------- Export ----------
function pickMime() {
  return ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm']
    .find((m) => MediaRecorder.isTypeSupported(m)) || '';
}
let abortExport = null;
$('expAbort').addEventListener('click', () => abortExport?.());

$('export').addEventListener('click', async () => {
  const parts = kept();
  if (!parts.length) return toast(tr('Tous les passages sont supprimés.'), 'error');
  stopPlay();
  $('exporting').hidden = false;
  exporting = true;
  $('expProgress').value = 0;
  const total = outDuration();
  const ve = await loadVideo(srcUrl);
  const ce = camV && P.cam.on ? await loadVideo(camUrl).catch(() => null) : null;
  if (ce) ce.muted = true;
  const cv = document.createElement('canvas');
  [cv.width, cv.height] = outSize();
  const ctx = cv.getContext('2d');
  // Le son passe seulement vers l'enregistreur : on n'entend rien pendant l'export.
  const ac = new AudioContext();
  const dest = ac.createMediaStreamDestination();
  ac.createMediaElementSource(ve).connect(dest);
  await ac.resume().catch(() => {});
  const stream = new MediaStream([cv.captureStream(30).getVideoTracks()[0], ...dest.stream.getAudioTracks()]);
  const mime = pickMime();
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6_000_000, audioBitsPerSecond: 128_000 });
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise((r) => (rec.onstop = r));
  let cancelled = false, thumb = null, done = 0;

  try {
    for (const s of parts) {
      if (cancelled) break;
      await seek(ve, s.start);
      ve.playbackRate = s.speed;
      if (ce) { if (s.start < camD) await seek(ce, s.start); ce.playbackRate = s.speed; }
      render(ctx, cv.width, cv.height, ve, s.start, ce);
      if (!thumb) thumb = await makeThumb(cv).catch(() => null);
      if (rec.state === 'inactive') rec.start(1000); else rec.resume();
      await new Promise((resolve, reject) => {
        abortExport = () => { cancelled = true; ve.pause(); ce?.pause(); resolve(); };
        const tick = (_, meta) => {
          if (cancelled) return;
          const t = meta?.mediaTime ?? ve.currentTime;
          if (ce && t < camD - 0.05) {
            if (!ce.seeking && Math.abs(ce.currentTime - t) > 0.25) ce.currentTime = t;
            if (ce.paused) ce.play().catch(() => {});
          }
          render(ctx, cv.width, cv.height, ve, t, ce);
          $('expProgress').value = Math.min(1, (done + (t - s.start) / s.speed) / total);
          if (t >= s.end - 0.01 || ve.ended) { ve.pause(); resolve(); } else ve.requestVideoFrameCallback(tick);
        };
        ve.addEventListener('ended', () => resolve(), { once: true });
        ve.requestVideoFrameCallback(tick);
        ve.play().catch(reject);
        if (ce && s.start < camD) ce.play().catch(() => {});
      });
      ce?.pause();
      if (rec.state === 'recording') rec.pause();
      done += (s.end - s.start) / s.speed;
    }
    if (rec.state !== 'inactive') rec.stop();
    await stopped;
    if (cancelled) return toast(tr('Export annulé'));
    const type = mime.split(';')[0] || 'video/webm';
    const blob = new Blob(chunks, { type });
    // Sous-titres : recalés sur la vidéo montée, ceux des passages supprimés disparaissent.
    const captions = srcCaps.length
      ? srcCaps.map((q) => {
        const i = segIndexAt(q.start);
        return P.segs[i]?.on ? { ...q, start: srcToOut(q.start), end: srcToOut(Math.min(q.end, P.segs[i].end)) } : null;
      }).filter((q) => q && q.end > q.start)
      : c.captions;
    clearTimeout(draftTimer);
    c = await updateCapture(id, {
      blob, size: blob.size, mime: type, duration: total, width: cv.width, height: cv.height, thumb: thumb || c.thumb,
      original: c.original || c.blob, editSource: src,
      originalMeta: c.originalMeta || { duration: c.duration, mime: c.mime, width: c.width, height: c.height, thumb: c.thumb, captions: c.captions },
      edit: P, draft: null, captions, editedAt: new Date().toISOString(), savedAt: null,
    });
    // Le fichier monté est aussi écrit sur l'ordinateur (Téléchargements/LocalShot ou le dossier choisi),
    // à la place de l'ancien fichier de cette vidéo s'il y en avait un.
    await saveCapture(c, { fallback: true }).catch((e) => console.warn('LocalShot enregistrement :', e));
    // L'export est fini : on lève la garde avant de partir, sinon Chrome demande « Quitter le site ? ».
    $('exporting').hidden = true;
    exporting = false;
    location.href = `viewer.html?id=${encodeURIComponent(id)}`;
  } catch (e) {
    console.warn('LocalShot export :', e);
    toast(`${tr('Échec de l\'export')} : ${e.message}`, 'error');
  } finally {
    abortExport = null;
    ac.close().catch(() => {});
    for (const x of [ve, ce]) { if (!x) continue; x.removeAttribute('src'); x.load(); x.remove(); }
    $('exporting').hidden = true;
    exporting = false;
  }
});

// ---------- Démarrage ----------
v.muted = false;
await seekTo(0);
refresh();
ruler();
requestAnimationFrame(loop);
renderStrip();
renderWave();
let rz;
new ResizeObserver(() => { clearTimeout(rz); rz = setTimeout(() => { ruler(); renderStrip(); renderWave(); }, 200); }).observe(tracks);
