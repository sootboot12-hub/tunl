// tunl.ac — Roaming Web App Intent NPCs & Real Browser Intent Executors
// Every standard Web App Intent (Outbound, System Picker, Device, Inbound PWA & AI)
// lives in the Tunl Open World as a playful roaming NPC you walk up to and talk to.

export const SAFELISTED_WEB_SCHEMES = Object.freeze([
  'bitcoin', 'ftp', 'ftps', 'geo', 'im', 'irc', 'ircs', 'magnet',
  'mailto', 'matrix', 'mms', 'news', 'nntp', 'openpgp4fpr', 'sftp',
  'sip', 'sms', 'smsto', 'ssh', 'tel', 'urn', 'webcal', 'wtai', 'xmpp',
]);

// All 23 Web App Intents placed playfully across the flat Sanctuary Meadow (r <= 27m)
// Player spawns at [0, 7] facing -Z, so the first wave is immediately visible roaming ahead.
export const WEB_INTENT_NPCS = Object.freeze([
  // --- Wave 1: Everyday Outbound & Core Pickers (right ahead of spawn) ---
  {
    id: 'intent-share',
    name: 'Share Scout',
    shortLabel: 'Share',
    category: 'OUTBOUND',
    api: 'navigator.share()',
    color: '#38bdf8',
    playStyle: 'hop',
    home: [-5.5, -1.5],
    wanderRadius: 4.5,
    speed: 2.35,
    greeting: 'Hey! Want to beam your spot in the Tunl Open World straight to any native app using the Web Share Sheet?',
    input: { placeholder: 'Optional share note...', defaultValue: 'Come explore the Tunl Open World with me!' },
    actions: [
      { id: 'web_share_link', label: 'Open Native Share Sheet (Link)' },
      { id: 'web_share_snapshot', label: 'Share 3D World Snapshot PNG' },
    ],
  },
  {
    id: 'intent-maps',
    name: 'Geo Guide',
    shortLabel: 'Maps',
    category: 'OUTBOUND',
    api: 'geo: / maps:// / Google Maps',
    color: '#10b981',
    playStyle: 'chase',
    home: [5.5, -1.5],
    wanderRadius: 4.8,
    speed: 2.45,
    greeting: 'Exploring maps? I can fire a native geo: or Maps navigation intent straight from your browser!',
    input: { placeholder: 'lat,lng or place name', defaultValue: '35.6762,139.6503' },
    actions: [
      { id: 'maps_geo', label: 'Open geo: Native Maps Intent' },
      { id: 'maps_google', label: 'Open in Google Maps' },
      { id: 'maps_apple', label: 'Open in Apple Maps (maps://)' },
    ],
  },
  {
    id: 'intent-camera',
    name: 'Camera Snap',
    shortLabel: 'Camera',
    category: 'PICKER',
    api: '<input capture> / getUserMedia()',
    color: '#ec4899',
    playStyle: 'twirl',
    home: [0, -6.2],
    wanderRadius: 4.4,
    speed: 2.3,
    greeting: 'Say cheese! Talk to me anytime to pop open your device camera picker or test live camera capture.',
    actions: [
      { id: 'camera_capture_rear', label: 'Open Rear Camera Picker' },
      { id: 'camera_capture_front', label: 'Open Selfie Camera Picker' },
      { id: 'camera_stream_check', label: 'Request Live Camera Stream' },
    ],
  },
  {
    id: 'intent-android-uri',
    name: 'Intent Runner',
    shortLabel: 'Intent://',
    category: 'OUTBOUND',
    api: 'intent://...#Intent;...;end',
    color: '#22c55e',
    playStyle: 'dash',
    home: [-9.8, -5.8],
    wanderRadius: 5.0,
    speed: 2.9,
    greeting: 'Chrome on Android understands raw intent:// URIs with package targeting and safe browser fallbacks!',
    input: { placeholder: 'Search query or path', defaultValue: 'coffee near me' },
    actions: [
      { id: 'android_intent_maps', label: 'Fire Android Maps intent://' },
      { id: 'android_intent_youtube', label: 'Fire Android YouTube intent://' },
      { id: 'android_intent_bibo', label: 'Fire bibo.run HTTPS intent://' },
    ],
  },
  {
    id: 'intent-contacts',
    name: 'Contact Buddy',
    shortLabel: 'Contacts',
    category: 'PICKER',
    api: 'navigator.contacts.select()',
    color: '#f43f5e',
    playStyle: 'wave',
    home: [9.8, -5.8],
    wanderRadius: 4.6,
    speed: 2.2,
    greeting: 'Need to invite friends? On Android Chrome I can launch the native OS Contact Picker safely without storing your address book.',
    actions: [
      { id: 'pick_contacts', label: 'Open OS Contact Picker' },
    ],
  },
  {
    id: 'intent-phone',
    name: 'Phone Operator',
    shortLabel: 'Phone',
    category: 'OUTBOUND',
    api: 'tel: URI scheme',
    color: '#f59e0b',
    playStyle: 'groove',
    home: [-4.5, -11.5],
    wanderRadius: 4.6,
    speed: 2.25,
    greeting: 'Ring ring! Enter any number and I will hand it straight to your native Phone Dialer via tel:.',
    input: { placeholder: 'Phone number (e.g. +15550100)', defaultValue: '+15550100' },
    actions: [
      { id: 'open_tel', label: 'Open Phone Dialer (tel:)' },
    ],
  },
  {
    id: 'intent-sms',
    name: 'SMS Courier',
    shortLabel: 'SMS',
    category: 'OUTBOUND',
    api: 'sms:?body= URI scheme',
    color: '#eab308',
    playStyle: 'dash',
    home: [4.5, -11.5],
    wanderRadius: 4.6,
    speed: 2.65,
    greeting: 'Quick text? I trigger the native SMS app composer with a prefilled message body!',
    input: { placeholder: 'SMS message body...', defaultValue: 'Meet me in tunl.ac open world!' },
    actions: [
      { id: 'open_sms', label: 'Open SMS Composer (sms:)' },
    ],
  },
  {
    id: 'intent-mail',
    name: 'Mail Postman',
    shortLabel: 'Mail',
    category: 'OUTBOUND',
    api: 'mailto: URI scheme',
    color: '#f97316',
    playStyle: 'hop',
    home: [-12.5, -11.5],
    wanderRadius: 5.0,
    speed: 2.35,
    greeting: 'Special delivery! Tap below to fire a mailto: intent straight into your default email app.',
    input: { placeholder: 'Recipient email (optional)', defaultValue: 'hello@tunl.ac' },
    actions: [
      { id: 'open_mailto', label: 'Compose Email (mailto:)' },
    ],
  },

  // --- Wave 2: Chat Apps, Files, Payments, Calendar, Clipboard, GPS, Alerts, Passkey ---
  {
    id: 'intent-chat-apps',
    name: 'Chat Envoy',
    shortLabel: 'WhatsApp',
    category: 'OUTBOUND',
    api: 'wa.me / tg:// / facetime:',
    color: '#14b8a6',
    playStyle: 'wave',
    home: [12.5, -11.5],
    wanderRadius: 5.0,
    speed: 2.4,
    greeting: 'Want to drop a world invite in WhatsApp or Telegram? I handle messaging app deep-link intents!',
    input: { placeholder: 'Message to send...', defaultValue: 'Join me in the Tunl 3D Open World!' },
    actions: [
      { id: 'open_whatsapp', label: 'Open WhatsApp Intent (wa.me)' },
      { id: 'open_telegram', label: 'Open Telegram Intent (tg://)' },
    ],
  },
  {
    id: 'intent-files',
    name: 'File Archivist',
    shortLabel: 'Files',
    category: 'PICKER',
    api: 'showOpenFilePicker / Save',
    color: '#06b6d4',
    playStyle: 'chase',
    home: [-15.5, -3.0],
    wanderRadius: 5.2,
    speed: 2.2,
    greeting: 'I speak native File Open & File Save pickers! Pick any local file to inspect, or export your current world position.',
    actions: [
      { id: 'file_open_picker', label: 'Open File Picker' },
      { id: 'file_save_snapshot', label: 'Save World Position JSON' },
    ],
  },
  {
    id: 'intent-payments',
    name: 'Pay Merchant',
    shortLabel: 'Pay / UPI',
    category: 'OUTBOUND',
    api: 'PaymentRequest / upi:// / solana:',
    color: '#8b5cf6',
    playStyle: 'twirl',
    home: [15.5, -3.0],
    wanderRadius: 5.2,
    speed: 2.35,
    greeting: 'Need a payment intent? Test UPI deep links, Solana Pay URIs, Bitcoin URIs, or the browser PaymentRequest sheet.',
    input: { placeholder: 'UPI ID or wallet address', defaultValue: 'demo@upi' },
    actions: [
      { id: 'pay_upi', label: 'Launch UPI Intent (upi://pay)' },
      { id: 'pay_solana', label: 'Launch Solana Pay (solana:)' },
      { id: 'pay_request_api', label: 'Test PaymentRequest Sheet' },
    ],
  },
  {
    id: 'intent-calendar',
    name: 'Calendar Keeper',
    shortLabel: 'Calendar',
    category: 'OUTBOUND',
    api: 'webcal:// & .ics Event Intent',
    color: '#6366f1',
    playStyle: 'groove',
    home: [-9.0, -17.8],
    wanderRadius: 5.0,
    speed: 2.15,
    greeting: 'Schedule a Tunl build party! I generate a native .ics calendar event or launch a webcal:// subscription intent.',
    input: { placeholder: 'Event title...', defaultValue: 'Tunl Open World Build Meetup' },
    actions: [
      { id: 'calendar_ics', label: 'Add Event to Calendar (.ics)' },
      { id: 'calendar_webcal', label: 'Open webcal:// Intent' },
    ],
  },
  {
    id: 'intent-clipboard',
    name: 'Clip Scribe',
    shortLabel: 'Clipboard',
    category: 'PICKER',
    api: 'navigator.clipboard',
    color: '#84cc16',
    playStyle: 'hop',
    home: [0, -17.2],
    wanderRadius: 5.0,
    speed: 2.4,
    greeting: 'Copy or paste across apps! I can copy a deep link to your exact 3D coordinates or read clipboard text.',
    actions: [
      { id: 'clipboard_copy_spot', label: 'Copy Deep Link to This Spot' },
      { id: 'clipboard_read', label: 'Read Clipboard Text' },
    ],
  },
  {
    id: 'intent-gps-wake',
    name: 'GPS Ranger',
    shortLabel: 'GPS & Wake',
    category: 'DEVICE',
    api: 'geolocation + wakeLock',
    color: '#2dd4bf',
    playStyle: 'dash',
    home: [9.0, -17.8],
    wanderRadius: 5.2,
    speed: 2.75,
    greeting: 'Ready for an expedition? I invoke the OS Geolocation fix prompt and Screen Wake Lock so your screen never sleeps.',
    actions: [
      { id: 'device_gps', label: 'Get Live GPS Coordinates' },
      { id: 'device_wakelock', label: 'Toggle Screen Wake Lock' },
    ],
  },
  {
    id: 'intent-notifications',
    name: 'Bell Herald',
    shortLabel: 'Alerts',
    category: 'DEVICE',
    api: 'Notification + setAppBadge()',
    color: '#fb7185',
    playStyle: 'hop',
    home: [-16.5, -13.5],
    wanderRadius: 5.0,
    speed: 2.45,
    greeting: 'Ding! Talk to me to request OS Notification permission, pop a real notification, or set a badge count on the app icon.',
    actions: [
      { id: 'notify_send', label: 'Send OS Notification' },
      { id: 'badge_set', label: 'Set App Icon Badge (3)' },
      { id: 'badge_clear', label: 'Clear App Icon Badge' },
    ],
  },
  {
    id: 'intent-passkey',
    name: 'Passkey Guard',
    shortLabel: 'Passkey',
    category: 'PICKER',
    api: 'WebAuthn + WebOTP',
    color: '#a855f7',
    playStyle: 'wave',
    home: [16.5, -13.5],
    wanderRadius: 5.0,
    speed: 2.1,
    greeting: 'Biometric & Passkey gatekeeper! I check platform authenticator support and can trigger the native Passkey prompt.',
    actions: [
      { id: 'passkey_check', label: 'Check Passkey & WebOTP Support' },
      { id: 'passkey_prompt', label: 'Trigger Native Passkey Create' },
    ],
  },

  // --- Wave 3: Hardware, Media, Inbound PWA Intents & AI WebMCP ---
  {
    id: 'intent-hardware',
    name: 'Hardware Tinker',
    shortLabel: 'NFC / BT',
    category: 'DEVICE',
    api: 'Web NFC / Bluetooth / USB / Serial',
    color: '#3b82f6',
    playStyle: 'chase',
    home: [-17.0, 5.5],
    wanderRadius: 5.2,
    speed: 2.3,
    greeting: 'Want to talk to real-world hardware? I launch native OS pickers for Web NFC tags, Bluetooth devices, USB, and Serial ports!',
    actions: [
      { id: 'hw_nfc', label: 'Scan NFC Tag (Android Chrome)' },
      { id: 'hw_bluetooth', label: 'Open Bluetooth Device Picker' },
      { id: 'hw_usb', label: 'Open USB Device Picker' },
      { id: 'hw_serial', label: 'Open Serial Port Picker' },
    ],
  },
  {
    id: 'intent-media',
    name: 'DJ Media',
    shortLabel: 'Media DJ',
    category: 'DEVICE',
    api: 'navigator.mediaSession',
    color: '#d946ef',
    playStyle: 'groove',
    home: [17.0, 5.5],
    wanderRadius: 5.2,
    speed: 2.55,
    greeting: 'Drop a beat! I play a live synth chord and wire your OS lock-screen Media Session controls (Play / Pause / Next).',
    actions: [
      { id: 'media_play', label: 'Play Synth + Lock-Screen Media' },
      { id: 'media_stop', label: 'Stop Media Session' },
    ],
  },
  {
    id: 'intent-share-target',
    name: 'Inbox Catcher',
    shortLabel: 'Share Inbox',
    category: 'INBOUND PWA',
    api: 'manifest share_target',
    color: '#0ea5e9',
    playStyle: 'hop',
    home: [-11.5, 11.5],
    wanderRadius: 5.0,
    speed: 2.3,
    greeting: 'Installed Tunl as a PWA? Other Android apps can share links & text straight into me via manifest share_target!',
    actions: [
      { id: 'inbound_share_status', label: 'Inspect Received Share Intent' },
      { id: 'inbound_share_sim', label: 'Test Share Target URL (?share_text=)' },
    ],
  },
  {
    id: 'intent-protocols',
    name: 'Protocol Mage',
    shortLabel: 'Protocols',
    category: 'INBOUND PWA',
    api: 'protocol_handlers / web+tunl://',
    color: '#a78bfa',
    playStyle: 'twirl',
    home: [11.5, 11.5],
    wanderRadius: 5.0,
    speed: 2.25,
    greeting: 'I register custom web+tunl:// links and know all 24 HTML-safelisted browser protocol schemes!',
    actions: [
      { id: 'protocol_register', label: 'Register web+tunl:// Handler' },
      { id: 'protocol_list_24', label: 'Show All 24 Safelisted Schemes' },
    ],
  },
  {
    id: 'intent-file-handler',
    name: 'Trail Loader',
    shortLabel: 'File Open',
    category: 'INBOUND PWA',
    api: 'file_handlers + launchQueue',
    color: '#34d399',
    playStyle: 'chase',
    home: [-5.5, 15.5],
    wanderRadius: 4.8,
    speed: 2.35,
    greeting: 'Tunl declares file_handlers for .tunl, .json, .geojson & .gpx! Double-click one in your OS or test opening one here.',
    actions: [
      { id: 'inbound_files_status', label: 'Check LaunchQueue Files' },
      { id: 'file_open_picker', label: 'Open .tunl / .gpx / .json File' },
    ],
  },
  {
    id: 'intent-shortcuts',
    name: 'Shortcut Dash',
    shortLabel: 'Shortcuts',
    category: 'INBOUND PWA',
    api: 'shortcuts + launch_handler + Deep Links',
    color: '#fbbf24',
    playStyle: 'dash',
    home: [5.5, 15.5],
    wanderRadius: 4.8,
    speed: 2.95,
    greeting: 'Long-press the installed Tunl icon for OS App Shortcuts, or jump straight to any coordinate with a deep-link URL!',
    actions: [
      { id: 'pwa_install_or_shortcuts', label: 'Install PWA / View Shortcuts' },
      { id: 'clipboard_copy_spot', label: 'Copy Current Deep Link URL' },
    ],
  },
  {
    id: 'intent-webmcp',
    name: 'Agent Nova',
    shortLabel: 'AI WebMCP',
    category: 'AI INTENT',
    api: 'navigator.modelContext / MCP',
    color: '#60a5fa',
    playStyle: 'twirl',
    home: [0, -23.0],
    wanderRadius: 5.5,
    speed: 2.5,
    greeting: 'Hello explorer! I expose Tunl Open World intents to browser AI agents via WebMCP (navigator.modelContext) and Tunl AI Link.',
    actions: [
      { id: 'webmcp_register', label: 'Register WebMCP World Tools' },
      { id: 'open_connect_ai', label: 'Open Connect AI Agent Panel' },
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

      case 'maps_geo': {
        const q = inputVal || '35.6762,139.6503';
        const isCoords = /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(q);
        const geoUri = isCoords
          ? `geo:${q.replace(/\s+/g, '')}?q=${encodeURIComponent(q.replace(/\s+/g, ''))}(Tunl%20Pin)`
          : `geo:0,0?q=${encodeURIComponent(q)}`;
        triggerHiddenAnchor(geoUri);
        return { ok: true, message: `Fired ${geoUri}` };
      }

      case 'maps_google': {
        const q = encodeURIComponent(inputVal || '35.6762,139.6503');
        window.open(`https://maps.google.com/?q=${q}`, '_blank', 'noopener,noreferrer');
        return { ok: true, message: 'Opened Google Maps navigation link.' };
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
        return { ok: true, message: `Captured ${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB, ${file.type || 'image'}).` };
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
        const names = picked.map((c) => c.name?.[0] || c.tel?.[0] || c.email?.[0] || 'Contact').slice(0, 4);
        return { ok: true, message: `Picked ${picked.length} contact(s): ${names.join(', ')}` };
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
        if (typeof window.showOpenFilePicker === 'function') {
          const [handle] = await window.showOpenFilePicker({ multiple: false });
          const file = await handle.getFile();
          return { ok: true, message: `Opened ${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB) via File System Access API.` };
        }
        const file = await openNativeFileInput({ accept: '*/*' });
        if (!file) return { ok: true, message: 'File picker canceled.' };
        return { ok: true, message: `Opened ${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB).` };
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

      case 'pay_solana': {
        const dest = encodeURIComponent(inputVal && inputVal.length > 20 ? inputVal : '11111111111111111111111111111111');
        const uri = `solana:${dest}?amount=0.001&label=Tunl%20Open%20World`;
        triggerHiddenAnchor(uri);
        return { ok: true, message: `Fired Solana Pay URI: ${uri}` };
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
        const txt = await navigator.clipboard.readText();
        return { ok: true, message: txt ? `Clipboard: "${txt.slice(0, 80)}"` : 'Clipboard is empty.' };
      }

      case 'device_gps': {
        if (!navigator.geolocation) return { ok: false, message: 'Geolocation API unavailable.' };
        const fix = await new Promise((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10_000 });
        });
        const { latitude, longitude, accuracy } = fix.coords;
        return { ok: true, message: `GPS Lock: ${latitude.toFixed(5)}, ${longitude.toFixed(5)} (±${Math.round(accuracy)}m)` };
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
        return { ok: true, message: cred ? `Passkey created! Credential ID: ${cred.id.slice(0, 18)}…` : 'Passkey dialog closed.' };
      }

      case 'hw_nfc': {
        if (!('NDEFReader' in window)) {
          return { ok: false, message: 'Web NFC works in Chrome on Android over HTTPS.' };
        }
        const reader = new window.NDEFReader();
        await reader.scan();
        reader.onreading = (ev) => {
          ctx.showToast?.(`NFC tag read! Serial: ${ev.serialNumber || 'detected'}`);
        };
        return { ok: true, message: 'Web NFC scanner active — tap an NFC tag to the back of your phone!' };
      }

      case 'hw_bluetooth': {
        if (!navigator.bluetooth?.requestDevice) {
          return { ok: false, message: 'Web Bluetooth is unavailable on this browser.' };
        }
        const dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true });
        return { ok: true, message: `Selected Bluetooth device: ${dev.name || dev.id}` };
      }

      case 'hw_usb': {
        if (!navigator.usb?.requestDevice) {
          return { ok: false, message: 'WebUSB is unavailable on this browser.' };
        }
        const dev = await navigator.usb.requestDevice({ filters: [] });
        return { ok: true, message: `Selected USB device: ${dev.productName || dev.vendorId}` };
      }

      case 'hw_serial': {
        if (!navigator.serial?.requestPort) {
          return { ok: false, message: 'Web Serial is available on Desktop Chromium browsers.' };
        }
        const port = await navigator.serial.requestPort();
        const info = port.getInfo?.() || {};
        return { ok: true, message: `Selected Serial port (USB VID: ${info.usbVendorId || 'virtual'}).` };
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
          return { ok: true, message: `Received Share Target → title="${received.title}" text="${received.text}" url="${received.url}"` };
        }
        return { ok: true, message: 'share_target is registered in manifest.webmanifest! Install Tunl PWA and share from any Android app to send data here.' };
      }

      case 'inbound_share_sim': {
        const u = new URL(window.location.href);
        u.searchParams.set('world', '1');
        u.searchParams.set('share_title', 'Demo Pin');
        u.searchParams.set('share_text', 'Shared via Web Share Target');
        u.searchParams.set('share_url', 'https://tunl.ac/');
        window.history.replaceState({}, '', u.toString());
        ctx.setInboundShare?.({ title: 'Demo Pin', text: 'Shared via Web Share Target', url: 'https://tunl.ac/' });
        return { ok: true, message: 'Simulated inbound share_target handoff — check Inbox Catcher or URL bar!' };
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
