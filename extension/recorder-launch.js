// Ouverture / pilotage de la fenêtre d'enregistrement vidéo (utilisé par le popup et le service worker).
const URL_REC = (win, auto, tab) => {
  const q = new URLSearchParams();
  if (win) q.set('win', win);
  if (tab) q.set('tab', tab);
  if (auto) q.set('auto', '1');
  return chrome.runtime.getURL(`ui/recorder.html${q.size ? `?${q}` : ''}`);
};

const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);

// État de l'enregistreur s'il est ouvert, sinon null (sans jamais bloquer).
export async function recorderStatus() {
  try { return (await withTimeout(chrome.runtime.sendMessage({ type: 'rec-status' }), 400)) || null; } catch { return null; }
}

// auto : options déjà choisies dans le popup ou le panneau latéral, Chrome demande tout de suite quoi enregistrer.
export async function openRecorder({ auto = false } = {}) {
  const st = await recorderStatus();
  if (st) return chrome.runtime.sendMessage({ type: auto && st.state === 'idle' ? 'rec-choose' : 'rec-focus' }).catch(() => {});

  const W = 380, H = 580;
  const cur = await chrome.windows.getLastFocused().catch(() => null);
  // Onglet affiché au lancement : l'effet de clic y fonctionne sans autorisation (accès temporaire « activeTab »).
  const [tab] = cur ? await chrome.tabs.query({ active: true, windowId: cur.id }).catch(() => []) : [];
  const tid = tab?.id;
  // Chrome en plein écran (macOS) : une fenêtre séparée s'ouvrirait dans un autre bureau → on ouvre un onglet.
  if (cur?.state === 'fullscreen') return chrome.tabs.create({ url: URL_REC(cur.id, auto, tid), windowId: cur.id });

  const pos = cur?.width ? { left: Math.max(0, cur.left + cur.width - W - 24), top: Math.max(0, cur.top + 80) } : {};
  try {
    await chrome.windows.create({ url: URL_REC(cur?.type === 'normal' ? cur.id : 0, auto, tid), type: 'popup', width: W, height: H, focused: true, ...pos });
  } catch (e) {
    console.warn('LocalShot: fenêtre positionnée impossible, nouvel essai.', e);
    try { await chrome.windows.create({ url: URL_REC(0, auto), type: 'popup', width: W, height: H, focused: true }); }
    catch (e2) {
      console.warn('LocalShot: fenêtre impossible, ouverture dans un onglet.', e2);
      await chrome.tabs.create({ url: URL_REC(0, auto) });
    }
  }
}

export async function toggleRecorder() {
  const st = await recorderStatus();
  if (st && ['recording', 'paused'].includes(st.state)) return chrome.runtime.sendMessage({ type: 'rec-stop' }).catch(() => {});
  if (st?.state === 'ready') return chrome.runtime.sendMessage({ type: 'rec-start' }).catch(() => {});
  return openRecorder();
}
