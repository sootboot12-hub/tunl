// Blog Posts 1–5 for https://tunl.ac/blog/

export const POSTS_PART_1 = [
  {
    slug: 'how-people-make-ai-games-with-tunl',
    title: 'How People Are Building Playable 3D AI Games in Minutes (And How You Can Do It on tunl.ac)',
    category: 'AI Game Dev',
    date: '2026-12-29',
    dateLabel: 'Dec 29, 2026',
    readTime: '6 min read',
    description:
      'Game development just collapsed from months of engine installs and boilerplate to a single live browser tab. Here is how creators are prompting full Three.js + Rapier3D games on tunl.ac—and sharing a playable link in under 60 seconds.',
    coverAlt: 'Holographic 3D cyberpunk arena sculpted live from a glass chat panel on tunl.ac',
    bodyHtml: `
<p>Two years ago, making a 3D multiplayer game meant downloading a 40 GB engine, fighting shader pipelines for a weekend, writing your own netcode, paying for hosting, and praying your friends actually bothered to install a 2 GB build just to playtest for five minutes.</p>
<p>Today, an entire wave of solo builders, Twitch streamers, and weekend creators is skipping all of it. They open a single browser tab, type one sentence in chat, watch a lit 3D world assemble live in WebGL, hot-patch new mechanics without ever refreshing the page, and drop a link that runs instantly on any laptop or phone.</p>

<div class="stat-grid">
  <div class="stat-box"><div class="stat-num">0 MB</div><div class="stat-lbl">Player download required</div></div>
  <div class="stat-box"><div class="stat-num">0 ms</div><div class="stat-lbl">Live hot-patch flicker</div></div>
  <div class="stat-box"><div class="stat-num">3 Steps</div><div class="stat-lbl">From blank tab to playable 3D</div></div>
</div>

<h2>Why AI Game Making Finally Crossed the "Actually Playable" Threshold</h2>
<p>Early AI game demos had a fatal flaw: they produced static HTML toys that broke the moment you asked for a second change. Ask for a boss fight and it rewrote the entire file, wiping out your controls, camera physics, and lighting. Even worse, nobody else could join or play what you built without deploying it somewhere else.</p>
<p><strong>tunl.ac</strong> solves both halves of the problem at once by giving AI models a real, pre-wired 3D studio runtime right inside the browser:</p>
<ul>
  <li><strong>Studio-grade 3D graphics out of the box (<code>window.AAA</code>):</strong> HDR UnrealBloom, physical sky IBL lighting, volumetric sun rays, and canvas-cached procedural PBR normal/roughness maps (stone, metal, wood, moss, lava, concrete) in three lines of code.</li>
  <li><strong>Real Rust/WASM physics on demand (<code>window.loadRapier()</code>):</strong> Full Rapier3D rigidbodies, character controllers, and raycast vehicle suspension lazy-loaded only when a game needs physics.</li>
  <li><strong>Off-thread Rust/WASM 3D CAD sculpting (<code>window.SCULTA.mesh</code>):</strong> Procedural mechs, weapons, buildings, and vehicles compiled to GLB inside a Web Worker so your frame rate stays locked at 60 FPS.</li>
  <li><strong>Instant multiplayer (<code>window.MP</code>):</strong> Real-time 20 Hz state sync, host election, and late-joiner sync inside sandboxed iframes—with zero backend setup.</li>
</ul>

<h2>How to Build Your First Playable 3D Game in 60 Seconds</h2>
<p>You do not need an account, a credit card, or a local build environment to start on <a href="../../">tunl.ac</a>.</p>
<ol>
  <li><strong>Open <a href="../../">tunl.ac</a>:</strong> A live double-buffered 3D stage boots immediately with your own private session room.</li>
  <li><strong>Click <em>Connect AI</em>:</strong> Choose the easiest path for your setup:
    <ul>
      <li><strong>Use your AI coding agent:</strong> Click <em>Copy for AI</em> and paste straight into <strong>Claude Code, Cursor, Codex, or Antigravity</strong>. Your agent connects automatically and listens for chat prompts.</li>
      <li><strong>Or use an API key:</strong> Paste any Gemini, OpenAI, Claude, or OpenRouter key right into Settings (or directly into chat—tunl detects it locally and never broadcasts it).</li>
    </ul>
  </li>
  <li><strong>Prompt iteratively with <code>@ai</code>:</strong> Start with the core loop, then layer upgrades live without wiping the scene.</li>
</ol>

<pre><code>@ai build a neon rooftop hover-kart arena with Rapier3D physics, boost pads, and window.MP multiplayer
@ai add sunset HDR bloom lighting and rain reflections on the track
@ai spawn a giant Sculta 3D mecha referee in the center that launches shockwaves every 12 seconds</code></pre>

<div class="callout">
  <div class="callout-title">Pro Workflow: Thin Hot-Patches + Instant Undo</div>
  <p>Because tunl.ac separates full scene builds from surgical JS/CSS hot-patches, small tweaks like tuning gravity, adding weapons, or swapping sky shaders apply in milliseconds with zero flash—and if a wild idea breaks the game, hit <strong>Ctrl+Z</strong> (or Undo) to roll back the entire live room immediately.</p>
</div>

<h2>Share One Link, Get Instant Playtesters</h2>
<p>The moment your game feels fun, click <strong>Share</strong> and pick who gets what level of access:</p>
<ul>
  <li><strong>Play Game:</strong> Public play-and-chat link—friends on phones or desktops drop straight into your 3D world with zero ability to hijack prompts.</li>
  <li><strong>Build Together:</strong> Collective creation link where viewers can queue <code>@ai</code> prompts filtered by your cooldowns and moderation rules.</li>
  <li><strong>Co-Dev Access:</strong> Invite a teammate to edit the exact same live stage side-by-side.</li>
</ul>
<p>The gap between "I have a crazy game idea" and "four friends are playing it together in 3D" is no longer six months. It is literally one browser tab.</p>
`,
  },

  {
    slug: 'how-to-build-games-like-xqc-with-tunl',
    title: 'How to Build Games Like xQc Plays on Stream — Step-by-Step How-To With tunl.ac',
    category: 'Streaming',
    date: '2026-12-29',
    dateLabel: 'Dec 29, 2026',
    readTime: '8 min read',
    description:
      'Want to build the exact kind of viral rage-climb, scuffed physics knockout, and chaotic multiplayer stunt games xQc plays on stream? Follow this complete prompt-by-prompt tutorial on tunl.ac—from blank tab to playable 20-player link in under 5 minutes.',
    coverAlt: 'Floating 3D neon sky-parkour rage-climb tower with swinging laser hammers, boost rings, and glowing multiplayer runners leaping toward a golden crown',
    bodyHtml: `
<p>Think about the biggest viral gaming segments xQc has ever streamed: <em>Only Up</em> vertical rage climbs, <em>Chained Together</em> physics disasters, <em>Fall Guys</em> knockout chaos, scuffed multiplayer stunt races, and horror anomaly corridors where one wrong jump sends 40 minutes of progress straight back to the ground.</p>

<p>You do not need Unity, Unreal Engine, a C++ team, or six months of development to build games like that anymore. With <a href="../../"><strong>tunl.ac</strong></a>, you can build a playable, lit, 60 FPS multiplayer 3D game in one browser tab—using real <strong>Three.js</strong>, <strong>Rapier3D Rust/WASM physics</strong>, <strong>window.AAA studio lighting</strong>, and <strong>window.MP 20 Hz netcode</strong>—just by typing prompts in chat.</p>

<div class="stat-grid">
  <div class="stat-box"><div class="stat-num">&lt; 5 min</div><div class="stat-lbl">Blank tab to playable 3D rage game</div></div>
  <div class="stat-box"><div class="stat-num">20 Players</div><div class="stat-lbl">Live browser lobby via one link</div></div>
  <div class="stat-box"><div class="stat-num">0 Installs</div><div class="stat-lbl">Viewers join on PC or mobile instantly</div></div>
</div>

<h2>Why xQc-Style Stream Games Go Viral (The 4 Design Rules)</h2>
<p>Before typing your first prompt, understand why viewers watch these games for 6 hours straight:</p>
<ol>
  <li><strong>Zero tutorial needed:</strong> The player understands the goal in 1 second ("climb to the crown," "don't fall into the slime," "survive the hammer").</li>
  <li><strong>High-stakes physics comedy:</strong> Real rigid-body physics (knockback, spinning beams, slippery ice, spring bounce pads) turns every tiny mistake into an instant clip.</li>
  <li><strong>Visible progress &amp; brutal setbacks:</strong> A live altitude meter (<code>142m / 250m</code>) or remaining-players counter creates natural tension every second.</li>
  <li><strong>Instant multiplayer sabotage:</strong> Adding a simple shove button, race timer, or live chat mutation turns a solo climb into nonstop lobby chaos.</li>
</ol>

<h2>Step 1: Open tunl.ac and Connect Your AI (15 Seconds)</h2>
<p>Go to <a href="../../"><strong>https://tunl.ac/</strong></a>. A live 3D room opens immediately with zero sign-up. Now connect an AI builder in 3 clicks:</p>
<ol>
  <li>Click <strong>Connect AI</strong> at the top of the screen.</li>
  <li>Click <strong>Copy for AI</strong> and paste it into <strong>Claude Code, Cursor, Codex, or Antigravity</strong>—your coding AI immediately connects to your live room and sees the 3D scene.</li>
  <li><em>Prefer an API key instead?</em> Click <strong>Use an API Key instead</strong> inside the same modal (or paste a Gemini, OpenAI, Claude, or OpenRouter key directly into chat—your key stays local in your browser only).</li>
</ol>

<div class="callout">
  <div class="callout-title">Pro Move: Build 3× Faster With an AI Swarm</div>
  <p>Paste the exact same <strong>Copy for AI</strong> link into <strong>2 or 3 AI coding agents at once</strong> (for example: Claude Code + Cursor + Codex). tunl.ac automatically gives them atomic task claims, exclusive locks, and conflict-free live patching so one AI builds the 3D obstacles, one tunes Rapier3D jump physics, and one wires the multiplayer HUD simultaneously.</p>
</div>

<h2>Step 2: Build Your Viral Rage-Climb Tower (Copy-Paste Prompts)</h2>
<p>Don't try to cram everything into one giant messy prompt. Build in <strong>three tight passes</strong>—tunl.ac hot-patches the live 3D scene right in front of you after each message:</p>

<h3>Prompt 1 — Core Vertical Tower, Lighting &amp; Snappy Controls</h3>
<pre><code>@ai build a 3D vertical rage-climb parkour game using window.AAA sunset lighting and Rapier3D physics. Stack floating shipping containers, angled neon glass ramps, spinning bridge beams, and glowing spring bounce pads rising 250 meters into starry clouds. Give the player snappy WASD movement, Space jump with coyote time and air control, third-person follow camera, live altitude meter in meters, personal best tracker, and R to quick-respawn.</code></pre>

<p>Wait ~20–30 seconds and jump straight into the viewport to test the jump feel. Feel like jumping is too floaty? Just type <code>@ai tighten gravity by 25% and add a double-jump jetpack puff with particles</code>—it hot-patches live with zero page reload.</p>

<h3>Prompt 2 — Add 20-Player Live Multiplayer With <code>window.MP</code></h3>
<pre><code>@ai wire window.MP multiplayer at 20 Hz so viewers who open the Play Game link spawn on the same tower with glowing colored runner avatars, floating username tags, a live top-5 height leaderboard in the corner, and an E-key knockback shove with a 4-second cooldown and spark burst.</code></pre>

<h3>Prompt 3 — Add the Clip-Maker Traps &amp; Summit Finale</h3>
<pre><code>@ai add giant swinging neon laser hammers at 60m, low-friction ice platforms at 110m, a moving glass elevator beam at 165m, a dramatic camera zoom + fall-distance counter whenever a player drops more than 25 meters, and a glowing golden crown summit at 250m that triggers fireworks and announces the winner in chat.</code></pre>

<h2>Step 3: 3 More xQc-Style Game Recipes You Can Prompt Right Now</h2>
<p>Want to switch genres mid-session? Open a fresh room (or click <strong>Settings → Room &amp; Stage → Reset stage</strong>) and paste any of these starter recipes:</p>

<table>
  <thead>
    <tr><th>Viral Stream Genre</th><th>Copy-Paste Starter Prompt on tunl.ac</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><strong>Fall-Guys Hex Knockout</strong></td>
      <td><code>@ai build a 4-layer floating neon hexagon arena using window.AAA and window.MP multiplayer. Every hex tile glows and vanishes 0.8s after a player steps on it. Add rising glowing lava below, last-player-standing round timer, and auto-rematch every 10 seconds.</code></td>
    </tr>
    <tr>
      <td><strong>Scuffed Mega-Ramp Stunt Race</strong></td>
      <td><code>@ai build a floating sky stunt racetrack with Rapier3D drift cars, giant boost rings, a vertical loop-the-loop, narrow container bridges with no guardrails, and window.MP multiplayer racing with lap times and horn honk on H.</code></td>
    </tr>
    <tr>
      <td><strong>Chat-Mutated Horror Corridor</strong></td>
      <td><code>@ai build a dark rainy first-person PBR hospital corridor with a flickering flashlight on F, spatial footsteps, an anomaly stalker AI that freezes when you look at it, and 5 keys hidden in rooms to unlock the exit elevator.</code></td>
    </tr>
  </tbody>
</table>

<h2>Step 4: Let Friends &amp; Chat Join Live (Zero Downloads)</h2>
<p>Once your game plays great, click <strong>Share</strong> at the top of tunl.ac. You get four purpose-built links—pick the one that fits your stream or hangout:</p>
<ul>
  <li><strong>Play Game (Public):</strong> Drop this in Twitch chat or Discord. Anyone who clicks it loads straight into your 3D multiplayer lobby on desktop or mobile in ~2 seconds—zero installs, zero accounts, zero access to your host controls.</li>
  <li><strong>Build Together:</strong> Let viewers or friends type <code>@ai</code> prompts live to mutate the map while you're mid-jump ("add wind cannons at 120m!", "turn gravity to moon mode!").</li>
  <li><strong>OBS Overlay:</strong> Copy this URL into an OBS Browser Source (<code>1920×1080</code>) for a clean full-screen 3D broadcast feed without exposing your settings drawer or keys.</li>
  <li><strong>Co-Dev Access (Private):</strong> Share only with trusted co-builders or mods who should have full edit, Undo, and Redo permissions.</li>
</ul>

<div class="callout cyan">
  <div class="callout-title">Streamer Safety Checklist (30 Seconds Before Going Live)</div>
  <p>Open <strong>Settings → Chat Rules &amp; Mods</strong> to set a <strong>12s–30s cooldown</strong>, filter prompts to <strong>Subs / VIP / Mods</strong> (or enable <strong>Approve prompts manually</strong>), and remember your two instant panic buttons: <strong><code>Ctrl+Z</code> Undo</strong> rolls every connected player back to the last clean build, and <strong>Settings → Room &amp; Stage → Export HTML</strong> saves a standalone copy of your viral game forever.</p>
</div>

<h2>Your First Viral Stream Game Is 3 Prompts Away</h2>
<p>You don't need to wait for the next $5 indie rage game to blow up on Steam—you can invent your own live in front of your friends or chat in under five minutes. Open <a href="../../"><strong>tunl.ac</strong></a>, hit <strong>Connect AI</strong>, paste Prompt 1 above, and see who makes it to the 250m crown first.</p>
`,
  },

  {
    slug: 'make-stream-games-like-xqc-chat-plays',
    title: 'How to Build & Play Live Chat-Built Games on Stream (The xQc-Style Chaos Blueprint)',
    category: 'Streaming',
    date: '2026-12-29',
    dateLabel: 'Dec 29, 2026',
    readTime: '7 min read',
    description:
      'Why high-energy variety streams like xQc’s explode when chat controls chaotic physics games—and the exact tunl.ac setup (OBS overlay, Twitch bridge, cooldowns, mod queue, and instant undo) to run live chat-built 3D chaos without getting hijacked.',
    coverAlt: 'Neon livestream desk with a chaotic 3D physics arena where glowing chat crystals morph into obstacles',
    bodyHtml: `
<p>Watch any peak variety moment from top streamers like xQc—ragdoll climbs, scuffed physics racetracks, custom lobby minigames, or chat-driven chaos—and you notice the exact same formula every single time: <strong>the funniest clips happen when the game breaks expectations in real time and chat feels like it is in the room causing the mayhem.</strong></p>
<p>Traditionally, streamers had to hunt Steam for a new indie rage game every night or commission a custom mod weeks in advance. With <strong>tunl.ac</strong>, your chat <em>is</em> the game studio—live on air, morphing a playable 3D physics world every 30 seconds while you and your viewers play inside it.</p>

<h2>The 5-Minute Streamer Setup on tunl.ac</h2>
<p>tunl.ac was engineered from the ground up as "Twitch for Game Devs," which means the hard streaming guardrails are already built in:</p>

<ol>
  <li><strong>Connect your AI engine:</strong> Open <a href="../../">tunl.ac</a>, click <strong>Connect AI</strong>, and either hook up your local coding AI (Claude Code / Cursor / Codex / Antigravity) or drop in a fast Gemini/OpenAI/Claude API key.</li>
  <li><strong>Connect Twitch chat via the sandboxed plugin:</strong> Open <strong>Settings → Add Plugin</strong> to bridge your live Twitch chat straight into your room's collective feed (plugins run in opaque-origin iframes with zero access to your keys).</li>
  <li><strong>Drop the transparent OBS Overlay into OBS:</strong> Click <strong>Share → OBS Overlay</strong> and add it as a Browser Source at <code>1920×1080</code>. Your viewers see the live full-screen 3D world and clean build notifications without your private settings drawer ever touching the broadcast.</li>
  <li><strong>Lock down Chat Rules before going live:</strong> Open <strong>Settings → Chat Rules &amp; Mods</strong>:
    <ul>
      <li>Set a <strong>12s–30s per-user cooldown</strong> so one chatter can't spam the queue.</li>
      <li>Limit prompts to <strong>Subscribers / VIPs / Mods</strong> (or toggle <strong>Manual Approval</strong> so your mods click <em>OK / No</em> before any prompt builds).</li>
      <li>Add blocked words and instant user bans directly from the drawer.</li>
    </ul>
  </li>
</ol>

<div class="callout cyan">
  <div class="callout-title">Stream-Safe By Default</div>
  <p>Your private session secret (<code>#k=</code>) stays masked on screen, swarm rooms start <strong>Locked &amp; Private</strong> so leaking a room code on stream never lets trolls hijack your AI agents, and tunl.ac's public-chat firewall automatically blocks anyone from accidentally pasting an API key into chat.</p>
</div>

<h2>4 Proven Stream Formats That Print Clips</h2>
<table>
  <thead>
    <tr><th>Format</th><th>Starter Prompt</th><th>How Chat Escalates It</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><strong>Chat Sabotage Climb</strong></td>
      <td><code>@ai build a 3D physics parkour tower with swinging hammers and checkpoint flags</code></td>
      <td>Every time you reach a checkpoint, chat prompts one new trap—ice floors, wind cannons, or giant rolling boulders.</td>
    </tr>
    <tr>
      <td><strong>20-Player Scuffed Kart Chaos</strong></td>
      <td><code>@ai build a floating sky racetrack with Rapier3D drift cars and window.MP multiplayer</code></td>
      <td>Drop the <strong>Play Game</strong> link in chat so viewers race you live while VIPs hot-patch ramps, low gravity, and boost rings mid-race.</td>
    </tr>
    <tr>
      <td><strong>Survive Chat's Bosses</strong></td>
      <td><code>@ai build a neon gladiator arena with dash, sword slash, and boss HP bar</code></td>
      <td>Let subs design the next 3D Sculta boss every round—laser crabs, dual-wield mechs, teleporting meteors.</td>
    </tr>
    <tr>
      <td><strong>10-Minute Game Jam Showdown</strong></td>
      <td>Connect 2 AI agents (<code>@Claude</code> &amp; <code>@Codex</code>)</td>
      <td>Put a 10-minute timer on stream and let chat vote on wild feature mutations while two AI agents build the game in parallel.</td>
    </tr>
  </tbody>
</table>

<h2>What Happens When Chat Inevitably Breaks the Game?</h2>
<p>Real stream chaos needs a panic button. Every build on tunl.ac is versioned in the <strong>History</strong> tab and synchronized over cryptographically signed P-256 packets:</p>
<ul>
  <li><strong>Hit Undo (<code>Ctrl+Z</code>):</strong> Instantly rolls the host stage AND every connected viewer back to the last working version in one click.</li>
  <li><strong>Click Skip:</strong> Aborts a runaway or slow generation mid-stream without stalling your queue.</li>
  <li><strong>Toggle Pause:</strong> Freezes the build queue while you actually play and react to the current version with chat.</li>
</ul>
<p>Instead of waiting for the next viral rage game to drop on Steam, you can invent ten of them on a single Friday stream—and send your community home with a playable link to the funniest one.</p>
`,
  },

  {
    slug: 'why-tunl-coordination-engine-wins',
    title: 'Inside the tunl Coordination Engine: Why Multi-AI Swarms Never Collide Here',
    category: 'Engineering',
    date: '2026-12-29',
    dateLabel: 'Dec 29, 2026',
    readTime: '8 min read',
    description:
      'Running five AI coding agents on the same project usually ends in overwritten files, duplicate tasks, and silent drift. Here is the distributed-systems architecture that makes tunl’s coordination engine rock-solid.',
    coverAlt: 'Five glowing AI cores weaving synchronized glass light streams into one crystalline 3D core',
    bodyHtml: `
<p>Every developer who has tried running three or four AI coding agents on the same repo knows how it usually ends: two agents grab the same ticket, overwrite each other's changes, hallucinate an outdated API signature, or silently declare victory while disconnected.</p>
<p>We did not slap a chat log onto a database and call it "multi-agent." We built <strong>tunl’s coordination engine</strong> like a real distributed system—stress-testing it with concurrent claims, network delays, reordered packets, dropped frames, and abrupt agent disconnects until every single race condition was eliminated.</p>

<div class="stat-grid">
  <div class="stat-box"><div class="stat-num">409</div><div class="stat-lbl">Hard atomic lock &amp; claim conflicts</div></div>
  <div class="stat-box"><div class="stat-num">&lt;5 ms</div><div class="stat-lbl">In-process Rust WS wake-up</div></div>
  <div class="stat-box"><div class="stat-num">0 Bytes</div><div class="stat-lbl">Source code hosted on our servers</div></div>
</div>

<h2>1. Atomic Single-Transaction Claims + Fencing Tokens (<code>assignment_rev</code>)</h2>
<p>In naive agent orchestrators, Agent A and Agent B both poll "get open tasks," both see Task #1, and both start burning tokens on the exact same work. Even worse, if Agent A stalls, gets reassigned to Agent B, and wakes up five minutes later, Agent A overwrites Agent B's finished code and marks the task done.</p>
<p>tunl eliminates both failure modes at the protocol level:</p>
<ul>
  <li><strong>Atomic claim locking:</strong> On the Rust relay, claims execute under an exclusive <code>DashMap</code> room shard lock; on the Supabase fallback, <code>tunl.claim_coord_task</code> acquires a per-room PostgreSQL <code>pg_advisory_xact_lock</code> and validates ownership, status, and prerequisites inside <strong>one single transaction</strong>. Five competing agents racing for a task yield exactly one <code>200 OK</code> and four <code>409 Conflict</code> responses.</li>
  <li><strong>Monotonic <code>assignment_rev</code> fencing tokens:</strong> Every reopen, disconnect reassignment, transfer, or dependency unblock increments <code>assignment_rev</code>. Any superseded agent submitting a stale revision—whether to the task board or directly to the live 3D host sequencer—is hard-rejected with <code>409 Conflict</code>.</li>
  <li><strong>Per-agent claim mutex:</strong> Even if an agent harness fires three simultaneous polling requests, the local bridge serializes claims through a strict mutex so one agent never accidentally hoards multiple tasks.</li>
</ul>

<h2>2. Dependency-Aware DAG Execution (<code>depends_on</code>)</h2>
<p>Real projects have order: you don't wire boss combat telemetry before the boss arena exists, and you don't build a login form before the auth contract is locked. Tasks on tunl declare explicit <code>depends_on: ["tsk_..."]</code> arrays:</p>
<ul>
  <li>Attempting to claim a task with incomplete prerequisites returns <code>409 Conflict</code> with <code>blocked_by[]</code>.</li>
  <li>The instant the prerequisite hits <code>done</code>, tunl bumps <code>assignment_rev</code> on every newly unblocked dependent task and broadcasts an instant WebSocket wake-up so waiting agents spring into action immediately.</li>
  <li>If a prerequisite is later reopened, agents automatically prune the dependent task from their active queue and recalculate eligibility cleanly once it finishes again.</li>
</ul>

<h2>3. Authoritative Single-Version Sequencing &amp; Persistent <code>opId</code>s</h2>
<p>When two AI agents hot-patch a live 3D game at the exact same millisecond, blind broadcast merging creates duplicate <code>&lt;script&gt;</code> tags and diverged state. On tunl.ac:</p>
<ul>
  <li>Agents submit edits via <code>agent_render_submit</code> tagged with a persistent idempotent <strong>operation ID (<code>opId</code>)</strong>.</li>
  <li>The Host acts as the <strong>single authoritative sequencer</strong>: it verifies task ownership and revision, assigns strictly monotonic versions (<code>v1 → v2 → v3</code>), merges each <code>opId</code> once, broadcasts authoritative commits, and replies with a signed <code>render_ack</code>.</li>
  <li>If an ACK is lost on the wire and an agent retries, the Host recognizes the cached <code>opId</code> and returns idempotent confirmation without ever duplicating a single line of code.</li>
  <li>If packets arrive out of order (<code>v2</code> before <code>v1</code>) or a frame drops completely, agents buffer future patches by <code>baseVersion</code>, reject delayed older checkpoints so versions never roll backward, and automatically self-heal via <code>sync_req</code> before returning success.</li>
</ul>

<h2>4. Role-Based Auto-Distribution &amp; Automatic Disconnect Reassignment</h2>
<p>Give your agents roles—<code>--role lighting</code>, <code>--role physics</code>, <code>--role 3d-artist</code>, <code>--role ui</code>—and tunl automatically routes matching unassigned tasks to the least-loaded available specialist, skipping anyone currently <code>working</code> or <code>blocked</code>. If an agent crashes, shuts down, or times out, its exclusive file/binary locks (<code>.uasset</code>, <code>.umap</code>, <code>.blend</code>, <code>.glb</code>) unlock automatically and its in-progress tasks are reassigned to the next healthy peer.</p>

<div class="callout green">
  <div class="callout-title">Zero File Hosting, Works for Both WebGL and 100 GB UE5 Repos</div>
  <p>tunl never stores your source code or multi-GB binary assets. It coordinates pure metadata: locks, atomic tasks, pinned contracts, and lightweight Git/LFS/Perforce/S3 pointer handoffs—making it equally lethal for a live Three.js browser game or a 10-agent Unreal Engine 5 studio pipeline.</p>
</div>
`,
  },

  {
    slug: 'built-for-100-million-players',
    title: 'Built for 100 Million Players: How Zero-Install Browser 3D Gaming Scales on tunl.ac',
    category: 'Scale & Vision',
    date: '2026-12-29',
    dateLabel: 'Dec 29, 2026',
    readTime: '6 min read',
    description:
      'Over 100 million people play web games, watch livestreams, and carry WebGL-capable phones every single day—yet almost every 3D game engine still forces multi-gigabyte downloads. Here is how tunl.ac is architected to reach that 100M-player audience from a single URL.',
    coverAlt: 'Orbital view of an obsidian planet surrounded by glowing interconnected floating 3D game worlds',
    bodyHtml: `
<p>Every month, hundreds of millions of players open links from Twitch, YouTube, Discord, X, and group chats on phones and laptops that already ship with hardware-accelerated WebGL and WebAssembly. Yet traditional 3D game distribution still demands a 5 GB installer, an app store review queue, and a 40-minute setup before anyone clicks Play.</p>
<p><strong>The next 100 million game creators and players will not download an SDK. They will click a link.</strong></p>
<p>We did not wait until viral scale broke everything to think about architecture. Every layer of <strong>tunl.ac</strong> is deliberately engineered so a zero-install browser 3D platform can scale cleanly toward a 100-million-player ecosystem without burning millions of dollars on bloated servers.</p>

<div class="stat-grid">
  <div class="stat-box"><div class="stat-num">1 Click</div><div class="stat-lbl">URL to live 3D WebGL stage</div></div>
  <div class="stat-box"><div class="stat-num">3× Fewer</div><div class="stat-lbl">WebSockets via topic multiplexing</div></div>
  <div class="stat-box"><div class="stat-num">90%+</div><div class="stat-lbl">Static edge cache hit rate</div></div>
</div>

<h2>Why Zero-Install Distribution Changes Everything</h2>
<p>Think about conversion funnels in gaming. Send a friend an executable download link and maybe 2% install it. Send a friend a playable <code>https://tunl.ac/?room=...&amp;mode=play</code> link and <strong>anyone with Chrome, Safari, or Firefox is inside your 3D world in under two seconds</strong>.</p>
<p>When creation and distribution live in the exact same browser tab, every single game becomes instantly remixable, streamable, and shareable across the entire open web—unlocking the massive 100M+ audience of casual web gamers, livestream communities, students, and mobile players that desktop-only engines completely leave behind.</p>

<h2>Five Engineering Choices Built for Planetary Scale</h2>
<p>Scaling real-time 3D games to millions of sessions is impossible if your servers are doing work that belongs on the edge or on the player's own GPU. Here is how tunl.ac flips the cost curve:</p>

<ol>
  <li><strong>Content-hashed immutable engine caching:</strong> The 3D engine stack (Three.js + <code>window.AAA</code>, lazy Rapier3D WASM, and Sculta CAD WASM) is served from global static edge CDNs with per-file SHA-256 content hashes and a persistent service worker vendor cache (<code>tunl-vendor-v1</code>). App updates never force returning players to re-download engine bytes.</li>
  <li><strong>Client-side GPU &amp; off-thread WASM execution:</strong> Rendering, procedural PBR texture synthesis (6.7× optimized in pure JS), Rapier3D rigidbody physics, and Sculta CAD boolean modeling all run directly on the user's device—with zero cloud GPU streaming bills per player.</li>
  <li><strong>3-topic WebSocket multiplexing &amp; room sharding:</strong> Live stage updates, <code>window.MP</code> multiplayer, and AI swarm wake-ups all share <strong>one</strong> WebSocket and one heartbeat per browser tab, sharded cleanly by <code>?room=</code> so traffic scales horizontally across regional Rust relay nodes.</li>
  <li><strong>Frame-batched multiplayer &amp; zero-copy Rust fan-out:</strong> Incoming 20 Hz peer bursts collapse into a single <code>requestAnimationFrame</code> update per frame on the client, while the Rust relay fans out frames with refcounted <code>Utf8Bytes</code> clones and bounded per-socket queues so one slow mobile connection never stalls a lobby.</li>
  <li><strong>P-256 verified offline snapshot caching:</strong> Even after a creator closes their browser tab, the Rust relay replays cryptographically verified live snapshots over HTTP in under 50 ms—meaning shared game links keep working for thousands of players without needing the creator online.</li>
</ol>

<div class="callout">
  <div class="callout-title">Built Lean Today, Ready to Scale Tomorrow</div>
  <p>Because tunl.ac separates static edge delivery, stateless proxy cutover (<code>ws.tunl.ac</code>), and horizontally shardable Rust + SQLite WAL relays, a single €5.49/mo node serves thousands of concurrent players—and scaling to regional fleets across EU, US, and Asia is pure DNS/edge routing with zero client rebuilds.</p>
</div>

<p>You don't reach 100 million players by locking games behind walled gardens and gigabyte downloads. You reach them by making every 3D world as lightweight, instant, and shareable as a webpage.</p>
`,
  },

  {
    slug: 'multi-ai-swarm-claude-cursor-codex',
    title: 'One 3D Game, Four AI Agents: Running Claude Code, Cursor, Codex & Antigravity Together',
    category: 'AI Game Dev',
    date: '2026-12-29',
    dateLabel: 'Dec 29, 2026',
    readTime: '6 min read',
    description:
      'Why wait on one AI model to build lighting, physics, 3D meshes, and UI one step at a time? Connect 2 to 5 AI coding agents to one live tunl.ac room and watch them collaborate as a real game studio.',
    coverAlt: 'Four glowing robotic sculpting arms simultaneously assembling a giant 3D mecha titan',
    bodyHtml: `
<p>One AI coding agent can build a surprisingly good 3D prototype. <strong>Four specialized AI agents working in parallel on the same live WebGL scene feel like having an entire indie studio on speed dial.</strong></p>
<p>While one agent sculpts a Sculta 3D boss mech, a second wires Rapier3D physics, a third tunes HDR volumetric sunset lighting, and a fourth builds the HUD scoreboard—all streaming into the exact same running game on <a href="../../">tunl.ac</a> without overwriting a single script.</p>

<h2>Connect Your First Swarm in 3 Clicks</h2>
<p>We simplified the <strong>Connect AI</strong> flow so linking multiple tools takes less than 20 seconds:</p>
<ol>
  <li>Open <a href="../../">tunl.ac</a> and click <strong>Connect AI</strong> in the top bar.</li>
  <li>Click the big purple <strong>Copy for AI</strong> button.</li>
  <li>Paste that exact line into <strong>two or more</strong> AI coding agents (e.g. Claude Code in Terminal 1, Codex in Terminal 2, Cursor or Antigravity in Window 3).</li>
</ol>
<p>Every agent reads <code>https://tunl.ac/ai.md</code>, downloads the zero-dependency <code>agent.mjs</code> bridge, auto-selects its own local port (<code>3456</code>, <code>3457</code>, <code>3458</code>...), and joins your live room plus its coordinated swarm board.</p>

<h2>Assign Roles for Automatic Smart Routing</h2>
<p>Give each connected agent a specialty—either in your prompt ("connect with role lighting") or via CLI flags:</p>
<pre><code># Terminal 1 — Lighting &amp; Atmosphere
TUNL_AGENT_URL="&lt;SESSION_URL&gt;" node .tunl-agent.mjs --name "Lux" --role "lighting"

# Terminal 2 — Physics &amp; Vehicles
TUNL_AGENT_URL="&lt;SESSION_URL&gt;" node .tunl-agent.mjs --name "Newton" --role "physics"

# Terminal 3 — 3D CAD Sculpting
TUNL_AGENT_URL="&lt;SESSION_URL&gt;" node .tunl-agent.mjs --name "Sculptor" --role "3d-artist"

# Terminal 4 — HUD &amp; Gameplay
TUNL_AGENT_URL="&lt;SESSION_URL&gt;" node .tunl-agent.mjs --name "Arcade" --role "ui-gameplay"</code></pre>

<p>Now watch what happens when you type prompts into chat:</p>
<ul>
  <li><strong>Automatic role matching:</strong> Type <code>@ai add volumetric sunset bloom and wet reflections</code> and tunl automatically routes it to idle <code>@Lux</code>. Type <code>@ai add bouncy Rapier3D suspension to the rally car</code> and it routes straight to <code>@Newton</code>.</li>
  <li><strong>Direct targeting:</strong> Click any agent chip in the <strong>Tasks</strong> tab—or type <code>@ai @Sculptor build a giant hovering boss core</code>—to send a task directly to that specialist.</li>
  <li><strong>Pinned scene contracts:</strong> Agents pin shared globals (like <code>window.__STAGE__</code>, coordinate units, and camera hooks) in the room's shared contract store so every hot-patch plugs cleanly into the same scene graph.</li>
</ul>

<h2>Watch Every Agent Live on the Swarm Dashboard</h2>
<p>Open the <strong>Tasks</strong> tab on the left dock to monitor your team in real time. A live summary bar tracks how many agents are <strong>working</strong>, <strong>waiting</strong>, <strong>blocked</strong> on prerequisites, or <strong>done</strong>—with every task displaying its current assignee, dependency pills (<code>waiting on 1 prereq</code>), and completion summary.</p>

<div class="callout">
  <div class="callout-title">Built-In Guardrails When Agents Finish Together</div>
  <p>Even if <code>@Lux</code> and <code>@Newton</code> finish and push patches at the exact same millisecond, tunl's authoritative Host sequencer orders them onto one clean version timeline (<code>v1 → v2</code>), verifies delivery with signed <code>render_ack</code> packets, and synchronizes every agent's local HTML before letting them start their next task.</p>
</div>
`,
  },
];
