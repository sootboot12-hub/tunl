// tunl.ac — Roaming Web App Intent NPCs & Real Browser Intent Executors
// Every standard Web App Intent (Outbound, System Picker, Device, Inbound PWA & AI)
// lives in the Tunl Open World as a playful roaming NPC you walk up to and talk to.

export const PHANTOM_SOL_ADDRESS = '4q2bkdJdnHxRiTUcH4MkNuUNNTjgwXQ2wZ2Wd4HYx9w3';
export const PHANTOM_SHORT_ADDRESS = `${PHANTOM_SOL_ADDRESS.slice(0, 4)}…${PHANTOM_SOL_ADDRESS.slice(-4)}`;

export const SAFELISTED_WEB_SCHEMES = Object.freeze([
  'bitcoin', 'ftp', 'ftps', 'geo', 'im', 'irc', 'ircs', 'magnet',
  'mailto', 'matrix', 'mms', 'news', 'nntp', 'openpgp4fpr', 'sftp',
  'sip', 'sms', 'smsto', 'ssh', 'tel', 'urn', 'webcal', 'wtai', 'xmpp',
]);

export function sanitizeSolAmount(raw, fallback = 0.1) {
  const m = String(raw ?? '').match(/(\d+(?:\.\d+)?)/);
  const n = m ? Number(m[1]) : Number(fallback);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(1000, Math.max(0.0001, Math.round(n * 10000) / 10000));
}

export function buildPhantomSolLaunch(amountSol = 0.1, {
  address = PHANTOM_SOL_ADDRESS,
  label = 'Tunl AI Village',
  message = 'SOL from Tunl AI',
  pageUrl = typeof window !== 'undefined' ? window.location.href : 'https://tunl.ac/',
} = {}) {
  const amt = sanitizeSolAmount(amountSol, 0.1);
  const encLabel = encodeURIComponent(label);
  const encMsg = encodeURIComponent(message);
  let origin = 'https://tunl.ac';
  try { origin = new URL(pageUrl).origin; } catch {}
  const phantomBrowseUrl = `https://phantom.app/ul/browse/${encodeURIComponent(pageUrl)}?ref=${encodeURIComponent(origin)}`;
  const solanaUri = `solana:${address}?amount=${amt}&label=${encLabel}&message=${encMsg}`;
  const androidIntentUri = `intent://${address}?amount=${amt}&label=${encLabel}&message=${encMsg}#Intent;scheme=solana;package=app.phantom;S.browser_fallback_url=${encodeURIComponent(phantomBrowseUrl)};end`;
  const isAndroid = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '');
  return {
    address,
    amount: amt,
    solanaUri,
    androidIntentUri,
    phantomBrowseUrl,
    primaryHref: isAndroid ? androidIntentUri : solanaUri,
    isAndroid,
  };
}

// Crisp 24x24 vector icon paths (used both for 3D floating village icon sprites & inline HUD SVGs)
export const ICON_PATHS = Object.freeze({
  phantom: 'M12 3C7.6 3 4 6.6 4 11v7.6c0 .8.9 1.2 1.5.7l1.8-1.4c.4-.3 1-.3 1.4 0l1.1.9c.4.3 1 .3 1.4 0l1.1-.9c.4-.3 1-.3 1.4 0l1.8 1.4c.6.5 1.5.1 1.5-.7V11c0-4.4-3.6-8-8-8Z M9.5 10.5a1.2 1.2 0 1 0 0 .01 M14.5 10.5a1.2 1.2 0 1 0 0 .01',
  camera: 'M4 8h3l1.5-2h7L17 8h3a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 20 20H4a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 4 8Z M12 10.5a3.5 3.5 0 1 0 0 7a3.5 3.5 0 1 0 0-7Z',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z',
  share: 'M18 5a2.5 2.5 0 1 0 0 .01 M6 12a2.5 2.5 0 1 0 0 .01 M18 19a2.5 2.5 0 1 0 0 .01 M8.2 10.8l7.6-4.6 M8.2 13.2l7.6 4.6',
  users: 'M9 11a3.5 3.5 0 1 0 0-7a3.5 3.5 0 1 0 0 7Z M3 20v-1.5A4.5 4.5 0 0 1 7.5 14h3A4.5 4.5 0 0 1 15 18.5V20 M16.5 4.5a3 3 0 0 1 0 6 M21 20v-1.5a4 4 0 0 0-3-3.8',
  key: 'M8 14a4.5 4.5 0 1 1 3.8-6.9L21 7v3h-2.5v2.5H16v2h-3.6A4.5 4.5 0 0 1 8 14Z M7.5 10a1 1 0 1 0 0 .01',
  clipboard: 'M9 4h6a1 1 0 0 1 1 1v1H8V5a1 1 0 0 1 1-1Z M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2 M8.5 12h7 M8.5 16h5',
  gps: 'M12 2v4 M12 18v4 M2 12h4 M18 12h4 M12 7a5 5 0 1 0 0 10a5 5 0 1 0 0-10Z M12 11a1 1 0 1 0 0 2a1 1 0 1 0 0-2Z',
  wireless: 'M5 12.5a9.5 9.5 0 0 1 14 0 M8.2 15.5a5.5 5.5 0 0 1 7.6 0 M12 19a1.2 1.2 0 1 0 0 .01 M2.5 9.5a13.5 13.5 0 0 1 19 0',
  bell: 'M18 15V10a6 6 0 1 0-12 0v5l-2 2.5h16L18 15Z M10 20a2.2 2.2 0 0 0 4 0',
  music: 'M9 18V6l11-2v12 M9 18a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0Z M20 16a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0Z',
  card: 'M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z M3 10h18 M7 15h4',
  inbox: 'M4 5h16l1.5 9v5H2.5v-5L4 5Z M2.5 14h5l1.8 2.5h5.4L16.5 14h5 M12 7v5 M9.5 9.5L12 12l2.5-2.5',
  bolt: 'M13 2L4.5 13.5H12L11 22l8.5-11.5H12L13 2Z',
  link: 'M10 14a4 4 0 0 1 0-5.7l2.8-2.8a4 4 0 0 1 5.7 5.7l-1.4 1.4 M14 10a4 4 0 0 1 0 5.7l-2.8 2.8a4 4 0 0 1-5.7-5.7l1.4-1.4',
  sparkle: 'M12 2l2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4L12 2Z',
  map: 'M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 1 1 13 0c0 5.4-6.5 11-6.5 11Z M12 8a2.2 2.2 0 1 0 0 4.4a2.2 2.2 0 1 0 0-4.4Z',
  launch: 'M14 4h6v6 M20 4l-9.5 9.5 M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5',
  chat: 'M4 5h16a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 20 17H9l-5 3.5V6.5A1.5 1.5 0 0 1 4 5Z',
  phone: 'M6.5 4h3l1.5 4-2 1.5a11 11 0 0 0 5.5 5.5l1.5-2 4 1.5v3A2 2 0 0 1 18 20C10.3 20 4 13.7 4 6a2 2 0 0 1 2.5-2Z',
  sms: 'M4 5h16a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 20 17H9l-5 3.5V6.5A1.5 1.5 0 0 1 4 5Z M8.5 11h.01 M12 11h.01 M15.5 11h.01',
  mail: 'M3 6h18v12H3V6Z M3 7l9 6 9-6',
  calendar: 'M4 6h16v14H4V6Z M8 3v4 M16 3v4 M4 10h16 M8.5 14h2 M13.5 14h2',
  gamepad: 'M6.5 9h11a4 4 0 0 1 3.8 5.2l-1 3a2.2 2.2 0 0 1-3.7.8L15 16H9l-1.6 2a2.2 2.2 0 0 1-3.7-.8l-1-3A4 4 0 0 1 6.5 9Z M7 12.5h3 M8.5 11v3 M15.5 12h.01 M17.5 13.5h.01',
  crosshair: 'M12 3v4 M12 17v4 M3 12h4 M17 12h4 M12 6a6 6 0 1 0 0 12a6 6 0 1 0 0-12Z M12 11.5a.5.5 0 1 0 0 1',
  car: 'M5 13l2-5h10l2 5v5h-2v-1.5H7V18H5v-5Z M7.5 14.5h.01 M16.5 14.5h.01',
  cube: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3Z M12 12l8-4.5 M12 12v9 M12 12L4 7.5',
  crown: 'M3 17l2-9 4.5 4L12 6l2.5 6L19 8l2 9H3Z M4 20h16',
});

export function iconSvgMarkup(iconKey, { size = 16, cls = 'ic' } = {}) {
  const d = ICON_PATHS[iconKey] || ICON_PATHS.sparkle;
  return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
}

export const PLAYGAMA_ARCADE_GAMES = Object.freeze([
  { id: 'pg-sniper-arena', slug: 'sniper-arena', icon: 'crosshair', name: 'Sniper Arena', shortLabel: 'Sniper', color: '#f97316', playStyle: 'dash', home: [-3.4, 3.2], desc: 'Sharpshooter arena — tap the red button to play in an iframe!' },
  { id: 'pg-mr-racer', slug: 'mr-racer-car-racing', icon: 'car', name: 'MR RACER', shortLabel: 'Racer', color: '#ef4444', playStyle: 'dash', home: [-7.6, 6.8], desc: 'High-speed street racing right inside a live sub-frame!' },
  { id: 'pg-mine-3d', slug: 'mine-survival-creative', icon: 'cube', name: 'Mine 3D', shortLabel: 'Mine 3D', color: '#22c55e', playStyle: 'hop', home: [7.6, 6.8], desc: 'Survival & creative block crafting — talk to play in-world!' },
  { id: 'pg-barry-parkour', slug: 'barry-prison-parkour-escape', icon: 'gamepad', name: 'Barry Parkour', shortLabel: 'Parkour', color: '#ec4899', playStyle: 'hop', home: [-5.2, 11.2], desc: 'Obby parkour escape — jump right into the sub-frame!' },
  { id: 'pg-steal-egg', slug: 'steal-an-egg-3d', icon: 'gamepad', name: 'Steal an Egg 3D', shortLabel: 'Egg 3D', color: '#eab308', playStyle: 'chase', home: [5.2, 11.2], desc: '3D egg heist chaos — play immediately in a floating sub-frame!' },
  { id: 'pg-popping-candies', slug: 'popping-candies', icon: 'gamepad', name: 'Popping Candies', shortLabel: 'Candies', color: '#f472b6', playStyle: 'groove', home: [-9.4, 11.0], desc: 'Cozy match-3 puzzle popping right inside our app!' },
  { id: 'pg-block-blast', slug: 'block-blast-master', icon: 'cube', name: 'Block Blast', shortLabel: 'Blocks', color: '#38bdf8', playStyle: 'twirl', home: [9.4, 11.0], desc: 'Addictive block-puzzle arcade sub-frame!' },
  { id: 'pg-cube-ragdoll', slug: 'cube-playground-ragdoll-sandbox-3d', icon: 'gamepad', name: 'Cube Ragdoll 3D', shortLabel: 'Ragdoll', color: '#a855f7', playStyle: 'wave', home: [4.6, 15.0], desc: 'Physics ragdoll sandbox 3D right in an embedded sub-frame!' },
]);

// Parse chat commands like "walk to phantom for 0.2 sol", "@ai phantom", "walk to sniper"
export function parseAiWalkCommand(rawText = '') {
  const clean = String(rawText || '').trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  const hasPhantomIntent = /\bphantom\b/.test(lower) || /\b(?:walk|go|send|tip|open).*\bsol\b/.test(lower) || /\bsol\b.*\bphantom\b/.test(lower);
  if (hasPhantomIntent) {
    const solMatch = lower.match(/(\d+(?:\.\d+)?)\s*sol\b/) || lower.match(/\bfor\s+(\d+(?:\.\d+)?)\b/);
    const amountSol = solMatch ? sanitizeSolAmount(solMatch[1], 0.1) : 0.1;
    return { npcId: 'intent-phantom', amountSol, autoLaunch: true };
  }
  const walkMatch = lower.match(/^(?:@ai\s+)?(?:my\s+ai\s+)?(?:walk|go|run|head|talk|play)\s+(?:to\s+)?([a-z0-9/+\s-]{2,28})$/i);
  if (!walkMatch) return null;
  const target = walkMatch[1].trim();
  for (const npc of WEB_INTENT_NPCS) {
    const hay = `${npc.name} ${npc.shortLabel} ${npc.id} ${npc.playgamaSlug || ''}`.toLowerCase();
    if (hay.includes(target)) {
      return { npcId: npc.id, amountSol: null, autoLaunch: Boolean(npc.isPlaygama) };
    }
  }
  return null;
}

// All 24 Web App Intents prioritized around player spawn [0, 7] (facing -Z):
//   Tier 1 (RETURNS TO APP + Phantom SOL Shrine right near spawn): Round-trip OS sheets & pickers
//   Tier 2 (OPENS OUR APP, mid ring): Inbound PWA entry points & WebMCP
//   Tier 3 (LEAVES APP, outer ring): One-way external app handoffs
export const WEB_INTENT_NPCS = Object.freeze([
  // ==================== PHANTOM SOL VILLAGER (Right at Village Entrance!) ====================
  {
    id: 'intent-phantom',
    icon: 'phantom',
    tier: 1,
    returnsToApp: true,
    isPhantom: true,
    name: 'Phantom',
    shortLabel: 'Phantom SOL',
    category: 'SOLANA · PHANTOM',
    api: `solana:${PHANTOM_SHORT_ADDRESS} · app.phantom`,
    color: '#ab9ff2',
    playStyle: 'hop',
    home: [3.4, 3.1],
    wanderRadius: 1.5,
    speed: 2.15,
    greeting: `Phantom Wallet Shrine! Send SOL straight to ${PHANTOM_SHORT_ADDRESS} — or tap ⚡ AI → Phantom to watch your AI walk over and open Phantom for you.`,
    input: { placeholder: 'SOL amount (e.g. 0.1)', defaultValue: '0.1' },
    actions: [
      { id: 'phantom_send_custom', label: 'Open Phantom App (Send SOL)' },
      { id: 'phantom_send_005', label: 'Quick Send 0.05 SOL in Phantom' },
      { id: 'phantom_send_025', label: 'Quick Send 0.25 SOL in Phantom' },
      { id: 'phantom_browse_app', label: 'Open Village in Phantom Browser' },
      { id: 'phantom_copy_addr', label: `Copy Wallet (${PHANTOM_SHORT_ADDRESS})` },
    ],
  },
  // ==================== TIER 1: RETURNS DIRECTLY TO OUR APP (Right near spawn!) ====================
  {
    id: 'intent-camera',
    icon: 'camera',
    tier: 1,
    returnsToApp: true,
    storyStep: 1,
    storyTitle: 'Ch. 1 · Snap a Village Memory',
    nextNpcId: 'intent-files',
    name: 'Camera Snap',
    shortLabel: 'Camera',
    category: 'RETURNS TO APP',
    api: '<input capture> / getUserMedia()',
    color: '#ec4899',
    playStyle: 'hop',
    home: [-2.8, 1.5],
    wanderRadius: 1.8,
    speed: 2.1,
    greeting: 'Welcome to Intent Village! Start our story by snapping a photo — it comes right back and appears as a 3D photo frame here.',
    actions: [
      { id: 'camera_capture_rear', label: 'Open Rear Camera → Spawn 3D Photo' },
      { id: 'camera_capture_front', label: 'Open Selfie Camera → Spawn 3D Photo' },
      { id: 'camera_stream_check', label: 'Test Live Camera Stream' },
    ],
  },
  {
    id: 'intent-files',
    icon: 'folder',
    tier: 1,
    returnsToApp: true,
    storyStep: 2,
    storyTitle: 'Ch. 2 · Bring a Relic',
    nextNpcId: 'intent-share',
    name: 'File Archivist',
    shortLabel: 'Files',
    category: 'RETURNS TO APP',
    api: 'showOpenFilePicker / Save',
    color: '#06b6d4',
    playStyle: 'chase',
    home: [2.8, 0.2],
    wanderRadius: 1.7,
    speed: 2.1,
    greeting: 'Pick any local photo or file and come right back — images appear as 3D frames and files spawn as glowing holocubes!',
    actions: [
      { id: 'file_open_picker', label: 'Open File Picker → Spawn in World' },
      { id: 'file_save_snapshot', label: 'Save World Position JSON' },
    ],
  },
  {
    id: 'intent-share',
    icon: 'share',
    tier: 1,
    returnsToApp: true,
    storyStep: 3,
    storyTitle: 'Ch. 3 · Invite the Town',
    nextNpcId: 'intent-contacts',
    name: 'Share Scout',
    shortLabel: 'Share',
    category: 'RETURNS TO APP',
    api: 'navigator.share()',
    color: '#38bdf8',
    playStyle: 'hop',
    home: [0, 0.7],
    wanderRadius: 1.6,
    speed: 2.2,
    greeting: 'Right by the fountain! Pop the native Share Sheet without leaving the village — and send friends a story link straight back here.',
    input: { placeholder: 'Optional share note...', defaultValue: 'Come explore the Tunl Open World with me!' },
    actions: [
      { id: 'web_share_link', label: 'Open Native Share Sheet (Link)' },
      { id: 'web_share_snapshot', label: 'Share 3D World Snapshot PNG' },
    ],
  },
  {
    id: 'intent-contacts',
    icon: 'users',
    tier: 1,
    returnsToApp: true,
    storyStep: 4,
    storyTitle: 'Ch. 4 · Summon Friends',
    nextNpcId: 'intent-clipboard',
    name: 'Contact Buddy',
    shortLabel: 'Contacts',
    category: 'RETURNS TO APP',
    api: 'navigator.contacts.select()',
    color: '#f43f5e',
    playStyle: 'wave',
    home: [-6.2, 0.2],
    wanderRadius: 2.6,
    speed: 2.1,
    greeting: 'Pick friends from your native Android Contacts sheet — they return straight here and spawn as friendly 3D avatars beside you!',
    actions: [
      { id: 'pick_contacts', label: 'Open OS Contact Picker → Spawn Friends' },
    ],
  },
  {
    id: 'intent-passkey',
    icon: 'key',
    tier: 1,
    returnsToApp: true,
    storyStep: 7,
    storyTitle: 'Ch. 7 · Unlock the Gate',
    nextNpcId: 'intent-hardware',
    name: 'Passkey Guard',
    shortLabel: 'Passkey',
    category: 'RETURNS TO APP',
    api: 'WebAuthn + WebOTP',
    color: '#a855f7',
    playStyle: 'twirl',
    home: [6.2, 0.2],
    wanderRadius: 2.6,
    speed: 2.05,
    greeting: 'Biometric Passkey & SMS WebOTP! Native OS verification pops right over the world and hands the credential straight back.',
    actions: [
      { id: 'passkey_check', label: 'Check Passkey & WebOTP Support' },
      { id: 'passkey_prompt', label: 'Trigger Native Passkey → Spawn Badge' },
    ],
  },
  {
    id: 'intent-clipboard',
    icon: 'clipboard',
    tier: 1,
    returnsToApp: true,
    storyStep: 5,
    storyTitle: 'Ch. 5 · Post a Village Sign',
    nextNpcId: 'intent-gps-wake',
    name: 'Clip Scribe',
    shortLabel: 'Clipboard',
    category: 'RETURNS TO APP',
    api: 'navigator.clipboard',
    color: '#84cc16',
    playStyle: 'hop',
    home: [-4.4, -3.6],
    wanderRadius: 2.6,
    speed: 2.25,
    greeting: 'Paste from your clipboard without leaving! I turn your clipboard text into a glowing 3D holo sign right in front of you.',
    actions: [
      { id: 'clipboard_read', label: 'Read Clipboard → Spawn 3D Holo Sign' },
      { id: 'clipboard_copy_spot', label: 'Copy Deep Link to This Spot' },
    ],
  },
  {
    id: 'intent-gps-wake',
    icon: 'gps',
    tier: 1,
    returnsToApp: true,
    storyStep: 6,
    storyTitle: 'Ch. 6 · Light the GPS Beacon',
    nextNpcId: 'intent-passkey',
    name: 'GPS Ranger',
    shortLabel: 'GPS & Wake',
    category: 'RETURNS TO APP',
    api: 'geolocation + wakeLock',
    color: '#2dd4bf',
    playStyle: 'dash',
    home: [4.4, -3.6],
    wanderRadius: 2.8,
    speed: 2.55,
    greeting: 'Grab your live OS GPS fix and spawn a glowing GPS Beacon in front of you, or lock your screen awake while exploring!',
    actions: [
      { id: 'device_gps', label: 'Get Live GPS → Spawn 3D Beacon' },
      { id: 'device_wakelock', label: 'Toggle Screen Wake Lock' },
    ],
  },
  {
    id: 'intent-hardware',
    icon: 'wireless',
    tier: 1,
    returnsToApp: true,
    storyStep: 8,
    storyTitle: 'Ch. 8 · Wake Real Hardware',
    nextNpcId: 'intent-notifications',
    name: 'Hardware Tinker',
    shortLabel: 'NFC / BT',
    category: 'RETURNS TO APP',
    api: 'Web NFC / Bluetooth / USB / Serial',
    color: '#3b82f6',
    playStyle: 'chase',
    home: [-8.6, -3.8],
    wanderRadius: 2.8,
    speed: 2.2,
    greeting: 'Launch native OS pickers for NFC tags, Bluetooth, USB, or Serial — connected hardware spawns a live 3D device orb here!',
    actions: [
      { id: 'hw_nfc', label: 'Scan NFC Tag → Spawn Tag Beacon' },
      { id: 'hw_bluetooth', label: 'Bluetooth Picker → Spawn Device Orb' },
      { id: 'hw_usb', label: 'USB Picker → Spawn Device Orb' },
      { id: 'hw_serial', label: 'Serial Picker → Spawn Device Orb' },
    ],
  },
  {
    id: 'intent-notifications',
    icon: 'bell',
    tier: 1,
    returnsToApp: true,
    storyStep: 9,
    storyTitle: 'Ch. 9 · Ring the Village Bell',
    nextNpcId: 'intent-media',
    name: 'Bell Herald',
    shortLabel: 'Alerts',
    category: 'RETURNS TO APP',
    api: 'Notification + setAppBadge()',
    color: '#fb7185',
    playStyle: 'hop',
    home: [8.6, -3.8],
    wanderRadius: 2.8,
    speed: 2.3,
    greeting: 'Send an OS Notification that focuses right back into Tunl when tapped, or update your PWA app icon badge!',
    actions: [
      { id: 'notify_send', label: 'Send OS Notification' },
      { id: 'badge_set', label: 'Set App Icon Badge (3)' },
      { id: 'badge_clear', label: 'Clear App Icon Badge' },
    ],
  },
  {
    id: 'intent-media',
    icon: 'music',
    tier: 1,
    returnsToApp: true,
    storyStep: 10,
    storyTitle: 'Ch. 10 · Play the Town Beat',
    nextNpcId: 'intent-payments',
    name: 'DJ Media',
    shortLabel: 'Media DJ',
    category: 'RETURNS TO APP',
    api: 'navigator.mediaSession',
    color: '#d946ef',
    playStyle: 'groove',
    home: [0, -5.8],
    wanderRadius: 2.6,
    speed: 2.35,
    greeting: 'Play a live synth chord and wire your OS lock-screen Media Session controls so you stay connected right here!',
    actions: [
      { id: 'media_play', label: 'Play Synth + Lock-Screen Media' },
      { id: 'media_stop', label: 'Stop Media Session' },
    ],
  },
  {
    id: 'intent-payments',
    icon: 'card',
    tier: 1,
    returnsToApp: true,
    storyStep: 11,
    storyTitle: 'Ch. 11 · Visit the Market',
    nextNpcId: 'intent-share-target',
    name: 'Pay Merchant',
    shortLabel: 'Pay Sheet',
    category: 'RETURNS TO APP',
    api: 'PaymentRequest (+ upi:// / solana:)',
    color: '#8b5cf6',
    playStyle: 'twirl',
    home: [0, -9.2],
    wanderRadius: 2.8,
    speed: 2.25,
    greeting: 'PaymentRequest pops a native Google Pay / Apple Pay sheet right inside our app! (UPI & Solana URIs also available below.)',
    input: { placeholder: 'UPI ID or wallet address', defaultValue: 'demo@upi' },
    actions: [
      { id: 'pay_request_api', label: 'Open In-App PaymentRequest Check' },
      { id: 'pay_upi', label: 'Launch UPI Intent (upi://pay)' },
      { id: 'pay_solana', label: 'Launch Solana Pay (solana:)' },
    ],
  },

  // ==================== TIER 2: INBOUND ENTRY (Pulls Other Apps INTO Our App) ====================
  {
    id: 'intent-share-target',
    icon: 'inbox',
    tier: 2,
    returnsToApp: true,
    storyStep: 12,
    storyTitle: 'Ch. 12 · Open the Portal Inbox',
    nextNpcId: 'intent-shortcuts',
    name: 'Inbox Catcher',
    shortLabel: 'Share Inbox',
    category: 'OPENS OUR APP',
    api: 'manifest share_target',
    color: '#0ea5e9',
    playStyle: 'hop',
    home: [-7.2, -8.8],
    wanderRadius: 3.0,
    speed: 2.25,
    greeting: 'Share from Maps, Photos, or Chrome into Tunl PWA! Anything shared to us spawns as a 3D holo sign right beside you.',
    actions: [
      { id: 'inbound_share_status', label: 'Inspect & Spawn Received Share' },
      { id: 'inbound_share_sim', label: 'Simulate Share Target → Spawn Sign' },
    ],
  },
  {
    id: 'intent-shortcuts',
    icon: 'bolt',
    tier: 2,
    returnsToApp: true,
    storyStep: 13,
    storyTitle: 'Ch. 13 · Pin the Village Shortcut',
    nextNpcId: 'intent-file-handler',
    name: 'Shortcut Dash',
    shortLabel: 'Shortcuts',
    category: 'OPENS OUR APP',
    api: 'shortcuts + launch_handler + Deep Links',
    color: '#fbbf24',
    playStyle: 'dash',
    home: [7.2, -8.8],
    wanderRadius: 3.0,
    speed: 2.75,
    greeting: 'Long-press the installed Tunl icon for App Shortcuts, or click any deep link to focus right back into this world window!',
    actions: [
      { id: 'pwa_install_or_shortcuts', label: 'Install PWA / View Shortcuts' },
      { id: 'clipboard_copy_spot', label: 'Copy Current Deep Link URL' },
    ],
  },
  {
    id: 'intent-file-handler',
    icon: 'folder',
    tier: 2,
    returnsToApp: true,
    storyStep: 14,
    storyTitle: 'Ch. 14 · Load a Trail Scroll',
    nextNpcId: 'intent-protocols',
    name: 'Trail Loader',
    shortLabel: 'File Open',
    category: 'OPENS OUR APP',
    api: 'file_handlers + launchQueue',
    color: '#34d399',
    playStyle: 'chase',
    home: [-11.5, -8.2],
    wanderRadius: 3.2,
    speed: 2.25,
    greeting: 'Opening a .tunl, .gpx, .geojson, or .json file from your OS launches straight into Tunl via launchQueue and spawns it here!',
    actions: [
      { id: 'inbound_files_status', label: 'Check LaunchQueue Files' },
      { id: 'file_open_picker', label: 'Open .tunl / .gpx / .json → Spawn' },
    ],
  },
  {
    id: 'intent-protocols',
    icon: 'link',
    tier: 2,
    returnsToApp: true,
    storyStep: 15,
    storyTitle: 'Ch. 15 · Bind web+tunl://',
    nextNpcId: 'intent-webmcp',
    name: 'Protocol Mage',
    shortLabel: 'Protocols',
    category: 'OPENS OUR APP',
    api: 'protocol_handlers / web+tunl://',
    color: '#a78bfa',
    playStyle: 'twirl',
    home: [11.5, -8.2],
    wanderRadius: 3.2,
    speed: 2.2,
    greeting: 'Click any web+tunl:// or geo: link and the browser routes straight back into our app! I also know all 24 safelisted schemes.',
    actions: [
      { id: 'protocol_register', label: 'Register web+tunl:// Handler' },
      { id: 'protocol_list_24', label: 'Show All 24 Safelisted Schemes' },
    ],
  },
  {
    id: 'intent-webmcp',
    icon: 'sparkle',
    tier: 2,
    returnsToApp: true,
    storyStep: 16,
    storyTitle: 'Ch. 16 · Awaken AI WebMCP',
    nextNpcId: 'intent-camera',
    name: 'Agent Nova',
    shortLabel: 'AI WebMCP',
    category: 'OPENS OUR APP',
    api: 'navigator.modelContext / MCP',
    color: '#60a5fa',
    playStyle: 'twirl',
    home: [0, -13.6],
    wanderRadius: 3.2,
    speed: 2.4,
    greeting: 'Browser AI agents call tools directly inside this live world via WebMCP (navigator.modelContext) and Tunl AI Link!',
    actions: [
      { id: 'webmcp_register', label: 'Register WebMCP World Tools' },
      { id: 'ai_walk_to_phantom', label: 'Send My AI → Phantom for SOL' },
      { id: 'open_connect_ai', label: 'Open Connect AI Agent Panel' },
    ],
  },

  // ==================== TIER 3: ONE-WAY OUTBOUND (Outer Meadow Ring) ====================
  {
    id: 'intent-maps',
    icon: 'map',
    tier: 3,
    returnsToApp: false,
    name: 'Geo Guide',
    shortLabel: 'Maps ↗',
    category: 'EXTERNAL APP',
    api: 'geo: / maps:// / Google Maps',
    color: '#10b981',
    playStyle: 'chase',
    home: [-18.5, -13.0],
    wanderRadius: 4.0,
    speed: 2.35,
    greeting: 'One-way handoff to external Maps apps via geo:, maps://, or Google Maps.',
    input: { placeholder: 'lat,lng or place name', defaultValue: '35.6762,139.6503' },
    actions: [
      { id: 'maps_geo', label: 'Open geo: Native Maps App' },
      { id: 'maps_google', label: 'Open in Google Maps' },
      { id: 'maps_apple', label: 'Open in Apple Maps (maps://)' },
    ],
  },
  {
    id: 'intent-android-uri',
    icon: 'launch',
    tier: 3,
    returnsToApp: false,
    name: 'Intent Runner',
    shortLabel: 'Intent:// ↗',
    category: 'EXTERNAL APP',
    api: 'intent://...#Intent;...;end',
    color: '#22c55e',
    playStyle: 'dash',
    home: [18.5, -13.0],
    wanderRadius: 4.0,
    speed: 2.8,
    greeting: 'Fires raw Chrome Android intent:// URIs to launch external native apps (falls back to web URL if not installed).',
    input: { placeholder: 'Search query or path', defaultValue: 'coffee near me' },
    actions: [
      { id: 'android_intent_maps', label: 'Fire Android Maps intent://' },
      { id: 'android_intent_youtube', label: 'Fire Android YouTube intent://' },
      { id: 'android_intent_bibo', label: 'Fire bibo.run HTTPS intent://' },
    ],
  },
  {
    id: 'intent-chat-apps',
    icon: 'chat',
    tier: 3,
    returnsToApp: false,
    name: 'Chat Envoy',
    shortLabel: 'WhatsApp ↗',
    category: 'EXTERNAL APP',
    api: 'wa.me / tg://',
    color: '#14b8a6',
    playStyle: 'wave',
    home: [-21.0, -3.0],
    wanderRadius: 4.0,
    speed: 2.35,
    greeting: 'Hands off a prefilled world invite to external WhatsApp or Telegram apps.',
    input: { placeholder: 'Message to send...', defaultValue: 'Join me in the Tunl 3D Open World!' },
    actions: [
      { id: 'open_whatsapp', label: 'Open WhatsApp (wa.me)' },
      { id: 'open_telegram', label: 'Open Telegram (tg://)' },
    ],
  },
  {
    id: 'intent-phone',
    icon: 'phone',
    tier: 3,
    returnsToApp: false,
    name: 'Phone Operator',
    shortLabel: 'Phone ↗',
    category: 'EXTERNAL APP',
    api: 'tel: URI scheme',
    color: '#f59e0b',
    playStyle: 'groove',
    home: [21.0, -3.0],
    wanderRadius: 4.0,
    speed: 2.2,
    greeting: 'One-way handoff to your native Phone Dialer via tel:.',
    input: { placeholder: 'Phone number (e.g. +15550100)', defaultValue: '+15550100' },
    actions: [
      { id: 'open_tel', label: 'Open Phone Dialer (tel:)' },
    ],
  },
  {
    id: 'intent-sms',
    icon: 'sms',
    tier: 3,
    returnsToApp: false,
    name: 'SMS Courier',
    shortLabel: 'SMS ↗',
    category: 'EXTERNAL APP',
    api: 'sms:?body= URI scheme',
    color: '#eab308',
    playStyle: 'dash',
    home: [-16.5, 14.5],
    wanderRadius: 4.0,
    speed: 2.55,
    greeting: 'One-way handoff to your native SMS composer app.',
    input: { placeholder: 'SMS message body...', defaultValue: 'Meet me in tunl.ac open world!' },
    actions: [
      { id: 'open_sms', label: 'Open SMS Composer (sms:)' },
    ],
  },
  {
    id: 'intent-mail',
    icon: 'mail',
    tier: 3,
    returnsToApp: false,
    name: 'Mail Postman',
    shortLabel: 'Mail ↗',
    category: 'EXTERNAL APP',
    api: 'mailto: URI scheme',
    color: '#f97316',
    playStyle: 'hop',
    home: [16.5, 14.5],
    wanderRadius: 4.0,
    speed: 2.3,
    greeting: 'One-way handoff to your default email app via mailto:.',
    input: { placeholder: 'Recipient email (optional)', defaultValue: 'hello@tunl.ac' },
    actions: [
      { id: 'open_mailto', label: 'Compose Email (mailto:)' },
    ],
  },
  {
    id: 'intent-calendar',
    icon: 'calendar',
    tier: 3,
    returnsToApp: false,
    name: 'Calendar Keeper',
    shortLabel: 'Calendar ↗',
    category: 'EXTERNAL APP',
    api: 'webcal:// & .ics Event Intent',
    color: '#6366f1',
    playStyle: 'groove',
    home: [0, -24.0],
    wanderRadius: 4.0,
    speed: 2.15,
    greeting: 'Downloads an .ics meetup file or fires webcal:// to your external Calendar app.',
    input: { placeholder: 'Event title...', defaultValue: 'Tunl Open World Build Meetup' },
    actions: [
      { id: 'calendar_ics', label: 'Add Event to Calendar (.ics)' },
      { id: 'calendar_webcal', label: 'Open webcal:// Intent' },
    ],
  },
  // ==================== PLAYGAMA ARCADE SUB-FRAME VILLAGERS ====================
  ...PLAYGAMA_ARCADE_GAMES.map((g) => ({
    id: g.id,
    icon: g.icon || 'gamepad',
    tier: 1,
    returnsToApp: true,
    isPlaygama: true,
    playgamaSlug: g.slug,
    name: g.name,
    shortLabel: g.shortLabel,
    category: 'PLAYGAMA SUB-FRAME',
    api: `iframe · playgama/${g.slug}`,
    color: g.color,
    playStyle: g.playStyle,
    home: g.home,
    wanderRadius: 1.7,
    speed: 2.25,
    greeting: g.desc,
    actions: [
      { id: 'playgama_open_subframe', label: `Play ${g.name} in Sub-Frame` },
    ],
  })),
  {
    id: 'pg-arcade-hub',
    icon: 'crown',
    tier: 1,
    returnsToApp: true,
    isPlaygamaHub: true,
    name: 'Arcade Master',
    shortLabel: '🎮 3300+ Games',
    category: 'PLAYGAMA SUB-FRAME',
    api: 'playgama.json · 3,342 games',
    color: '#fbbf24',
    playStyle: 'twirl',
    home: [0, 12.6],
    wanderRadius: 1.8,
    speed: 2.2,
    greeting: 'Welcome to the Playgama Arcade! Search any of our 3,342 games or shuffle a random one right inside a floating sub-frame.',
    actions: [
      { id: 'playgama_shuffle_subframe', label: 'Shuffle Random Game in Sub-Frame' },
    ],
  },
]);

// Runtime holders for active Wake Lock, Media Audio, and Inbound Payloads
let activeWakeLock = null;
let activeMediaState = null;

function buildWorldSpotUrl(ctx) {
  const pos = ctx?.getPlayerPos?.() || [0, 0, 7];
  const url = new URL(window.location.href);
  url.searchParams.set('world', '1');
  url.searchParams.set('at', `${Math.round(pos[0])},${Math.round(pos[2])}`);
  return url.toString();
}

function triggerHiddenAnchor(href, { newTab = false, download = '' } = {}) {
  const a = document.createElement('a');
  a.href = href;
  if (newTab) {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  }
  if (download) a.download = download;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 120);
}

function openNativeFileInput({ accept = '*/*', capture = null } = {}) {
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = accept;
    if (capture) inp.setAttribute('capture', capture);
    inp.style.display = 'none';
    let settled = false;
    const finish = (file) => {
      if (settled) return;
      settled = true;
      inp.remove();
      resolve(file || null);
    };
    inp.addEventListener('change', () => finish(inp.files?.[0] || null), { once: true });
    inp.addEventListener('cancel', () => finish(null), { once: true });
    document.body.appendChild(inp);
    inp.click();
  });
}

function stopActiveMedia() {
  if (!activeMediaState) return false;
  try { activeMediaState.audio?.pause(); } catch {}
  try { activeMediaState.ctx?.close(); } catch {}
  if (activeMediaState.blobUrl) {
    try { URL.revokeObjectURL(activeMediaState.blobUrl); } catch {}
  }
  activeMediaState = null;
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = 'none'; } catch {}
  }
  return true;
}

function createSynthWavBlobUrl() {
  const sampleRate = 22050;
  const durationSec = 4;
  const numSamples = sampleRate * durationSec;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);
  const notes = [261.63, 329.63, 392.0, 523.25];
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, t * 6) * Math.min(1, (durationSec - t) * 4);
    let sig = 0;
    for (let n = 0; n < notes.length; n++) {
      sig += Math.sin(2 * Math.PI * notes[n] * t) * (0.16 / (n * 0.25 + 1));
    }
    const sample = Math.max(-1, Math.min(1, sig * env * 0.65));
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }
  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

export function parseInboundWebIntent(search = '') {
  const sp = new URLSearchParams(search || '');
  const shareTitle = (sp.get('share_title') || '').trim();
  const shareText = (sp.get('share_text') || '').trim();
  const shareUrl = (sp.get('share_url') || '').trim();
  const protocol = (sp.get('protocol') || '').trim();
  const intent = (sp.get('intent') || '').trim();
  const atRaw = (sp.get('at') || '').trim();
  let at = null;
  if (/^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/.test(atRaw)) {
    const [x, z] = atRaw.split(',').map(Number);
    if (Number.isFinite(x) && Number.isFinite(z)) at = [x, z];
  }
  const hasShare = Boolean(shareTitle || shareText || shareUrl);
  return {
    hasShare,
    share: hasShare ? { title: shareTitle, text: shareText, url: shareUrl } : null,
    protocol: protocol || null,
    intent: intent || null,
    at,
  };
}

export function initInboundLaunchQueue(onFiles) {
  if (typeof window === 'undefined' || !('launchQueue' in window) || !window.launchQueue?.setConsumer) {
    return false;
  }
  try {
    window.launchQueue.setConsumer(async (launchParams) => {
      if (!launchParams?.files?.length) return;
      const loaded = [];
      for (const handle of launchParams.files) {
        try {
          const file = await handle.getFile();
          loaded.push({ name: file.name, size: file.size, type: file.type || 'application/octet-stream' });
        } catch {}
      }
      if (loaded.length > 0) onFiles?.(loaded);
    });
    return true;
  } catch {
    return false;
  }
}

// Execute any real Web App Intent directly from a user click gesture
export async function executeWebIntent(actionId, ctx = {}) {
  const inputVal = String(ctx.inputValue || '').trim();
  const spotUrl = buildWorldSpotUrl(ctx);
  const pos = ctx.getPlayerPos?.() || [0, 0, 7];

  try {
    switch (actionId) {
      case 'web_share_link': {
        const text = inputVal || 'Come explore the Tunl Open World with me!';
        if (navigator.share) {
          await navigator.share({ title: 'tunl.ac Open World', text, url: spotUrl });
          return { ok: true, message: 'Shared via native Web Share sheet!' };
        }
        await navigator.clipboard?.writeText(`${text} ${spotUrl}`).catch(() => {});
        return { ok: true, message: 'Web Share unavailable here — copied invite link to clipboard instead.' };
      }

      case 'web_share_snapshot': {
        const canvas = ctx.getWorldCanvas?.();
        if (!canvas) return { ok: false, message: '3D canvas is not ready yet.' };
        const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
        if (!blob) return { ok: false, message: 'Could not capture 3D canvas snapshot.' };
        const file = new File([blob], 'tunl-open-world.png', { type: 'image/png' });
        if (navigator.share && navigator.canShare?.({ files: [file] })) {
          await navigator.share({ title: 'tunl.ac Open World', text: inputVal || 'Live from Tunl Open World', files: [file] });
          return { ok: true, message: 'Shared 3D snapshot PNG via native Share sheet!' };
        }
        const dlUrl = URL.createObjectURL(blob);
        triggerHiddenAnchor(dlUrl, { download: 'tunl-open-world.png' });
        setTimeout(() => URL.revokeObjectURL(dlUrl), 1500);
        return { ok: true, message: 'File sharing unsupported on this browser — downloaded tunl-open-world.png!' };
      }

      case 'maps_geo':
      case 'maps_google': {
        const q = (inputVal || '35.6762,139.6503').trim();
        const m = q.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
        const lat = m ? Math.max(-85, Math.min(85, Number(m[1]))) : 35.6762;
        const lon = m ? Math.max(-180, Math.min(180, Number(m[2]))) : 139.6503;
        const d = 0.04;
        const embedUrl = `https://www.openstreetmap.org/export/embed.html?bbox=${(lon - d).toFixed(4)}%2C${(lat - d).toFixed(4)}%2C${(lon + d).toFixed(4)}%2C${(lat + d).toFixed(4)}&layer=mapnik&marker=${lat.toFixed(4)}%2C${lon.toFixed(4)}`;
        if (ctx.openInAppEmbed?.({ url: embedUrl, title: `Map · ${lat.toFixed(3)}, ${lon.toFixed(3)}` })) {
          return { ok: true, message: 'Opened live Map iframe inside tunl.ac!' };
        }
        const geoUri = `geo:${lat},${lon}?q=${lat},${lon}(Tunl%20Pin)`;
        triggerHiddenAnchor(geoUri);
        return { ok: true, message: `Fired ${geoUri}` };
      }

      case 'maps_apple': {
        const q = encodeURIComponent(inputVal || '35.6762,139.6503');
        triggerHiddenAnchor(`maps://?q=${q}`);
        return { ok: true, message: `Fired maps://?q=${q}` };
      }

      case 'android_intent_maps': {
        const q = encodeURIComponent(inputVal || 'coffee near me');
        const fallback = encodeURIComponent(`https://maps.google.com/?q=${q}`);
        const uri = `intent://maps.google.com/maps?q=${q}#Intent;scheme=https;package=com.google.android.apps.maps;S.browser_fallback_url=${fallback};end`;
        triggerHiddenAnchor(uri);
        return { ok: true, message: 'Fired Android Maps intent:// URI (with Google Maps fallback).' };
      }

      case 'android_intent_youtube': {
        const q = encodeURIComponent(inputVal || '3d open world games');
        const fallback = encodeURIComponent(`https://www.youtube.com/results?search_query=${q}`);
        const uri = `intent://www.youtube.com/results?search_query=${q}#Intent;scheme=https;package=com.google.android.youtube;S.browser_fallback_url=${fallback};end`;
        triggerHiddenAnchor(uri);
        return { ok: true, message: 'Fired Android YouTube intent:// URI (with web fallback).' };
      }

      case 'android_intent_bibo': {
        const fallback = encodeURIComponent('https://bibo.run/');
        const uri = `intent://bibo.run/#Intent;scheme=https;action=android.intent.action.VIEW;S.browser_fallback_url=${fallback};end`;
        triggerHiddenAnchor(uri);
        return { ok: true, message: 'Fired Android VIEW intent:// for bibo.run!' };
      }

      case 'camera_capture_rear':
      case 'camera_capture_front': {
        const mode = actionId === 'camera_capture_front' ? 'user' : 'environment';
        const file = await openNativeFileInput({ accept: 'image/*', capture: mode });
        if (!file) return { ok: true, message: 'Camera picker closed without capturing.' };
        const imgUrl = URL.createObjectURL(file);
        ctx.spawnIntentProp?.({
          kind: 'photo',
          title: file.name || 'Camera Photo',
          subtitle: `${Math.max(1, Math.round(file.size / 1024))} KB · Camera`,
          imageUrl: imgUrl,
          color: '#ec4899',
        });
        return { ok: true, message: `Captured ${file.name} and spawned a 3D Photo Frame right in front of you!` };
      }

      case 'camera_stream_check': {
        if (!navigator.mediaDevices?.getUserMedia) {
          return { ok: false, message: 'getUserMedia() is unavailable in this browser/context.' };
        }
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        const track = stream.getVideoTracks()[0];
        const label = track?.label || 'Camera ready';
        stream.getTracks().forEach((t) => t.stop());
        return { ok: true, message: `Camera access granted: ${label} (released cleanly).` };
      }

      case 'pick_contacts': {
        if (!('contacts' in navigator) || !navigator.contacts?.select) {
          return { ok: false, message: 'Contact Picker API works in Chrome on Android (not exposed on this browser).' };
        }
        const picked = await navigator.contacts.select(['name', 'tel', 'email'], { multiple: true });
        if (!picked?.length) return { ok: true, message: 'No contacts selected.' };
        const names = picked.map((c) => c.name?.[0] || c.tel?.[0] || c.email?.[0] || 'Friend').slice(0, 6);
        for (const nm of names) {
          ctx.spawnIntentProp?.({ kind: 'friend', title: nm, color: '#f43f5e' });
        }
        return { ok: true, message: `Spawned ${names.length} friend avatar(s) right beside you: ${names.join(', ')}` };
      }

      case 'open_tel': {
        const clean = (inputVal || '+15550100').replace(/[^+\d#*,-]/g, '') || '+15550100';
        triggerHiddenAnchor(`tel:${clean}`);
        return { ok: true, message: `Launched phone dialer intent: tel:${clean}` };
      }

      case 'open_sms': {
        const body = encodeURIComponent(inputVal || `Meet me in tunl.ac open world! ${spotUrl}`);
        triggerHiddenAnchor(`sms:?&body=${body}`);
        return { ok: true, message: 'Launched native SMS composer intent (sms:).' };
      }

      case 'open_mailto': {
        const to = (inputVal || 'hello@tunl.ac').replace(/\s+/g, '');
        const subj = encodeURIComponent('Meet me in tunl.ac Open World');
        const body = encodeURIComponent(`Join me at coordinates (${Math.round(pos[0])}, ${Math.round(pos[2])}):\n${spotUrl}`);
        triggerHiddenAnchor(`mailto:${encodeURIComponent(to)}?subject=${subj}&body=${body}`);
        return { ok: true, message: `Launched email intent: mailto:${to}` };
      }

      case 'open_whatsapp': {
        const text = encodeURIComponent(`${inputVal || 'Join me in the Tunl 3D Open World!'} ${spotUrl}`);
        window.open(`https://wa.me/?text=${text}`, '_blank', 'noopener,noreferrer');
        return { ok: true, message: 'Opened WhatsApp share intent (wa.me).' };
      }

      case 'open_telegram': {
        const text = encodeURIComponent(inputVal || 'Join me in the Tunl 3D Open World!');
        triggerHiddenAnchor(`tg://msg_url?url=${encodeURIComponent(spotUrl)}&text=${text}`);
        return { ok: true, message: 'Fired Telegram intent (tg://msg_url).' };
      }

      case 'file_open_picker': {
        let file = null;
        if (typeof window.showOpenFilePicker === 'function') {
          const [handle] = await window.showOpenFilePicker({ multiple: false });
          file = await handle.getFile();
        } else {
          file = await openNativeFileInput({ accept: '*/*' });
        }
        if (!file) return { ok: true, message: 'File picker canceled.' };
        const kb = Math.max(1, Math.round(file.size / 1024));
        if ((file.type || '').startsWith('image/')) {
          ctx.spawnIntentProp?.({
            kind: 'photo',
            title: file.name,
            subtitle: `${kb} KB · Image File`,
            imageUrl: URL.createObjectURL(file),
            color: '#06b6d4',
          });
          return { ok: true, message: `Opened ${file.name} and spawned a 3D Photo Frame right in front of you!` };
        }
        let preview = `${kb} KB · ${file.type || 'file'}`;
        try {
          const txt = (await file.text()).trim().replace(/\s+/g, ' ').slice(0, 80);
          if (txt) preview = txt;
        } catch {}
        ctx.spawnIntentProp?.({ kind: 'file', title: file.name, subtitle: preview, color: '#06b6d4' });
        return { ok: true, message: `Opened ${file.name} (${kb} KB) and spawned a 3D File Holocube in front of you!` };
      }

      case 'file_save_snapshot': {
        const payload = JSON.stringify({
          app: 'tunl.ac',
          world: 'TUNL-WORLD-1',
          at: [Math.round(pos[0] * 100) / 100, Math.round(pos[2] * 100) / 100],
          url: spotUrl,
          savedAt: new Date().toISOString(),
        }, null, 2);
        if (typeof window.showSaveFilePicker === 'function') {
          const handle = await window.showSaveFilePicker({
            suggestedName: 'tunl-spot.tunl.json',
            types: [{ description: 'Tunl World Spot', accept: { 'application/json': ['.json', '.tunl'] } }],
          });
          const writable = await handle.createWritable();
          await writable.write(payload);
          await writable.close();
          return { ok: true, message: 'Saved tunl-spot.tunl.json via File Save Picker!' };
        }
        const dlUrl = URL.createObjectURL(new Blob([payload], { type: 'application/json' }));
        triggerHiddenAnchor(dlUrl, { download: 'tunl-spot.tunl.json' });
        setTimeout(() => URL.revokeObjectURL(dlUrl), 1500);
        return { ok: true, message: 'Downloaded tunl-spot.tunl.json!' };
      }

      case 'pay_upi': {
        const pa = encodeURIComponent(inputVal || 'demo@upi');
        const uri = `upi://pay?pa=${pa}&pn=Tunl%20Open%20World&am=1.00&cu=INR&tn=Tunl%20Intent%20Demo`;
        triggerHiddenAnchor(uri);
        return { ok: true, message: `Fired UPI payment intent: ${uri}` };
      }

      case 'phantom_send_custom':
      case 'phantom_send_005':
      case 'phantom_send_025': {
        const amt = actionId === 'phantom_send_005'
          ? 0.05
          : actionId === 'phantom_send_025'
            ? 0.25
            : sanitizeSolAmount(inputVal, 0.1);
        const launch = buildPhantomSolLaunch(amt, { pageUrl: spotUrl });
        ctx.spawnIntentProp?.({
          kind: 'beacon',
          title: `Phantom · ${launch.amount} SOL`,
          subtitle: PHANTOM_SHORT_ADDRESS,
          color: '#ab9ff2',
        });
        triggerHiddenAnchor(launch.primaryHref);
        return {
          ok: true,
          message: `Opening Phantom for ${launch.amount} SOL → ${PHANTOM_SHORT_ADDRESS} (${launch.isAndroid ? 'Android app.phantom intent' : 'solana: URI'})`,
        };
      }

      case 'phantom_browse_app': {
        const launch = buildPhantomSolLaunch(0.1, { pageUrl: spotUrl });
        window.open(launch.phantomBrowseUrl, '_blank', 'noopener,noreferrer');
        return { ok: true, message: 'Opened Tunl Intent Village inside Phantom in-app browser!' };
      }

      case 'phantom_copy_addr': {
        await navigator.clipboard?.writeText(PHANTOM_SOL_ADDRESS);
        return { ok: true, message: `Copied Solana wallet: ${PHANTOM_SOL_ADDRESS}` };
      }

      case 'ai_walk_to_phantom': {
        const amt = sanitizeSolAmount(inputVal, 0.1);
        ctx.sendAiToPhantom?.(amt);
        return { ok: true, message: `Sent My AI walking to Phantom for ${amt} SOL!` };
      }

      case 'pay_solana': {
        const dest = inputVal && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(inputVal) ? inputVal : PHANTOM_SOL_ADDRESS;
        const launch = buildPhantomSolLaunch(0.1, { address: dest, pageUrl: spotUrl });
        triggerHiddenAnchor(launch.primaryHref);
        return { ok: true, message: `Opening Phantom for 0.1 SOL → ${dest.slice(0, 4)}…${dest.slice(-4)}` };
      }

      case 'pay_request_api': {
        if (typeof window.PaymentRequest === 'undefined') {
          return { ok: false, message: 'PaymentRequest API is not supported in this browser.' };
        }
        const methods = [{ supportedMethods: 'https://google.com/pay' }];
        const details = { total: { label: 'Tunl Demo Item', amount: { currency: 'USD', value: '0.01' } } };
        const req = new PaymentRequest(methods, details);
        const canPay = await req.canMakePayment?.().catch(() => false);
        return { ok: true, message: `PaymentRequest API available! canMakePayment(Google Pay) = ${Boolean(canPay)}.` };
      }

      case 'calendar_ics': {
        const title = (inputVal || 'Tunl Open World Build Meetup').replace(/[\r\n,;]/g, ' ');
        const now = new Date();
        const start = new Date(now.getTime() + 3600_000);
        const end = new Date(start.getTime() + 3600_000);
        const fmt = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
        const ics = [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'PRODID:-//tunl.ac//Open World//EN',
          'BEGIN:VEVENT',
          `UID:tunl-${Date.now()}@tunl.ac`,
          `DTSTAMP:${fmt(now)}`,
          `DTSTART:${fmt(start)}`,
          `DTEND:${fmt(end)}`,
          `SUMMARY:${title}`,
          `DESCRIPTION:Meet in Tunl Open World: ${spotUrl}`,
          `URL:${spotUrl}`,
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n');
        const dlUrl = URL.createObjectURL(new Blob([ics], { type: 'text/calendar;charset=utf-8' }));
        triggerHiddenAnchor(dlUrl, { download: 'tunl-meetup.ics' });
        setTimeout(() => URL.revokeObjectURL(dlUrl), 1500);
        return { ok: true, message: 'Created tunl-meetup.ics — open it to add directly to your Calendar!' };
      }

      case 'calendar_webcal': {
        triggerHiddenAnchor('webcal://tunl.ac/events.ics');
        return { ok: true, message: 'Fired webcal://tunl.ac/events.ics calendar subscription intent.' };
      }

      case 'clipboard_copy_spot': {
        await navigator.clipboard.writeText(spotUrl);
        return { ok: true, message: `Copied deep link: ${spotUrl}` };
      }

      case 'clipboard_read': {
        if (!navigator.clipboard?.readText) {
          return { ok: false, message: 'Clipboard readText() is blocked or unavailable in this browser.' };
        }
        const txt = (await navigator.clipboard.readText()).trim();
        if (!txt) return { ok: true, message: 'Clipboard is empty.' };
        ctx.spawnIntentProp?.({ kind: 'sign', title: 'Clipboard Note', subtitle: txt.slice(0, 96), color: '#84cc16' });
        return { ok: true, message: `Spawned 3D Holo Sign: "${txt.slice(0, 64)}"` };
      }

      case 'device_gps': {
        if (!navigator.geolocation) return { ok: false, message: 'Geolocation API unavailable.' };
        const fix = await new Promise((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10_000 });
        });
        const { latitude, longitude, accuracy } = fix.coords;
        const coordText = `${latitude.toFixed(5)}, ${longitude.toFixed(5)} (±${Math.round(accuracy)}m)`;
        ctx.spawnIntentProp?.({ kind: 'beacon', title: 'Live GPS Lock', subtitle: coordText, color: '#2dd4bf' });
        return { ok: true, message: `GPS Lock ${coordText} — spawned a 3D GPS Beacon right in front of you!` };
      }

      case 'device_wakelock': {
        if (!navigator.wakeLock?.request) {
          return { ok: false, message: 'Screen Wake Lock API is not supported on this browser.' };
        }
        if (activeWakeLock && !activeWakeLock.released) {
          await activeWakeLock.release();
          activeWakeLock = null;
          return { ok: true, message: 'Screen Wake Lock released.' };
        }
        activeWakeLock = await navigator.wakeLock.request('screen');
        return { ok: true, message: 'Screen Wake Lock is ACTIVE — your display will stay awake!' };
      }

      case 'notify_send': {
        if (typeof window.Notification === 'undefined') {
          return { ok: false, message: 'Notifications API is unavailable in this browser.' };
        }
        const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
        if (perm !== 'granted') return { ok: false, message: `Notification permission: ${perm}.` };
        new Notification('tunl.ac Open World', {
          body: `Bell Herald says hi from (${Math.round(pos[0])}, ${Math.round(pos[2])})!`,
          icon: './icons/icon-192.png',
        });
        return { ok: true, message: 'Dispatched OS Notification!' };
      }

      case 'badge_set': {
        if (!navigator.setAppBadge) {
          return { ok: false, message: 'App Badging API requires an installed PWA on supported browsers.' };
        }
        await navigator.setAppBadge(3);
        return { ok: true, message: 'App icon badge set to 3!' };
      }

      case 'badge_clear': {
        if (!navigator.clearAppBadge) {
          return { ok: false, message: 'App Badging API is unavailable on this browser.' };
        }
        await navigator.clearAppBadge();
        return { ok: true, message: 'App icon badge cleared.' };
      }

      case 'passkey_check': {
        const hasWebAuthn = typeof window.PublicKeyCredential !== 'undefined';
        const platformAuth = hasWebAuthn && PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable
          ? await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false)
          : false;
        const hasWebOtp = 'OTPCredential' in window;
        return {
          ok: true,
          message: `WebAuthn: ${hasWebAuthn ? 'Yes' : 'No'} · Biometric/Passkey: ${platformAuth ? 'Ready' : 'No'} · WebOTP: ${hasWebOtp ? 'Supported' : 'No'}`,
        };
      }

      case 'passkey_prompt': {
        if (!navigator.credentials?.create || typeof window.PublicKeyCredential === 'undefined') {
          return { ok: false, message: 'WebAuthn Passkeys are not supported in this browser/origin.' };
        }
        const challenge = crypto.getRandomValues(new Uint8Array(32));
        const userId = crypto.getRandomValues(new Uint8Array(16));
        const cred = await navigator.credentials.create({
          publicKey: {
            challenge,
            rp: { name: 'tunl.ac Open World', id: window.location.hostname },
            user: { id: userId, name: 'explorer@tunl.ac', displayName: 'Tunl Explorer' },
            pubKeyCredParams: [{ alg: -7, type: 'public-key' }, { alg: -257, type: 'public-key' }],
            authenticatorSelection: { userVerification: 'preferred' },
            timeout: 30_000,
          },
        });
        if (cred) {
          ctx.spawnIntentProp?.({ kind: 'beacon', title: 'Passkey Verified', subtitle: `ID ${cred.id.slice(0, 14)}…`, color: '#a855f7' });
        }
        return { ok: true, message: cred ? `Passkey created & spawned 3D Verified Badge! (${cred.id.slice(0, 16)}…)` : 'Passkey dialog closed.' };
      }

      case 'hw_nfc': {
        if (!('NDEFReader' in window)) {
          return { ok: false, message: 'Web NFC works in Chrome on Android over HTTPS.' };
        }
        const reader = new window.NDEFReader();
        await reader.scan();
        reader.onreading = (ev) => {
          const serial = ev.serialNumber || 'NFC Tag';
          ctx.spawnIntentProp?.({ kind: 'beacon', title: 'NFC Tag Read', subtitle: serial, color: '#3b82f6' });
          ctx.showToast?.(`NFC tag read & spawned! (${serial})`);
        };
        return { ok: true, message: 'Web NFC scanner active — tap an NFC tag to spawn a 3D Tag Beacon!' };
      }

      case 'hw_bluetooth': {
        if (!navigator.bluetooth?.requestDevice) {
          return { ok: false, message: 'Web Bluetooth is unavailable on this browser.' };
        }
        const dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true });
        const devName = dev.name || dev.id || 'Bluetooth Device';
        ctx.spawnIntentProp?.({ kind: 'beacon', title: 'Bluetooth', subtitle: devName, color: '#3b82f6' });
        return { ok: true, message: `Selected ${devName} and spawned a 3D Device Orb in front of you!` };
      }

      case 'hw_usb': {
        if (!navigator.usb?.requestDevice) {
          return { ok: false, message: 'WebUSB is unavailable on this browser.' };
        }
        const dev = await navigator.usb.requestDevice({ filters: [] });
        const devName = dev.productName || `USB ${dev.vendorId || ''}`.trim();
        ctx.spawnIntentProp?.({ kind: 'beacon', title: 'WebUSB', subtitle: devName, color: '#3b82f6' });
        return { ok: true, message: `Selected ${devName} and spawned a 3D Device Orb in front of you!` };
      }

      case 'hw_serial': {
        if (!navigator.serial?.requestPort) {
          return { ok: false, message: 'Web Serial is available on Desktop Chromium browsers.' };
        }
        const port = await navigator.serial.requestPort();
        const info = port.getInfo?.() || {};
        const portName = info.usbVendorId ? `VID ${info.usbVendorId}` : 'Serial Port';
        ctx.spawnIntentProp?.({ kind: 'beacon', title: 'Web Serial', subtitle: portName, color: '#3b82f6' });
        return { ok: true, message: `Selected Serial port (${portName}) and spawned a 3D Device Orb!` };
      }

      case 'media_play': {
        stopActiveMedia();
        const blobUrl = createSynthWavBlobUrl();
        const audio = new Audio(blobUrl);
        audio.loop = true;
        await audio.play();
        activeMediaState = { audio, blobUrl };
        if ('mediaSession' in navigator) {
          try {
            navigator.mediaSession.metadata = new MediaMetadata({
              title: 'Tunl Open World Synth',
              artist: 'DJ Media · Intent Plaza',
              album: 'tunl.ac',
              artwork: [{ src: './icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
            });
            navigator.mediaSession.playbackState = 'playing';
            navigator.mediaSession.setActionHandler('pause', () => { audio.pause(); navigator.mediaSession.playbackState = 'paused'; });
            navigator.mediaSession.setActionHandler('play', () => { audio.play(); navigator.mediaSession.playbackState = 'playing'; });
            navigator.mediaSession.setActionHandler('stop', () => stopActiveMedia());
          } catch {}
        }
        return { ok: true, message: 'Playing synth loop + registered OS lock-screen Media Session controls!' };
      }

      case 'media_stop': {
        const stopped = stopActiveMedia();
        return { ok: true, message: stopped ? 'Stopped Media Session playback.' : 'No media session currently playing.' };
      }

      case 'inbound_share_status': {
        const received = ctx.getInboundState?.()?.share;
        if (received) {
          ctx.spawnIntentProp?.({
            kind: 'sign',
            title: received.title || 'Shared Into Tunl',
            subtitle: received.text || received.url || 'Share Target',
            color: '#0ea5e9',
          });
          return { ok: true, message: `Spawned received Share Target in 3D → "${received.title || received.text || received.url}"` };
        }
        return { ok: true, message: 'share_target is registered in manifest.webmanifest! Install Tunl PWA and share from any Android app to spawn it right here.' };
      }

      case 'inbound_share_sim': {
        const u = new URL(window.location.href);
        u.searchParams.set('world', '1');
        u.searchParams.set('share_title', 'Demo Pin');
        u.searchParams.set('share_text', 'Shared via Web Share Target');
        u.searchParams.set('share_url', 'https://tunl.ac/');
        window.history.replaceState({}, '', u.toString());
        ctx.setInboundShare?.({ title: 'Demo Pin', text: 'Shared via Web Share Target', url: 'https://tunl.ac/' });
        ctx.spawnIntentProp?.({
          kind: 'sign',
          title: 'Demo Pin',
          subtitle: 'Shared via Web Share Target',
          color: '#0ea5e9',
        });
        return { ok: true, message: 'Simulated inbound share_target and spawned a 3D Holo Sign right in front of you!' };
      }

      case 'protocol_register': {
        if (!navigator.registerProtocolHandler) {
          return { ok: false, message: 'registerProtocolHandler() is unsupported on this browser (manifest protocol_handlers still active for installed PWAs).' };
        }
        const tpl = `${window.location.origin}${window.location.pathname}?world=1&protocol=%s`;
        navigator.registerProtocolHandler('web+tunl', tpl);
        return { ok: true, message: 'Requested registration of web+tunl:// protocol handler!' };
      }

      case 'protocol_list_24': {
        return { ok: true, message: `24 safelisted schemes + web+*: ${SAFELISTED_WEB_SCHEMES.join(', ')}` };
      }

      case 'inbound_files_status': {
        const files = ctx.getInboundState?.()?.launchedFiles || [];
        if (files.length > 0) {
          return { ok: true, message: `Opened via LaunchQueue: ${files.map((f) => `${f.name} (${f.size} B)`).join(', ')}` };
        }
        const supported = 'launchQueue' in window;
        return {
          ok: true,
          message: supported
            ? 'window.launchQueue is active for .tunl, .json, .geojson & .gpx files when Tunl PWA is installed!'
            : 'file_handlers declared in manifest.webmanifest (LaunchQueue activates on Desktop Chromium / ChromeOS PWAs).',
        };
      }

      case 'pwa_install_or_shortcuts': {
        const outcome = await ctx.triggerPwaInstall?.();
        if (outcome) return { ok: true, message: outcome };
        return { ok: true, message: 'Manifest shortcuts active: Open World Intent Plaza, New 3D Game Room, Multi-AI War Room & Blog. Use browser menu → Install App.' };
      }

      case 'webmcp_register': {
        const mc = navigator.modelContext;
        if (mc?.registerTool || mc?.provideContext) {
          const tool = {
            name: 'tunl_list_web_intents',
            description: 'List all 23 roaming Web App Intent NPCs in the Tunl Open World with live coordinates.',
            inputSchema: { type: 'object', properties: {} },
            execute: async () => ({
              intents: WEB_INTENT_NPCS.map((n) => ({ id: n.id, name: n.name, category: n.category, api: n.api, home: n.home })),
            }),
          };
          if (mc.registerTool) mc.registerTool(tool);
          else mc.provideContext({ tools: [tool] });
          return { ok: true, message: 'Registered tunl_list_web_intents with browser WebMCP (navigator.modelContext)!' };
        }
        return { ok: true, message: 'Browser WebMCP (navigator.modelContext) flag not enabled yet — Tunl exposes all 23 intents via Copy AI Link & MCP!' };
      }

      case 'open_connect_ai': {
        ctx.openConnectAi?.();
        return { ok: true, message: 'Opened Connect AI Agent panel!' };
      }

      default:
        return { ok: false, message: `Unknown intent action: ${actionId}` };
    }
  } catch (err) {
    if (err?.name === 'AbortError' || err?.name === 'NotAllowedError') {
      return { ok: false, message: err.message || 'Canceled or permission dismissed.' };
    }
    return { ok: false, message: err?.message || String(err) };
  }
}
