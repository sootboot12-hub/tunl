# Building Plugins for `tunl.ac`

Anyone can build a plugin for **tunl.ac** and publish it on GitHub Pages (or any HTTPS host). When a user imports your plugin in **Settings → Plugins**, it automatically renders as a **native big icon pill** inside Settings and runs inside a strict `<iframe sandbox="allow-scripts">` sandbox.

---

## 1. Create a `tunl-plugin.json` manifest

Place `tunl-plugin.json` and `index.html` at the root of your GitHub Pages site (or any HTTPS directory):

```json
{
  "schema": 1,
  "id": "my-chat-bridge",
  "name": "Connect My Chat",
  "subtitle": "Bridge chat messages into your 3D game",
  "version": "1.0.0",
  "author": "your-github-username",
  "homepage": "https://github.com/your-username/tunl-plugin-example",
  "color": "#9147ff",
  "icon": "<svg viewBox=\"0 0 24 24\"><path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/></svg>",
  "entry": "./index.html",
  "permissions": ["chat:inject", "events:read"],
  "primaryAction": "Connect",
  "disconnectAction": "Disconnect",
  "settings": [
    { "key": "channel", "label": "Channel name", "type": "text", "placeholder": "mychannel" },
    { "key": "apiKey", "label": "Optional token", "type": "password", "group": "Advanced" },
    { "key": "replyInChat", "label": "Reply when builds finish", "type": "checkbox", "default": true, "group": "Advanced" }
  ]
}
```

### Supported `permissions`
| Permission | Capability |
|---|---|
| `chat:inject` | Inject viewer messages & `@ai` prompts into Collective Chat (automatically checked against the host's cooldowns, role filters, moderation, and API-key leak guard). |
| `events:read` | Receive live host events (`build_queued`, `build_live`, `chat`) so your plugin can send bot replies, webhooks, or alerts. |
| `stage:patch` | Apply live sanitized Three.js JS/CSS hot-patches into the running 3D stage. |

### Supported `settings` field types
`text`, `password`, `number`, `checkbox`, `select` (with `options: [{ value, label }]`). Any fields sharing a `"group"` string are automatically tucked into a clean collapsible section inside the pill.

---

## 2. Implement your sandboxed `index.html` runtime

Your `index.html` runs inside a hidden `<iframe sandbox="allow-scripts">` (opaque origin — zero access to `tunl.ac`'s cookies or API keys) and communicates with `window.parent.postMessage(...)`:

```html
<!DOCTYPE html>
<html>
<body>
<script>
const post = (msg) => window.parent.postMessage(msg, '*');

window.addEventListener('message', (ev) => {
  const d = ev.data || {};
  if (d.type === 'tunl_plugin_init' || d.type === 'tunl_plugin_config') {
    startBridge(d.config, d.context);
  } else if (d.type === 'tunl_plugin_event') {
    // d.event: 'build_queued' | 'build_live' | 'chat'
    // d.data:  { author, version, summary, position, source, ... }
  }
});

function startBridge(config, context) {
  post({ type: 'tunl_plugin_status', status: 'connected', badge: 'Live', detail: `#${config.channel}` });

  // Example: inject a chat message (requires "chat:inject")
  post({
    type: 'tunl_plugin_chat',
    message: {
      id: 'msg-1',
      displayName: 'Viewer',
      username: 'viewer',
      color: '#bf94ff',
      message: '@ai add a glowing castle',
      source: 'my-chat',
      sourceLabel: 'MYCHAT',
      sourceColor: '#9147ff',
      roles: { broadcaster: false, mod: false, vip: false, subscriber: true }
    }
  });
}

// Tell tunl.ac you are ready to receive config
post({ type: 'tunl_plugin_ready' });
</script>
</body>
</html>
```

---

## 3. Import into `tunl.ac`

Open **Settings → Plugins** on `https://tunl.ac` and paste any of:
- `your-username/your-plugin-repo` (resolves to GitHub Pages automatically)
- `https://github.com/your-username/your-plugin-repo`
- `https://your-domain.com/path/tunl-plugin.json`

Reference implementation: [sootboot12-hub/tunl-plugin-twitch](https://github.com/sootboot12-hub/tunl-plugin-twitch)
