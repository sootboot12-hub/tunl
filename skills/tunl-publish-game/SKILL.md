---
name: tunl-publish-game
license: MIT
description: Build an HTML5/WebGL browser game, deploy it automatically to GitHub Pages (*.github.io), and open a Pull Request to publish it on tunl.ac (sootboot12-hub/tunl) with instant 1-tap play and zero splash screens. Use whenever the user asks to create/publish a game to GitHub Pages and submit or open a PR to tunl / sootboot12-hub/tunl.
---

# tunl-publish-game — Autonomous GitHub Pages Game Deploy + PR to `sootboot12-hub/tunl`

Follow this workflow whenever a user asks you to **build a browser game, push it to GitHub Pages, and automatically open a PR on `sootboot12-hub/tunl`** so it runs directly inside `https://tunl.ac`.

---

## 1. Build a Fast, Embed-Ready Browser Game

Before pushing, make sure the game folder meets these requirements so it boots in **1 tap** inside `tunl.ac`'s fullscreen iframe (zero third-party "Let's Play" gate):

1. **Root `index.html`:** Put `index.html` at the repository root (plus an empty `.nojekyll` file).
2. **Relative asset paths only:** Use `./app.js`, `./style.css`, `./assets/...` — **never** root-relative `/app.js`, because GitHub Pages project sites are served under `https://<user>.github.io/<repo>/`.
3. **Instant playable first screen (`100dvh`):**
   - Fill `100vw × 100dvh` with `margin: 0; overflow: hidden; touch-action: none;`.
   - Start rendering gameplay immediately (no mandatory login, cookie wall, or multi-step splash screen). Resume `AudioContext` on the first pointer/key gesture.
   - Support both desktop (keyboard/mouse) and mobile touch controls.
4. **Embed-safe (sandboxed iframe):**
   - Do **not** call `top.location` or `parent.location` (tunl.ac runs GitHub Pages games with `sandbox` omitting `allow-top-navigation`).
   - Do **not** send `X-Frame-Options: DENY/SAMEORIGIN` or restrictive `frame-ancestors`. (Default GitHub Pages headers allow embedding automatically.)
5. **Optional cover art (auto-detected by the publisher CLI):**
   - Include `icon.png` (or `icon.webp`, square e.g. `256×256`) and `screen.webp` (or `screen.png`, `16:9` gameplay screenshot) in the repo root so the game looks great in `tunl.ac`'s homepage dock and `/play/` catalog.

---

## 2. Run the Automated Deploy + PR Script (1 Command)

Locate `scripts/publish-game.mjs` next to this skill, or fetch the zero-dependency script (Node.js 18+):

```bash
mkdir -p .tunl && curl -fsSL https://tunl.ac/publish-game.mjs -o .tunl/publish-game.mjs
```

Verify `git` and GitHub CLI (`gh auth status`) are authenticated. If `gh` is not logged in, stop and ask the user to run `gh auth login`.

### Option A — Full End-to-End (Push to GitHub + Enable Pages + Open PR on `sootboot12-hub/tunl`)

```bash
node .tunl/publish-game.mjs all \
  --dir ./my-game \
  --repo my-game \
  --title "My Game" \
  --category "Shooter" \
  --description "Fast 3D browser game built for tunl.ac." \
  --tags "3d,arcade,github-pages"
```

What `all` does automatically:
1. Validates `index.html` and checks for subpath / sandbox issues.
2. Initializes git, creates a public GitHub repository (`<user>/<repo>`) if needed, and pushes `main`.
3. Enables GitHub Pages via `gh api POST repos/<user>/<repo>/pages` and waits until `https://<user>.github.io/<repo>/` returns HTTP `200` and allows iframe embedding.
4. Forks `sootboot12-hub/tunl` (or creates a branch directly if you are `sootboot12-hub`), syncs with `upstream/main`, adds the game entry to `public/play/catalog.json`, runs `npm run build:play` to regenerate `public/play/<slug>/index.html`, `public/index.html`, and `public/sitemap.xml`, commits only those 4 files, pushes `game/<slug>`, and opens a Pull Request on **`sootboot12-hub/tunl`**!

### Option B — Open PR for an Already-Live GitHub Pages Game

```bash
node .tunl/publish-game.mjs pr \
  --url "https://<user>.github.io/<repo>/" \
  --slug "<repo>" \
  --title "My Game" \
  --category "Arcade" \
  --description "Short 1-2 sentence description." \
  --tags "arcade,web"
```

### Option C — Validate Before Publishing (`--dry-run` or `check`)

```bash
node .tunl/publish-game.mjs check --dir ./my-game
node .tunl/publish-game.mjs all --dir ./my-game --repo my-game --dry-run
```

---

## 3. Manual Fallback (Pure `git` + `gh` Commands)

If you need to perform the PR step manually without `publish-game.mjs`:

1. Fork and clone `sootboot12-hub/tunl`, and create branch `game/<slug>` from `upstream/main`.
2. Append your entry to `hostedGames` in `public/play/catalog.json`:
   ```json
   {
     "slug": "my-game",
     "title": "My Game",
     "creator": "<github-username>",
     "provider": "GitHub Pages",
     "url": "https://<github-username>.github.io/my-game/",
     "sourceUrl": "https://github.com/<github-username>/my-game",
     "category": "Shooter",
     "description": "Short 1-2 sentence description.",
     "tags": ["3d", "github-pages"],
     "multiplayer": false,
     "added": "2026-12-31",
     "icon": "https://<github-username>.github.io/my-game/icon.png",
     "screen": "https://<github-username>.github.io/my-game/screen.webp"
   }
   ```
   Valid categories: `Arena & PvP`, `Parkour & Rage`, `Racing & Drift`, `Sandbox & World`, `Shooter`, `Puzzle`, `Co-op & Party`, `Showcase & 3D`.
   (`cover`, `icon`, and `screen` are optional and must be HTTPS on `*.github.io`, `raw.githubusercontent.com`, or `tunl.ac`.)
3. Run `npm run build:play` — **never** hand-edit generated files without running `npm run build:play` (CI verifies `git diff --exit-code` after running `npm run build:play`).
4. Commit **only**:
   - `public/play/catalog.json`
   - `public/play/<slug>/index.html`
   - `public/index.html`
   - `public/sitemap.xml`
5. Push your branch and open the PR against `sootboot12-hub/tunl` (`main`).

---

## 4. What to Report Back to the User

Always give the user all three links once finished:
1. **Instant `tunl.ac` Play Link (works immediately, even before PR merge):**
   `https://tunl.ac/play/gh/?url=https://<user>.github.io/<repo>/`
2. **GitHub Pages URL:** `https://<user>.github.io/<repo>/`
3. **Pull Request URL on `sootboot12-hub/tunl`:** `https://github.com/sootboot12-hub/tunl/pull/<N>`
