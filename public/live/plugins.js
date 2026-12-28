// tunl.ac Sandboxed Plugin Engine (v1)
// - Loads third-party plugins from any HTTPS manifest URL or GitHub repo (owner/repo)
// - Runs each enabled plugin inside an isolated opaque-origin <iframe sandbox="allow-scripts">
//   (zero access to tunl.ac localStorage, API keys, cookies, or P-256 session keys)
// - Enforces explicit manifest permissions (chat:inject, events:read, stage:patch)
// - Auto-renders every installed plugin as a native big icon pill inside Settings

const PLUGINS_STORAGE_KEY = 'tunl_plugins_v1';
const SVG_NS = 'http://www.w3.org/2000/svg';

export const ALLOWED_PERMISSIONS = {
  'chat:inject': {
    label: 'Send chat messages',
    desc: 'Bridge external chat messages & @ai prompts into your room (filtered by your chat rules).',
  },
  'events:read': {
    label: 'Read room events',
    desc: 'Receive live room updates (queued prompts, completed 3D builds) to trigger replies or webhooks.',
  },
  'stage:patch': {
    label: 'Patch 3D stage',
    desc: 'Apply sanitized live JS/CSS updates to the active Three.js 3D scene.',
  },
};

const BUILTIN_ICONS = {
  plug: '<svg viewBox="0 0 24 24"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>',
  twitch: '<svg viewBox="0 0 24 24"><path d="M21 2H3v16h5v4l4-4h5l4-4V2z"/><line x1="11" y1="7" x2="11" y2="12"/><line x1="16" y1="7" x2="16" y2="12"/></svg>',
  chat: '<svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  spark: '<svg viewBox="0 0 24 24"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg>',
  globe: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
  music: '<svg viewBox="0 0 24 24"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  zap: '<svg viewBox="0 0 24 24"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
};

const SAFE_SVG_TAGS = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon']);
const SAFE_SVG_ATTRS = new Set(['d', 'cx', 'cy', 'r', 'x', 'y', 'width', 'height', 'rx', 'ry', 'x1', 'y1', 'x2', 'y2', 'points']);

function isAllowedPluginOriginUrl(urlObj) {
  if (!urlObj) return false;
  if (urlObj.protocol === 'https:') return true;
  if (urlObj.protocol === 'http:' && (urlObj.hostname === 'localhost' || urlObj.hostname === '127.0.0.1')) {
    return true;
  }
  return false;
}

export function sanitizeHexColor(raw, fallback = '#9147ff') {
  const s = String(raw || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : fallback;
}

export function hexToRgba(hex, alpha = 1) {
  const clean = sanitizeHexColor(hex);
  const r = parseInt(clean.slice(1, 3), 16);
  const g = parseInt(clean.slice(3, 5), 16);
  const b = parseInt(clean.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Resolves a user-pasted plugin source into a manifest URL.
 * Accepts:
 * - "owner/repo" -> https://owner.github.io/repo/tunl-plugin.json
 * - "https://github.com/owner/repo" -> https://owner.github.io/repo/tunl-plugin.json
 * - "https://example.com/my-plugin" -> https://example.com/my-plugin/tunl-plugin.json
 * - "https://example.com/my-plugin/tunl-plugin.json" -> unchanged
 */
export function resolvePluginManifestUrl(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) throw new Error('Enter a plugin URL or GitHub owner/repo');

  // Shorthand: owner/repo
  const shortRepo = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
  if (shortRepo && !trimmed.includes('://') && !trimmed.includes('.json')) {
    const owner = shortRepo[1].toLowerCase();
    const repo = shortRepo[2];
    return `https://${owner}.github.io/${encodeURIComponent(repo)}/tunl-plugin.json`;
  }

  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error('Invalid plugin URL');
  }
  if (!isAllowedPluginOriginUrl(url)) {
    throw new Error('Plugins must be served over HTTPS (or localhost for dev)');
  }

  // GitHub repository URL -> GitHub Pages manifest URL
  if (url.hostname === 'github.com' || url.hostname === 'www.github.com') {
    const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length >= 2) {
      const owner = parts[0].toLowerCase();
      const repo = parts[1].replace(/\.git$/i, '');
      return `https://${owner}.github.io/${encodeURIComponent(repo)}/tunl-plugin.json`;
    }
    throw new Error('Use a full GitHub repo URL like https://github.com/owner/repo');
  }

  // If URL doesn't end with .json, assume it's a directory hosting tunl-plugin.json
  if (!url.pathname.toLowerCase().endsWith('.json')) {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/tunl-plugin.json`;
  }
  return url.href;
}

export function validateManifest(raw, manifestUrl) {
  if (!raw || typeof raw !== 'object') throw new Error('Manifest must be a JSON object');

  const id = String(raw.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,40}$/.test(id)) {
    throw new Error('Invalid manifest "id" (use 2-41 lowercase letters, digits, - or _)');
  }
  const name = String(raw.name || '').trim().slice(0, 50);
  if (!name) throw new Error('Manifest missing "name"');

  const subtitle = String(raw.subtitle || raw.description || '').trim().slice(0, 95);
  const version = String(raw.version || '1.0.0').trim().slice(0, 24);
  const author = String(raw.author || '').trim().slice(0, 48);
  const color = sanitizeHexColor(raw.color, '#9147ff');

  let homepage = '';
  if (raw.homepage) {
    try {
      const hp = new URL(String(raw.homepage));
      if (hp.protocol === 'https:' || hp.protocol === 'http:') homepage = hp.href;
    } catch {}
  }

  const entryRaw = String(raw.entry || './index.html').trim();
  let entryUrlObj;
  try {
    entryUrlObj = new URL(entryRaw, manifestUrl);
  } catch {
    throw new Error('Invalid manifest "entry" URL');
  }
  if (!isAllowedPluginOriginUrl(entryUrlObj)) {
    throw new Error('Plugin "entry" must be HTTPS (or localhost for dev)');
  }

  const rawPerms = Array.isArray(raw.permissions) ? raw.permissions : [];
  const permissions = [];
  for (const p of rawPerms) {
    const key = String(p || '').trim();
    if (ALLOWED_PERMISSIONS[key] && !permissions.includes(key)) {
      permissions.push(key);
    }
  }

  const validTypes = new Set(['text', 'password', 'number', 'checkbox', 'select']);
  const settings = [];
  const seenKeys = new Set();
  if (Array.isArray(raw.settings)) {
    for (const f of raw.settings.slice(0, 16)) {
      if (!f || typeof f !== 'object') continue;
      const key = String(f.key || '').trim();
      if (!/^[a-zA-Z0-9_-]{1,36}$/.test(key) || seenKeys.has(key)) continue;
      seenKeys.add(key);
      const type = validTypes.has(f.type) ? f.type : 'text';
      const field = {
        key,
        label: String(f.label || key).trim().slice(0, 64),
        type,
        placeholder: String(f.placeholder || '').slice(0, 80),
        help: String(f.help || '').slice(0, 160),
        group: String(f.group || '').trim().slice(0, 64),
      };
      if (type === 'checkbox') field.default = Boolean(f.default);
      else if (type === 'number') field.default = Number.isFinite(Number(f.default)) ? Number(f.default) : 0;
      else field.default = String(f.default ?? '').slice(0, 160);
      if (type === 'select' && Array.isArray(f.options)) {
        field.options = f.options
          .slice(0, 24)
          .map((o) => (typeof o === 'string'
            ? { value: o, label: o }
            : { value: String(o?.value ?? ''), label: String(o?.label ?? o?.value ?? '') }))
          .filter((o) => o.value);
      }
      settings.push(field);
    }
  }

  const icon = typeof raw.icon === 'string' ? raw.icon.trim().slice(0, 4096) : 'plug';
  const primaryAction = String(raw.primaryAction || 'Save & Connect').trim().slice(0, 32);
  const disconnectAction = String(raw.disconnectAction || 'Disconnect').trim().slice(0, 24);

  return {
    manifestUrl,
    entryUrl: entryUrlObj.href,
    manifest: {
      schema: Number(raw.schema) || 1,
      id,
      name,
      subtitle,
      version,
      author,
      homepage,
      color,
      icon,
      entry: entryRaw,
      permissions,
      settings,
      primaryAction,
      disconnectAction,
    },
  };
}

export async function fetchPluginManifest(rawInput, { bustCache = false } = {}) {
  const manifestUrl = resolvePluginManifestUrl(rawInput);
  let fetchUrl = manifestUrl;
  if (bustCache) {
    const u = new URL(manifestUrl);
    u.searchParams.set('_cb', String(Date.now()));
    fetchUrl = u.href;
  }
  let res;
  try {
    res = await fetch(fetchUrl, { cache: 'no-store' });
  } catch {
    throw new Error(`Could not fetch ${manifestUrl} (check CORS / GitHub Pages)`);
  }
  if (!res.ok) {
    throw new Error(`Plugin manifest returned HTTP ${res.status} (${manifestUrl})`);
  }
  let json;
  try {
    json = await res.json();
  } catch {
    throw new Error('Plugin manifest is not valid JSON');
  }
  return validateManifest(json, manifestUrl);
}

/**
 * Safely constructs an <svg class="ic"> element from a named icon or SVG string.
 * Whitelists geometric primitives only — zero innerHTML XSS surface.
 */
export function buildSafeIconElement(iconInput, fallbackName = 'plug') {
  const raw = String(iconInput || '').trim();
  const svgMarkup = BUILTIN_ICONS[raw.toLowerCase()] || (raw.startsWith('<svg') ? raw : BUILTIN_ICONS[fallbackName] || BUILTIN_ICONS.plug);

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'ic');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  try {
    const doc = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
    const root = doc.documentElement;
    if (!root || root.nodeName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) {
      return raw === fallbackName ? svg : buildSafeIconElement(fallbackName, 'plug');
    }
    const vb = root.getAttribute('viewBox');
    if (vb && /^[\d.\s-]+$/.test(vb)) svg.setAttribute('viewBox', vb);

    let count = 0;
    for (const node of root.querySelectorAll('*')) {
      const tag = node.nodeName.toLowerCase();
      if (!SAFE_SVG_TAGS.has(tag)) continue;
      if (++count > 24) break;
      const el = document.createElementNS(SVG_NS, tag);
      for (const attr of node.attributes) {
        const aName = attr.name.toLowerCase();
        if (!SAFE_SVG_ATTRS.has(aName)) continue;
        const val = String(attr.value || '').trim();
        if (val.length > 1000) continue;
        el.setAttribute(aName, val);
      }
      svg.appendChild(el);
    }
    if (svg.childNodes.length === 0 && raw !== fallbackName) {
      return buildSafeIconElement(fallbackName, 'plug');
    }
  } catch {
    if (raw !== fallbackName) return buildSafeIconElement(fallbackName, 'plug');
  }
  return svg;
}

function defaultConfigForManifest(manifest) {
  const cfg = {};
  for (const f of manifest.settings || []) {
    cfg[f.key] = f.default !== undefined ? f.default : (f.type === 'checkbox' ? false : '');
  }
  return cfg;
}

export class TunlPluginHost {
  constructor({ getContext, onChat, onPatch, onToast, onChange } = {}) {
    this.getContext = getContext || (() => ({}));
    this.onChat = onChat || (() => {});
    this.onPatch = onPatch || (() => {});
    this.onToast = onToast || (() => {});
    this.onChange = onChange || (() => {});
    this.plugins = new Map(); // id -> { manifestUrl, entryUrl, manifest, enabled, config, installedAt, iframe, ready, status, badge, detail, lastToastAt }
    this._container = null;
    this._onMessage = this._handleWindowMessage.bind(this);
    if (typeof window !== 'undefined') {
      window.addEventListener('message', this._onMessage);
    }
  }

  _ensureContainer() {
    if (this._container && document.body.contains(this._container)) return this._container;
    const div = document.createElement('div');
    div.id = 'tunl-plugin-sandboxes';
    div.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none;';
    div.setAttribute('aria-hidden', 'true');
    document.body.appendChild(div);
    this._container = div;
    return div;
  }

  loadSaved() {
    let saved = [];
    try {
      const parsed = JSON.parse(localStorage.getItem(PLUGINS_STORAGE_KEY) || '{}');
      if (Array.isArray(parsed.installed)) saved = parsed.installed;
    } catch {}

    for (const item of saved) {
      try {
        const normalized = validateManifest(item.manifest, item.manifestUrl);
        const rec = {
          ...normalized,
          enabled: Boolean(item.enabled),
          config: { ...defaultConfigForManifest(normalized.manifest), ...(item.config || {}) },
          installedAt: item.installedAt || Date.now(),
          iframe: null,
          ready: false,
          status: 'disconnected',
          badge: '',
          detail: '',
          lastToastAt: 0,
        };
        this.plugins.set(rec.manifest.id, rec);
        if (rec.enabled) this._mount(rec);
      } catch {}
    }
    this.onChange();
    this._refreshInstalledSafe();
  }

  // Silently pick up bug-fix plugin updates (only if no new permissions are requested)
  async _refreshInstalledSafe() {
    for (const rec of [...this.plugins.values()]) {
      if (!rec.manifestUrl) continue;
      try {
        const latest = await fetchPluginManifest(rec.manifestUrl, { bustCache: true });
        if (latest.manifest.id !== rec.manifest.id) continue;
        const approved = new Set(rec.manifest.permissions || []);
        const hasNewPerm = (latest.manifest.permissions || []).some((p) => !approved.has(p));
        if (hasNewPerm) continue;
        if (latest.manifest.version !== rec.manifest.version || latest.entryUrl !== rec.entryUrl) {
          rec.manifest = latest.manifest;
          rec.entryUrl = latest.entryUrl;
          rec.config = { ...defaultConfigForManifest(latest.manifest), ...(rec.config || {}) };
          rec.updatedAt = Date.now();
          this.persist();
          if (rec.enabled) this._mount(rec, { bustCache: true });
          this.onChange();
        }
      } catch {}
    }
  }

  async refreshPlugin(id) {
    const rec = this.plugins.get(id);
    if (!rec) throw new Error('Plugin not found');
    if (!rec.manifestUrl) throw new Error('Plugin has no source manifest URL');

    const latest = await fetchPluginManifest(rec.manifestUrl, { bustCache: true });
    if (latest.manifest.id !== rec.manifest.id) {
      throw new Error(`Manifest ID mismatch (expected ${rec.manifest.id}, got ${latest.manifest.id})`);
    }
    const approved = new Set(rec.manifest.permissions || []);
    const hasNewPerm = (latest.manifest.permissions || []).some((p) => !approved.has(p));
    if (hasNewPerm) {
      return { needsApproval: true, pkg: latest };
    }

    const prevVersion = rec.manifest.version;
    rec.manifest = latest.manifest;
    rec.entryUrl = latest.entryUrl;
    rec.config = { ...defaultConfigForManifest(latest.manifest), ...(rec.config || {}) };
    rec.updatedAt = Date.now();
    this.persist();
    if (rec.enabled) this._mount(rec, { bustCache: true });
    this.onChange();
    return {
      needsApproval: false,
      updated: prevVersion !== latest.manifest.version,
      prevVersion,
      nextVersion: latest.manifest.version,
      rec,
    };
  }

  persist() {
    const installed = [...this.plugins.values()].map((p) => ({
      manifestUrl: p.manifestUrl,
      manifest: p.manifest,
      enabled: p.enabled,
      config: p.config,
      installedAt: p.installedAt,
    }));
    try {
      localStorage.setItem(PLUGINS_STORAGE_KEY, JSON.stringify({ installed }));
    } catch {}
  }

  list() {
    return [...this.plugins.values()];
  }

  get(id) {
    return this.plugins.get(id) || null;
  }

  install({ manifestUrl, entryUrl, manifest }, { enable = false, config = null } = {}) {
    const existing = this.plugins.get(manifest.id);
    if (existing) this._unmount(existing);

    const mergedConfig = {
      ...defaultConfigForManifest(manifest),
      ...(existing?.config || {}),
      ...(config || {}),
    };
    const rec = {
      manifestUrl,
      entryUrl,
      manifest,
      enabled: Boolean(enable || existing?.enabled),
      config: mergedConfig,
      installedAt: existing?.installedAt || Date.now(),
      iframe: null,
      ready: false,
      status: 'disconnected',
      badge: '',
      detail: '',
      lastToastAt: 0,
    };
    this.plugins.set(manifest.id, rec);
    this.persist();
    if (rec.enabled) this._mount(rec);
    this.onChange();
    return rec;
  }

  updateConfig(id, patch, { enable = true } = {}) {
    const rec = this.plugins.get(id);
    if (!rec) return null;
    rec.config = { ...rec.config, ...(patch || {}) };
    if (enable) rec.enabled = true;
    rec.status = rec.enabled ? 'connecting' : 'disconnected';
    rec.badge = rec.enabled ? 'Connecting' : '';
    rec.detail = '';
    this.persist();
    if (rec.enabled) {
      // Always remount cleanly so old WebSockets/timers from previous channels are 100% torn down
      this._mount(rec);
    } else {
      this._unmount(rec);
    }
    this.onChange();
    return rec;
  }

  setEnabled(id, enabled) {
    const rec = this.plugins.get(id);
    if (!rec) return null;
    rec.enabled = Boolean(enabled);
    if (rec.enabled) {
      this._mount(rec);
    } else {
      this._unmount(rec);
      rec.status = 'disconnected';
      rec.badge = '';
      rec.detail = '';
    }
    this.persist();
    this.onChange();
    return rec;
  }

  uninstall(id) {
    const rec = this.plugins.get(id);
    if (!rec) return false;
    this._unmount(rec);
    this.plugins.delete(id);
    this.persist();
    this.onChange();
    return true;
  }

  emitEvent(event, data) {
    for (const rec of this.plugins.values()) {
      if (!rec.enabled || !rec.ready || !rec.iframe) continue;
      if (!rec.manifest.permissions.includes('events:read')) continue;
      this._post(rec, { type: 'tunl_plugin_event', event, data });
    }
  }

  updateContext() {
    const ctx = this.getContext();
    for (const rec of this.plugins.values()) {
      if (!rec.enabled || !rec.ready || !rec.iframe) continue;
      this._post(rec, { type: 'tunl_plugin_context', context: ctx });
    }
  }

  destroyAll() {
    for (const rec of this.plugins.values()) {
      this._unmount(rec);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('message', this._onMessage);
    }
  }

  _mount(rec, { bustCache = false } = {}) {
    this._unmount(rec);
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.title = `Plugin: ${rec.manifest.name}`;
    let src = rec.entryUrl;
    if (bustCache) {
      try {
        const u = new URL(rec.entryUrl);
        u.searchParams.set('_cb', String(Date.now()));
        src = u.href;
      } catch {}
    }
    iframe.src = src;
    rec.iframe = iframe;
    rec.ready = false;
    rec.status = 'connecting';
    rec.badge = 'Starting';
    this._ensureContainer().appendChild(iframe);
  }

  _unmount(rec) {
    if (rec.iframe) {
      try { rec.iframe.remove(); } catch {}
      rec.iframe = null;
    }
    rec.ready = false;
  }

  _post(rec, msg) {
    try {
      rec.iframe?.contentWindow?.postMessage(msg, '*');
    } catch {}
  }

  _findBySource(sourceWin) {
    if (!sourceWin) return null;
    for (const rec of this.plugins.values()) {
      if (rec.iframe && rec.iframe.contentWindow === sourceWin) return rec;
    }
    return null;
  }

  _handleWindowMessage(ev) {
    const d = ev.data;
    if (!d || typeof d.type !== 'string' || !d.type.startsWith('tunl_plugin_')) return;
    const rec = this._findBySource(ev.source);
    if (!rec || !rec.enabled) return;

    if (d.type === 'tunl_plugin_ready') {
      rec.ready = true;
      this._post(rec, {
        type: 'tunl_plugin_init',
        pluginId: rec.manifest.id,
        config: rec.config,
        context: this.getContext(),
      });
      return;
    }

    if (d.type === 'tunl_plugin_status') {
      const validStates = new Set(['connected', 'connecting', 'disconnected', 'error']);
      rec.status = validStates.has(d.status) ? d.status : 'disconnected';
      rec.badge = String(d.badge || d.label || '').trim().slice(0, 20);
      rec.detail = String(d.detail || '').trim().slice(0, 90);
      this.onChange();
      return;
    }

    if (d.type === 'tunl_plugin_toast') {
      const now = Date.now();
      if (now - rec.lastToastAt < 1200) return;
      rec.lastToastAt = now;
      const text = String(d.text || '').trim().slice(0, 140);
      if (text) this.onToast(text, Boolean(d.isError));
      return;
    }

    if (d.type === 'tunl_plugin_chat') {
      if (!rec.manifest.permissions.includes('chat:inject')) return;
      const m = d.message;
      if (!m || typeof m.message !== 'string') return;
      const text = m.message.trim().slice(0, 400);
      if (!text) return;
      const roles = m.roles && typeof m.roles === 'object' ? {
        broadcaster: Boolean(m.roles.broadcaster),
        mod: Boolean(m.roles.mod),
        vip: Boolean(m.roles.vip),
        subscriber: Boolean(m.roles.subscriber),
      } : { broadcaster: false, mod: false, vip: false, subscriber: false };

      this.onChat({
        id: String(m.id || `plg-${rec.manifest.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`).slice(0, 80),
        displayName: String(m.displayName || m.username || 'viewer').trim().slice(0, 32) || 'viewer',
        username: String(m.username || m.displayName || 'viewer').trim().toLowerCase().slice(0, 32) || 'viewer',
        color: sanitizeHexColor(m.color, rec.manifest.color),
        message: text,
        source: String(m.source || rec.manifest.id).trim().toLowerCase().slice(0, 24),
        sourceLabel: String(m.sourceLabel || rec.manifest.id).trim().toUpperCase().slice(0, 10),
        sourceColor: sanitizeHexColor(m.sourceColor || rec.manifest.color, rec.manifest.color),
        roles,
        fromPlugin: rec.manifest.id,
      });
      return;
    }

    if (d.type === 'tunl_plugin_patch') {
      if (!rec.manifest.permissions.includes('stage:patch')) return;
      const css = typeof d.css === 'string' ? d.css.slice(0, 40_000) : '';
      const js = typeof d.js === 'string' ? d.js.slice(0, 80_000) : '';
      if (!css && !js) return;
      this.onPatch({
        pluginId: rec.manifest.id,
        pluginName: rec.manifest.name,
        summary: String(d.summary || `Updated by ${rec.manifest.name}`).trim().slice(0, 85),
        css,
        js,
      });
    }
  }
}
