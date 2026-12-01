import { toast } from './common.js';
import { restoreFromFolder } from './restore.js';
import { PROVIDERS, transcribeConf, saveTranscribeConf } from './transcribe.js';
import { saveConf, setSaveConf, cleanSub, pickFolder, canPickFolder, folderAccess } from './savefolder.js';

const $ = (id) => document.getElementById(id);
// ---------- Dossier de sauvegarde ----------
async function showSave() {
  const c = saveConf();
  for (const r of document.querySelectorAll('[name=saveMode]')) r.checked = r.value === c.mode;
  $('sub').value = c.sub;
  $('auto').checked = c.auto;
  $('folderName').textContent = c.folderName ? `: « ${c.folderName} »` : '';
  const where = c.mode === 'folder' && c.folderName ? `le dossier « ${c.folderName} »` : `Téléchargements${c.sub ? '/' + c.sub : ''}`;
  let msg = `Les fichiers seront enregistrés dans ${where}.`;
  if (c.mode === 'folder' && (await folderAccess()) === 'prompt') msg += ' Chrome redemandera l\'autorisation au prochain enregistrement (après un redémarrage, par exemple).';
  $('saveStatus').textContent = msg;
}
if (!canPickFolder()) { $('pick').disabled = true; $('folderName').textContent = '(non disponible dans ce navigateur)'; }
for (const r of document.querySelectorAll('[name=saveMode]')) {
  r.addEventListener('change', async () => {
    if (r.value === 'folder' && !saveConf().folderName) {
      if (!(await pickFolder())) { toast('Aucun dossier choisi'); return showSave(); }
    }
    setSaveConf({ mode: r.value });
    showSave();
  });
}
$('pick').addEventListener('click', async (e) => {
  e.preventDefault();
  const name = await pickFolder();
  if (name) toast(`Dossier « ${name} » choisi`);
  showSave();
});
$('sub').addEventListener('change', () => { setSaveConf({ sub: cleanSub($('sub').value) }); showSave(); });
$('auto').addEventListener('change', () => { setSaveConf({ auto: $('auto').checked }); showSave(); });
showSave();

// ---------- Sous-titres automatiques ----------
const trSel = $('trProvider');
for (const [k, p] of Object.entries(PROVIDERS)) trSel.append(Object.assign(document.createElement('option'), { value: k, textContent: p.label }));
function showTr(fromSelect) {
  const saved = transcribeConf();
  const k = fromSelect ? trSel.value : saved.provider;
  trSel.value = k;
  $('trFields').hidden = !k;
  if (!k) return;
  const p = PROVIDERS[k];
  const same = k === saved.provider;
  $('trUrl').value = same ? saved.url : p.url;
  $('trModel').value = same ? saved.model : p.model;
  $('trKey').value = same ? saved.key : '';
  $('trLang').value = same ? saved.language : '';
  $('trUrl').closest('#trFields').querySelector('[for=trKey]').hidden = $('trKey').hidden = !p.key;
  $('trUrl').readOnly = k !== 'local';
  $('trStatus').textContent = k === 'local'
    ? 'Exemple : « docker run -p 8000:8000 ghcr.io/speaches-ai/speaches » sur votre Mac ou votre serveur, puis http://localhost:8000/v1/audio/transcriptions.'
    : `Le son des vidéos que vous transcrivez sera envoyé à ${p.label.split(' — ')[0]}, selon ses conditions d'utilisation.`;
}
trSel.addEventListener('change', () => showTr(true));
$('trForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const k = trSel.value;
  const old = transcribeConf();
  if (!k) {
    saveTranscribeConf({});
    if (old.url) await chrome.permissions.remove({ origins: [`${new URL(old.url).origin}/*`] }).catch(() => {});
    toast('Sous-titres désactivés');
    return showTr();
  }
  let url;
  try { url = new URL($('trUrl').value.trim()); if (!['http:', 'https:'].includes(url.protocol)) throw 0; }
  catch { return toast('Adresse de l\'API invalide', 'error'); }
  if (PROVIDERS[k].key && !$('trKey').value.trim()) return toast('Clé API manquante', 'error');
  // Autorisation réseau pour cette seule adresse (demandée dans le clic).
  const granted = await chrome.permissions.request({ origins: [`${url.origin}/*`] }).catch(() => false);
  if (!granted) return toast('Autorisation refusée : LocalShot ne pourra pas joindre ce service', 'error');
  if (old.url && new URL(old.url).origin !== url.origin) {
    await chrome.permissions.remove({ origins: [`${new URL(old.url).origin}/*`] }).catch(() => {});
  }
  saveTranscribeConf({ provider: k, url: url.href, model: $('trModel').value.trim() || PROVIDERS[k].model, key: $('trKey').value.trim(), language: $('trLang').value.trim().toLowerCase() });
  toast('Service de transcription enregistré');
  showTr();
});
showTr();

// ---------- Restauration depuis un dossier (après une réinstallation) ----------
for (const b of document.querySelectorAll('.restore-btn')) {
  b.addEventListener('click', async () => {
    const all = document.querySelectorAll('.restore-btn');
    all.forEach((x) => (x.disabled = true));
    try {
      const r = await restoreFromFolder({ onProgress: (i, n) => n && toast(`Lecture du dossier… ${i}/${n}`) });
      if (!r) return;
      toast(r.added ? `${r.added} élément${r.added > 1 ? 's' : ''} restauré${r.added > 1 ? 's' : ''}${r.skipped ? ` (${r.skipped} déjà présent${r.skipped > 1 ? 's' : ''})` : ''}`
        : r.skipped ? 'Tout est déjà dans LocalShot' : 'Aucune capture ni vidéo LocalShot dans ce dossier', r.failed && !r.added ? 'error' : '');
      if (r.added) { /* la galerie se mettra à jour */ }
    } finally {
      all.forEach((x) => (x.disabled = false));
    }
  });
}

// ---------- Effet de clic sur tous les sites (facultatif) ----------
const PAGES = { origins: ['http://*/*', 'https://*/*'] };
const showSites = () => chrome.permissions.contains(PAGES).then((ok) => ($('allSites').checked = ok)).catch(() => {});
showSites();
chrome.permissions.onAdded?.addListener(showSites);
chrome.permissions.onRemoved?.addListener(showSites);
$('allSites').addEventListener('change', async (e) => {
  if (e.target.checked) await chrome.permissions.request(PAGES).catch(() => false);
  else await chrome.permissions.remove(PAGES).catch(() => false);
  showSites();
});
