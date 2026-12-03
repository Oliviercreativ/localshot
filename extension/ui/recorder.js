// Enregistreur vidéo façon Loom : tout se passe dans cette fenêtre de l'extension.
// getDisplayMedia (choix onglet / fenêtre / écran) + micro + bulle caméra → MediaRecorder → IndexedDB.
import { addCapture, newId } from '../db.js';
import { EN, tr } from './i18n.js';
import { mountBar, ACTIVE, paintMeter } from './recbar.js';
import { setIcon } from './icons.js';
import { deviceSelect, readPrefs } from './recopts.js';

const $ = (id) => document.getElementById(id);
const MIME = [
  'video/mp4;codecs=avc1.640028,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4;codecs=avc1,opus',
  'video/mp4',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
].find((t) => MediaRecorder.isTypeSupported(t));

// ---------- Préférences ----------
// Les mêmes choix sont proposés dans le popup et le panneau latéral (recopts.js) : ils partagent ces préférences.
const prefs = { mic: true, sys: true, clicks: false, cam: false, ...JSON.parse(localStorage.getItem('rec-prefs') || '{}') };
const AUTO = new URLSearchParams(location.search).has('auto'); // lancé depuis le popup ou le panneau : choix de Chrome tout de suite
$('mic').checked = prefs.mic;
$('sys').checked = prefs.sys;
$('cam').checked = AUTO && prefs.cam; // la caméra s'ouvre au clic sur « Choisir quoi enregistrer »
const savePrefs = () => localStorage.setItem('rec-prefs', JSON.stringify({ ...readPrefs(), mic: $('mic').checked, sys: $('sys').checked, clicks: $('clicks').checked, cam: $('cam').checked }));
// Choix du micro et de la caméra, sous leurs cases (visibles dès que Chrome donne le nom des appareils).
const micSel = deviceSelect('audioinput', 'micId', 'dev');
const camSel = deviceSelect('videoinput', 'camId', 'dev');
$('mic').closest('label').after(micSel);
$('cam').closest('label').after(camSel);
const pick = (key) => { const id = readPrefs()[key]; return id ? { deviceId: { ideal: id } } : {}; };
// Autre caméra choisie pendant que la bulle est ouverte : on la remplace.
camSel.addEventListener('change', () => { if (cam && state === 'idle') { stopCam(true); openBubble(); } });
$('mic').addEventListener('change', savePrefs);
$('sys').addEventListener('change', savePrefs);

// ---------- Effet de clic ----------
// Sans rien demander : le script n'est mis que dans l'onglet où l'enregistrement a été lancé (icône LocalShot ou
// raccourci), grâce à l'accès temporaire « activeTab » que Chrome donne à ce moment-là, valable tant qu'on reste
// sur le même site. Avec l'accès à tous les sites (facultatif, dans les Réglages), il est mis dans tous les onglets.
// Dans les deux cas, il n'est présent que pendant l'enregistrement, puis retiré.
const PAGES = { origins: ['http://*/*', 'https://*/*'] };
// Accès aux pages (facultatif) : demandé pour l'effet de clic, ou au premier outil d'annotation choisi.
let pagesOk = false;
const syncPages = () => chrome.permissions.contains(PAGES).then((ok) => (pagesOk = ok)).catch(() => {});
chrome.permissions.onAdded?.addListener(syncPages);
chrome.permissions.onRemoved?.addListener(syncPages);
syncPages();
$('clicks').checked = prefs.clicks;
$('clicks').addEventListener('change', savePrefs);
// Onglet où l'enregistrement est lancé : retenu tout de suite, tant que l'accès « activeTab » est valable.
const LAUNCH_TAB = Number(new URLSearchParams(location.search).get('tab')) || null;
let launchTab = null;
async function rememberTab() {
  if (LAUNCH_TAB && !launchTab) return void (launchTab = { id: LAUNCH_TAB });
  const [t, self] = await Promise.all([activeTab(), chrome.tabs.getCurrent()]).catch(() => []);
  if (t && t.id !== self?.id && state === 'idle') launchTab = t;
}

// ---------- Annotations pendant l'enregistrement ----------
// Les outils sont toujours proposés pendant l'enregistrement. draw.js n'est injecté que dans l'onglet affiché
// quand vous choisissez un outil. L'accès aux pages, demandé à ce moment-là, est rendu à la fin de l'enregistrement.
let drawing = null; // { tool, color } pendant l'enregistrement
let drawGranted = false; // accès accordé pour les annotations de cet enregistrement
let note = null, noteTimer; // message court affiché dans la barre et le panneau
const drawnTabs = new Set();
function say(text) {
  note = text;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => { note = null; renderBar(); }, 4000);
  renderBar();
}

// Fenêtre Chrome où dessiner : celle d'où l'enregistrement a été lancé, puis la dernière fenêtre normale utilisée.
let targetWin = Number(new URLSearchParams(location.search).get('win')) || null;
chrome.windows.onFocusChanged.addListener(async (wid) => {
  if (wid < 0) return;
  const w = await chrome.windows.get(wid).catch(() => null);
  // La barre flottante est vue par Chrome comme une fenêtre normale, mais toujours au premier plan : on l'ignore.
  if (w?.type === 'normal' && !w.alwaysOnTop) targetWin = wid;
});
async function activeTab() {
  let win = targetWin;
  if (!win) {
    const all = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
    win = (all.find((w) => w.focused && !w.alwaysOnTop) || all.find((w) => !w.alwaysOnTop))?.id;
  }
  if (!win) return null;
  const [tab] = await chrome.tabs.query({ active: true, windowId: win }).catch(() => []);
  return tab || null;
}

// Appelé juste après un clic (barre flottante ou panneau) : la demande d'autorisation doit partir tout de suite.
function setDraw(tool, color) {
  if (!drawing) return;
  drawing = { tool: tool || null, color: color || drawing.color };
  renderBar();
  if (!tool) return applyDraw();
  if (pagesOk) return applyDraw();
  chrome.permissions.request(PAGES).then((ok) => {
    if (!ok) { drawing.tool = null; return say('Chrome n\'a pas autorisé LocalShot à dessiner sur les pages.'); }
    pagesOk = drawGranted = true;
    applyDraw();
  }, (e) => { console.warn('LocalShot annotations :', e); drawing.tool = null; say('Cliquez de nouveau sur l\'outil pour autoriser le dessin.'); });
}
async function applyDraw() {
  const tab = await activeTab();
  try {
    if (!tab?.url || !/^https?:/.test(tab.url)) {
      if (drawing.tool) { drawing.tool = null; say('Ouvrez une page web dans Chrome pour dessiner dessus.'); }
      return;
    }
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['draw.js'] });
    drawnTabs.add(tab.id);
    // Les autres onglets arrêtent de capter la souris.
    for (const id of drawnTabs) if (id !== tab.id) chrome.tabs.sendMessage(id, { type: 'ls-draw', tool: null }).catch(() => {});
    await chrome.tabs.sendMessage(tab.id, { type: 'ls-draw', tool: drawing.tool, color: drawing.color });
  } catch (e) {
    console.warn('LocalShot annotations :', e);
    drawing.tool = null;
    say('Impossible de dessiner sur cette page.');
  }
}
async function clearDraw() {
  const tab = await activeTab();
  if (tab && drawnTabs.has(tab.id)) chrome.tabs.sendMessage(tab.id, { type: 'ls-draw-clear' }).catch(() => {});
}
function stopDraw() {
  for (const id of drawnTabs) chrome.tabs.sendMessage(id, { type: 'ls-draw-off' }).catch(() => {});
  drawnTabs.clear();
  drawing = null;
  // Accès accordé seulement pour dessiner : on le rend à Chrome.
  if (drawGranted) chrome.permissions.remove(PAGES).catch(() => {});
  drawGranted = false;
}

// clicksGen change à chaque arrêt : un démarrage encore en cours voit qu'il a été annulé et défait ce qu'il a fait.
let clicksGen = 0;
chrome.scripting.unregisterContentScripts({ ids: ['ls-clicks'] }).catch(() => {}); // reste d'une session interrompue
const clickTabs = new Set(); // onglets où le script a été mis sans l'accès à tous les sites
async function injectClicks(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['clicks.js'] });
  } catch {
    // Cadres d'autres sites refusés : au moins la page elle-même.
    try { await chrome.scripting.executeScript({ target: { tabId }, files: ['clicks.js'] }); } catch { return false; }
  }
  return true;
}
// Même site, nouvelle page : le script est remis. Autre site : l'accès temporaire est perdu, on le signale.
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== 'complete' || !clickTabs.has(tabId) || !['recording', 'paused', 'countdown'].includes(state)) return;
  if (!(await injectClicks(tabId))) {
    clickTabs.delete(tabId);
    say('Effet de clic arrêté : il ne suit pas un changement de site (voir Réglages).');
  }
});
async function startClicks() {
  const gen = ++clicksGen;
  const cancelled = () => gen !== clicksGen;
  if (!$('clicks').checked || cancelled()) return;
  if (!(await chrome.permissions.contains(PAGES).catch(() => false))) {
    const tab = launchTab || (await activeTab());
    if (cancelled() || !tab) return;
    if (await injectClicks(tab.id)) clickTabs.add(tab.id);
    else say('Effet de clic impossible sur cette page : lancez l\'enregistrement depuis l\'icône LocalShot ou ⌥⇧R.');
    if (cancelled()) stopClicks();
    return;
  }
  try {
    await chrome.scripting.unregisterContentScripts({ ids: ['ls-clicks'] }).catch(() => {});
    if (cancelled()) return stopClicks();
    await chrome.scripting.registerContentScripts([{ id: 'ls-clicks', matches: ['http://*/*', 'https://*/*'], js: ['clicks.js'], runAt: 'document_start', allFrames: true, persistAcrossSessions: false }]);
  } catch (e) { console.warn('LocalShot clics :', e); }
  if (cancelled()) return stopClicks();
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }).catch(() => []);
  if (cancelled()) return stopClicks();
  await Promise.all(tabs.map((t) => chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['clicks.js'] }).catch(() => {})));
  if (cancelled()) return stopClicks();
}
// Retire toujours le script (sans dépendre d'un état qui pourrait être faux) et annule un démarrage en cours.
async function stopClicks() {
  clicksGen++;
  for (const id of clickTabs) chrome.tabs.sendMessage(id, { type: 'ls-clicks-off' }).catch(() => {});
  clickTabs.clear();
  await chrome.scripting.unregisterContentScripts({ ids: ['ls-clicks'] }).catch(() => {});
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }).catch(() => []);
  for (const t of tabs) chrome.tabs.sendMessage(t.id, { type: 'ls-clicks-off' }).catch(() => {});
}

// ---------- État ----------
let state = 'idle'; // idle | ready | countdown | recording | paused | saving
let display, mic, cam, audioCtx, recorder, vTrack;
let recAudio = [], cdN = 0;
let chunks = [], startedAt = 0, pausedAt = 0, pausedTotal = 0, duration = 0, discard = false;
let thumb = null, size = { width: 0, height: 0 }, tick;
// Clics (zooms automatiques du Studio) et caméra enregistrée à part (modifiable dans le Studio).
let surface = '', clicks = [], camRec = null, camChunks = [], camDone = null;
// Niveau du micro (barres en direct) et micro coupé : la vidéo garde un silence à la place de la voix.
let meterCtx = null, analyser = null, samples = null, muted = false;
function startMeter() {
  try {
    meterCtx = new AudioContext();
    meterCtx.resume().catch(() => {});
    analyser = meterCtx.createAnalyser();
    analyser.fftSize = 1024;
    samples = new Float32Array(analyser.fftSize);
    meterCtx.createMediaStreamSource(mic).connect(analyser);
  } catch (e) { console.warn('LocalShot niveau du micro :', e); analyser = null; }
}
// 0 (silence) à 1 (fort), sur une échelle en décibels qui suit l'oreille.
function micLevel() {
  if (!analyser || muted) return 0;
  if (meterCtx.state === 'suspended') meterCtx.resume().catch(() => {});
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (const x of samples) sum += x * x;
  const db = 20 * Math.log10(Math.sqrt(sum / samples.length) || 1e-6);
  return Math.max(0, Math.min(1, (db + 55) / 45));
}
function toggleMute() {
  if (!mic) return;
  muted = !muted;
  for (const t of mic.getAudioTracks()) t.enabled = !muted;
  renderLive();
  renderBar();
}
const CAM_MIME = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
function addClick(m) {
  const [x, y] = surface === 'monitor' ? [m.sx, m.sy] : surface === 'window' ? [m.wx, m.wy] : [m.cx, m.cy];
  if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return;
  clicks.push({ t: Math.round(elapsed()) / 1000, x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000 });
}

const elapsed = () => (!startedAt ? 0 : (state === 'paused' ? pausedAt : performance.now()) - startedAt - pausedTotal);
const fmtTime = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const badge = (text, color = '#dc2626') => {
  chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  chrome.action.setBadgeText({ text }).catch(() => {});
};
const show = (id) => ['setup', 'live', 'saving'].forEach((s) => ($(s).hidden = s !== id));
function showError(msg) { $('error').textContent = msg; $('error').hidden = !msg; }

// ---------- Barre flottante et bulle caméra (Document Picture-in-Picture : toujours au premier plan) ----------
// Une seule fenêtre flottante : la bulle caméra si elle est cochée, sinon une barre seule (voir recbar.js).
let pip = null, bar = null, pipCam = false;
const status = () => ({ state, elapsed: elapsed(), count: cdN, bar: !!pip && !pipCam, draw: drawing, note, mic: !!mic, muted });
const renderBar = () => bar?.render(status());

async function openPip(withCam) {
  if (pip) return true;
  if (!('documentPictureInPicture' in window)) return false;
  try {
    pip = await documentPictureInPicture.requestWindow(withCam ? { width: 240, height: 240 } : { width: 330, height: 52 });
  } catch (e) {
    console.warn('LocalShot fenêtre flottante :', e);
    pip = null;
    return false;
  }
  pipCam = withCam;
  pip.document.documentElement.lang = EN ? 'en' : 'fr';
  bar = mountBar(pip.document, { cam: withCam, onMain: mainAction, onStop: stop, onCancel: cancelRec, onDraw: setDraw, onClear: clearDraw, onMute: toggleMute, level: micLevel });
  pip.addEventListener('pagehide', () => {
    pip = null; bar = null;
    if (pipCam) stopCam();
    pipCam = false;
    if (ACTIVE.includes(state)) renderLive();
    // Barre fermée pendant un enregistrement sans panneau latéral : on rouvre la fenêtre LocalShot pour garder les commandes.
    if (ACTIVE.includes(state)) sidePanelOpen().then((open) => open || focusSelf());
  });
  renderBar();
  return true;
}

// Barre flottante demandée depuis le panneau latéral. Chrome ne l'ouvre qu'après un clic dans cette fenêtre :
// sans clic récent, on montre la fenêtre avec son bouton « Barre flottante ».
async function detach() {
  if (await openPip(false)) return hideSelf();
  renderLive();
  focusSelf();
}
async function floatClick() {
  if (await openPip(false)) { renderLive(); hideSelf(); }
}

// Démarrer (état « prêt ») ou Pause / Reprendre.
function mainAction() { return state === 'ready' ? begin() : togglePause(); }

// Le panneau latéral est-il ouvert ? Il affiche alors les commandes, la barre flottante devient facultative.
async function sidePanelOpen() {
  try { return (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length > 0; } catch { return false; }
}

// Panneau latéral fermé pour l'enregistrement d'une fenêtre ou de l'écran. Chrome récent : sidePanel.close().
// Sinon, on le désactive le temps de l'enregistrement (il se ferme), puis on le réactive.
let panelOff = false;
async function hidePanel() {
  const win = targetWin || (await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null))?.id;
  try { if (chrome.sidePanel?.close && win) return void (await chrome.sidePanel.close({ windowId: win })); } catch (e) { console.warn('LocalShot panneau :', e); }
  try { await chrome.sidePanel.setOptions({ enabled: false }); panelOff = true; } catch (e) { console.warn('LocalShot panneau :', e); }
}
function restorePanel() {
  if (panelOff) chrome.sidePanel.setOptions({ enabled: true }).catch(() => {});
  panelOff = false;
}
chrome.sidePanel?.setOptions({ enabled: true }).catch(() => {}); // reste d'un enregistrement interrompu

// Ferme la barre seule ; la bulle caméra, elle, reste ouverte avec sa barre masquée.
function closeBar() {
  if (pip && !pipCam) pip.close();
  else renderBar();
}

async function openBubble() {
  showError('');
  await openPip(true);
  try {
    cam = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 640 }, facingMode: 'user', ...pick('camId') }, audio: false });
    camSel.refresh();
    if (bar?.video) bar.video.srcObject = cam;
    else Object.assign($('camPreview'), { srcObject: cam, hidden: false });
  } catch (e) {
    console.warn('LocalShot caméra :', e);
    closeBubble();
    showError('Caméra indisponible ou refusée.');
  }
}
function stopCam(keep = false) {
  cam?.getTracks().forEach((t) => t.stop());
  cam = null;
  if (keep) return;
  $('cam').checked = false;
  $('camPreview').hidden = true;
}
function closeBubble() { pip?.close(); pip = null; bar = null; pipCam = false; stopCam(); }
$('cam').addEventListener('change', (e) => { savePrefs(); return e.target.checked ? openBubble() : closeBubble(); });

// Remet LocalShot au premier plan. Fenêtre à part : on la ressort du Dock. Onglet (Chrome en plein écran) :
// on affiche l'onglet sans toucher à l'état de la fenêtre, pour ne pas sortir du plein écran.
async function focusSelf() {
  try {
    const w = await chrome.windows.getCurrent();
    if (w.type === 'popup') return void (await chrome.windows.update(w.id, { state: 'normal', focused: true }));
    const t = await chrome.tabs.getCurrent();
    if (t) await chrome.tabs.update(t.id, { active: true });
    await chrome.windows.update(w.id, { focused: true });
  } catch {}
}
const hideSelf = () => chrome.windows.getCurrent().then((w) => w.type === 'popup' && chrome.windows.update(w.id, { state: 'minimized' })).catch(() => {});

// ---------- Enregistrement ----------
$('start').addEventListener('click', start);
$('pause').addEventListener('click', togglePause);
$('stop').addEventListener('click', stop);
$('go').addEventListener('click', goClick);
$('float').addEventListener('click', floatClick);
$('mute').addEventListener('click', toggleMute);
$('cancel').addEventListener('click', () => {
  if (state === 'recording' || state === 'paused') {
    if (!confirm('Abandonner cet enregistrement ? La vidéo ne sera pas gardée.')) return;
  }
  cancelRec();
});
function cancelRec() { discard = true; stop(); }

// « Démarrer » dans cette fenêtre : le clic permet d'ouvrir la barre flottante (et la bulle caméra) avant de démarrer.
async function goClick() {
  if (state !== 'ready') return;
  if (!pip && !(await sidePanelOpen())) {
    if (!($('cam').checked && !cam)) await openPip(false);
  }
  // Caméra cochée : la bulle s'ouvre avec ce clic (Chrome ne l'autorise pas sans clic).
  if ($('cam').checked && !cam) await openBubble();
  renderLive();
  begin();
}

async function start() {
  if (state !== 'idle') return;
  rememberTab();
  showError('');
  // Caméra cochée mais pas encore ouverte (préférence du popup) : ce clic permet de l'ouvrir.
  if ($('cam').checked && !cam && navigator.userActivation?.isActive) await openBubble();
  $('liveHint').textContent = '';
  discard = false;
  if (!MIME) return showError('Ce navigateur ne sait pas enregistrer de vidéo.');
  const withSys = $('sys').checked;
  // Commandes : dans le panneau latéral s'il est ouvert, sinon dans une barre flottante.
  // Celle-ci s'ouvre tout de suite : Chrome ne l'autorise que juste après un clic.
  let withPanel = await sidePanelOpen();
  const hasBar = (pip && true) || (!withPanel && await openPip(false));
  try {
    display = await navigator.mediaDevices.getDisplayMedia({
      // Chrome ouvre son choix sur « Onglet Chrome » : seule la page est filmée, sans onglets ni panneau latéral.
      video: { displaySurface: 'browser', frameRate: { ideal: 30, max: 30 }, width: { max: 1920 }, height: { max: 1080 } },
      audio: withSys,
      systemAudio: withSys ? 'include' : 'exclude',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
  } catch (e) {
    console.warn('LocalShot getDisplayMedia :', e);
    if (e.name === 'NotAllowedError' && /system/i.test(e.message)) {
      showError('macOS bloque l\'enregistrement : ouvrez Réglages Système → Confidentialité et sécurité → Enregistrement de l\'écran, autorisez Google Chrome, puis relancez Chrome.');
    } else if (e.name === 'NotAllowedError') {
      showError('Enregistrement annulé. Si la fenêtre de choix (onglet / fenêtre / écran) ne s\'est pas affichée, vérifiez que Chrome a le droit d\'enregistrer l\'écran dans Réglages Système → Confidentialité et sécurité.');
    } else {
      showError(`Impossible de démarrer : ${e.message}`);
    }
    closeBar();
    show('setup');
    focusSelf();
    return;
  }

  if ($('mic').checked) {
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, ...pick('micId') } });
      micSel.refresh();
      startMeter();
    } catch {
      $('liveHint').textContent = 'Micro refusé : la vidéo est enregistrée sans votre voix.';
    }
  }

  vTrack = display.getVideoTracks()[0];
  const st = vTrack.getSettings();
  size = { width: st.width || 0, height: st.height || 0 };
  surface = st.displaySurface || 'browser';
  // Fenêtre ou écran entier : le panneau latéral serait filmé. On le ferme ; les commandes passent dans la barre
  // flottante, qui s'ouvre au clic sur « Démarrer » dans cette fenêtre. (Un onglet seul ne contient jamais le panneau.)
  if (withPanel && surface !== 'browser') {
    await hidePanel();
    withPanel = await sidePanelOpen();
    $('liveHint').textContent = `${$('liveHint').textContent} Le panneau latéral est fermé pour ne pas être filmé : cliquez sur « Démarrer », les commandes seront dans la barre flottante.`.trim();
  }
  vTrack.addEventListener('ended', stop); // bouton « Arrêter le partage » de Chrome
  if (cam && surface !== 'monitor') {
    $('liveHint').textContent = `${$('liveHint').textContent} La caméra est enregistrée à part : vous la placerez dans le Studio.`.trim();
  }

  // Mixage : son de l'onglet + micro
  const tracks = [...display.getAudioTracks(), ...(mic?.getAudioTracks() || [])];
  let audio = tracks;
  if (tracks.length > 1) {
    audioCtx = new AudioContext();
    await audioCtx.resume().catch(() => {});
    const dest = audioCtx.createMediaStreamDestination();
    for (const t of tracks) audioCtx.createMediaStreamSource(new MediaStream([t])).connect(dest);
    audio = dest.stream.getAudioTracks();
  }

  recAudio = audio;
  show('live');
  // Avec la barre flottante : on attend « Démarrer », le temps de préparer son écran.
  // Sans elle (navigateur trop ancien) : on démarre directement, comme avant.
  if (hasBar || withPanel) {
    state = 'ready';
    renderLive();
    renderBar();
    hideSelf();
  } else if ('documentPictureInPicture' in window) {
    // Lancé sans clic dans cette fenêtre (popup, panneau fermé) : la barre flottante s'ouvrira au clic sur « Démarrer ».
    state = 'ready';
    renderLive();
    focusSelf();
  } else {
    begin();
  }
}

async function begin() {
  if (state !== 'ready' && state !== 'idle') return;
  if (!display) return;
  state = 'countdown';
  renderLive();
  renderBar();
  for (let n = 3; n > 0; n--) {
    if (state !== 'countdown') return;
    $('count').textContent = n;
    $('count').hidden = false;
    cdN = n;
    renderBar();
    badge(String(n), '#f97316');
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (state !== 'countdown') return;
  $('count').textContent = '';
  $('count').hidden = true;
  cdN = 0;
  await startClicks();
  if (state !== 'countdown') return stopClicks(); // arrêté pendant la mise en place : cleanup() a déjà libéré l'écran

  drawing = { tool: null, color: '#f97316' };
  recorder = new MediaRecorder(new MediaStream([vTrack, ...recAudio]), { mimeType: MIME, videoBitsPerSecond: 4_000_000, audioBitsPerSecond: 128_000 });
  chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = finish;
  recorder.start(1000);
  clicks = [];
  // Écran entier : la bulle est déjà filmée. Sinon, la caméra est enregistrée à part pour le Studio.
  camRec = null; camChunks = [];
  if (cam && surface !== 'monitor' && CAM_MIME) {
    try {
      camRec = new MediaRecorder(cam, { mimeType: CAM_MIME, videoBitsPerSecond: 1_500_000 });
      camRec.ondataavailable = (e) => e.data.size && camChunks.push(e.data);
      camDone = new Promise((r) => (camRec.onstop = r));
      camRec.start(1000);
    } catch (e) { console.warn('LocalShot caméra :', e); camRec = null; }
  }
  startedAt = performance.now();
  pausedTotal = 0;
  state = 'recording';
  renderLive();
  renderBar();
  tick = setInterval(update, 500);
  update();
  setTimeout(grabThumb, 700);

  // On range la fenêtre pour qu'elle n'apparaisse pas dans la vidéo.
  hideSelf();
}

// Fenêtre LocalShot : quels boutons montrer selon l'état.
function renderLive() {
  const ready = state === 'ready';
  $('go').hidden = !ready;
  $('float').hidden = !!pip || !('documentPictureInPicture' in window);
  $('pause').hidden = ready || state === 'countdown';
  $('stop').hidden = ready || state === 'countdown';
  $('liveDot').classList.toggle('on', state === 'recording');
  $('cancel').hidden = false;
  $('mute').hidden = !mic || state === 'countdown';
  setIcon($('mute'), muted ? 'micOff' : 'mic');
  $('mute').title = tr(muted ? 'Réactiver le micro' : 'Couper le micro');
  $('mute').setAttribute('aria-label', $('mute').title);
  $('mute').classList.toggle('off', muted);
  $('meter').hidden = !mic;
  $('liveState').textContent = ready ? 'Prêt' : state === 'paused' ? 'En pause' : state === 'countdown' ? 'Préparez-vous…' : 'Enregistrement en cours';
  if (ready) $('timer').textContent = '0:00';
}

// Barres du niveau dans cette fenêtre, quand elle est visible.
(function meterLoop() {
  if (!document.hidden && !$('meter').hidden) paintMeter($('meter'), micLevel());
  requestAnimationFrame(meterLoop);
})();

function update() {
  const t = fmtTime(elapsed());
  $('timer').textContent = t;
  renderBar();
  if (state === 'recording') badge(t.length <= 4 ? t : 'REC');
}

function togglePause() {
  if (state === 'recording') {
    recorder.pause();
    if (camRec?.state === 'recording') camRec.pause();
    pausedAt = performance.now();
    state = 'paused';
    setIcon($('pause'), 'play', 'Reprendre');
    renderLive();
    renderBar();
    badge('II', '#64748b');
  } else if (state === 'paused') {
    pausedTotal += performance.now() - pausedAt;
    recorder.resume();
    if (camRec?.state === 'paused') camRec.resume();
    state = 'recording';
    setIcon($('pause'), 'pause', 'Pause');
    renderLive();
    renderBar();
    update();
  }
}

function stop() {
  if (state === 'recording' || state === 'paused') {
    duration = elapsed() / 1000;
    state = 'saving';
    clearInterval(tick);
    if (!discard) show('saving');
    renderBar();
    if (camRec && camRec.state !== 'inactive') camRec.stop();
    recorder.stop(); // → finish()
  } else if (state === 'countdown' || state === 'ready') {
    state = 'idle';
    cleanup();
    closeBar();
    if (discard) window.close();
    else { show('setup'); discard = false; focusSelf(); }
  } else if (state === 'idle' && discard) {
    cleanup();
    window.close();
  }
}

function cleanup() {
  restorePanel();
  stopClicks();
  stopDraw();
  for (const s of [display, mic]) s?.getTracks().forEach((t) => t.stop());
  display = mic = null;
  audioCtx?.close().catch(() => {});
  meterCtx?.close().catch(() => {});
  audioCtx = meterCtx = analyser = null;
  muted = false;
  badge('');
}

async function finish() {
  if (camRec) await Promise.race([camDone, new Promise((r) => setTimeout(r, 3000))]);
  cleanup();
  closeBubble();
  if (discard) return window.close();
  const type = MIME.split(';')[0];
  const blob = new Blob(chunks, { type });
  chunks = [];
  const camBlob = camChunks.length ? new Blob(camChunks, { type: CAM_MIME.split(';')[0] }) : null;
  camChunks = []; camRec = null;
  const createdAt = new Date();
  const rec = {
    id: newId(),
    kind: 'video',
    title: `Vidéo du ${createdAt.toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`,
    sourceUrl: '',
    mode: 'video',
    mime: type,
    width: size.width,
    height: size.height,
    duration,
    size: blob.size,
    createdAt: createdAt.toISOString(),
    blob,
    thumb,
    ...(clicks.length ? { clicks } : {}),
    ...(camBlob ? { cam: camBlob } : {}),
  };
  try {
    await addCapture(rec);
    await chrome.tabs.create({ url: chrome.runtime.getURL(`ui/viewer.html?id=${rec.id}`) });
  } catch (e) {
    // Stockage impossible : on télécharge directement le fichier pour ne rien perdre.
    console.warn('LocalShot: stockage impossible, téléchargement direct.', e);
    const url = URL.createObjectURL(blob);
    const stamp = rec.createdAt.replace(/[:.]/g, '-').slice(0, 19);
    await chrome.downloads.download({ url, filename: `LocalShot/video-${stamp}.${type === 'video/mp4' ? 'mp4' : 'webm'}` });
    await new Promise((r) => setTimeout(r, 3000));
  }
  window.close();
}

// Miniature (image de la 1re seconde), 480×300, recadrée au centre
async function grabThumb() {
  try {
    if (!vTrack || vTrack.readyState !== 'live') return;
    const bmp = await new ImageCapture(vTrack).grabFrame();
    const W = 480, H = 300;
    const s = Math.max(W / bmp.width, H / bmp.height);
    const c = new OffscreenCanvas(W, H);
    c.getContext('2d').drawImage(bmp, (W - bmp.width * s) / 2, (H - bmp.height * s) / 2, bmp.width * s, bmp.height * s);
    thumb = await c.convertToBlob({ type: 'image/webp', quality: 0.8 });
    if (!size.width) size = { width: bmp.width, height: bmp.height };
  } catch (e) {
    console.warn('LocalShot miniature :', e);
  }
}

// ---------- Pilotage depuis le popup, le raccourci ou le service worker ----------
chrome.runtime.onMessage.addListener((msg, _sender, send) => {
  if (msg?.type === 'ls-click') { if (state === 'recording' && _sender.tab?.active) addClick(msg); }
  else if (msg?.type === 'rec-status') send(status());
  else if (msg?.type === 'rec-level') send(micLevel());
  else if (msg?.type === 'rec-mute') { toggleMute(); send(status()); }
  else if (msg?.type === 'rec-main') mainAction();
  else if (msg?.type === 'rec-cancel') cancelRec();
  else if (msg?.type === 'rec-detach') detach();
  else if (msg?.type === 'rec-draw') setDraw(msg.tool, msg.color);
  else if (msg?.type === 'rec-draw-clear') clearDraw();
  else if (msg?.type === 'rec-draw-granted') { pagesOk = true; if (drawing) drawGranted = true; }
  else if (msg?.type === 'rec-undock') closeBar();
  else if (msg?.type === 'rec-stop') stop();
  else if (msg?.type === 'rec-start') begin();
  else if (msg?.type === 'rec-focus') focusSelf();
  else if (msg?.type === 'rec-choose' && state === 'idle') { syncPrefs(); focusSelf(); start(); }
});

addEventListener('beforeunload', (e) => {
  if (['ready', 'countdown', 'recording', 'paused'].includes(state)) e.preventDefault();
});
addEventListener('pagehide', () => { if (state !== 'saving') badge(''); restorePanel(); stopClicks(); stopDraw(); pip?.close(); });

// Préférences changées dans le popup ou le panneau latéral pendant que cette fenêtre est ouverte.
function syncPrefs() {
  const p = JSON.parse(localStorage.getItem('rec-prefs') || '{}');
  if ('mic' in p) $('mic').checked = p.mic;
  if ('sys' in p) $('sys').checked = p.sys;
  if ('clicks' in p) $('clicks').checked = p.clicks;
}
addEventListener('storage', (e) => e.key === 'rec-prefs' && syncPrefs());

// Lancé depuis le popup ou le panneau latéral : on passe directement au choix de Chrome.
// La bulle caméra, qui demande un clic, s'ouvrira avec « Démarrer ».
if (AUTO) {
  show('live');
  $('go').hidden = $('pause').hidden = $('stop').hidden = $('float').hidden = true;
  $('timer').textContent = '0:00';
  $('liveState').textContent = 'Choisissez quoi enregistrer dans la fenêtre de Chrome…';
  start();
}
