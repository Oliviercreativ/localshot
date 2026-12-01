// Options d'un enregistrement vidéo, proposées dans le popup et le panneau latéral.
// Elles sont partagées avec la fenêtre d'enregistrement (même stockage local de l'extension).
import { svg } from './icons.js';

const KEY = 'rec-prefs';
const OPTS = [
  ['mic', 'mic', 'Micro', 'Votre voix'],
  ['cam', 'video', 'Caméra', 'Bulle ronde, à placer et régler dans le Studio'],
  ['sys', 'speaker', 'Son de l\'onglet', 'Le son de la page enregistrée'],
  ['clicks', 'click', 'Effet de clic', 'Un cercle orange à chaque clic dans l\'onglet enregistré, et les zooms automatiques du Studio'],
];

// Popup seulement : piloter l'enregistrement depuis le panneau latéral plutôt que depuis le lecteur flottant.
const PANEL = ['panel', 'dock', 'Commandes dans le panneau latéral', 'Démarrer, pause et annotations à droite de la page'];

export const readPrefs = () => ({ mic: true, sys: true, clicks: false, cam: false, panel: false, ...JSON.parse(localStorage.getItem(KEY) || '{}') });

// Choix du micro ou de la caméra. Chrome ne donne le nom des appareils qu'une fois l'accès accordé :
// la liste reste masquée tant qu'il n'y a pas au moins deux appareils nommés.
export function deviceSelect(kind, key, cls) {
  const sel = Object.assign(document.createElement('select'), { className: cls, hidden: true });
  sel.setAttribute('aria-label', kind === 'audioinput' ? 'Micro utilisé' : 'Caméra utilisée');
  const fill = async () => {
    const all = await navigator.mediaDevices?.enumerateDevices().catch(() => []) || [];
    const list = all.filter((d) => d.kind === kind && d.label && !['default', 'communications'].includes(d.deviceId));
    const cur = readPrefs()[key] || '';
    sel.replaceChildren(new Option('Appareil par défaut', ''), ...list.map((d) => new Option(d.label, d.deviceId)));
    sel.value = list.some((d) => d.deviceId === cur) ? cur : '';
    sel.hidden = list.length < 2;
  };
  sel.addEventListener('change', () => localStorage.setItem(KEY, JSON.stringify({ ...readPrefs(), [key]: sel.value })));
  navigator.mediaDevices?.addEventListener('devicechange', fill);
  fill();
  sel.refresh = fill;
  return sel;
}

/** Monte les cases à cocher dans `box`. */
export function mountRecOptions(box, { panel = false } = {}) {
  const prefs = readPrefs();
  const inputs = {};
  for (const [id, icon, name, hint] of panel ? [...OPTS, PANEL] : OPTS) {
    const input = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !!prefs[id] });
    inputs[id] = input;
    const label = document.createElement('label');
    label.className = 'ro-opt';
    const txt = document.createElement('span');
    txt.className = 'ro-txt';
    txt.append(Object.assign(document.createElement('b'), { textContent: name }), Object.assign(document.createElement('small'), { textContent: hint }));
    label.append(input, svg(icon), txt);
    box.append(label);
    if (id === 'mic' || id === 'cam') box.append(deviceSelect(id === 'mic' ? 'audioinput' : 'videoinput', `${id}Id`, 'ro-dev'));
  }
  const save = () => localStorage.setItem(KEY, JSON.stringify({ ...readPrefs(), ...Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.checked])) }));
  // L'effet de clic ne demande rien ici : il fonctionne dans l'onglet où l'enregistrement est lancé
  // (accès temporaire de Chrome). L'accès à tous les sites, facultatif, se règle dans les Réglages.
  for (const input of Object.values(inputs)) input.addEventListener('change', save);
  return inputs;
}
