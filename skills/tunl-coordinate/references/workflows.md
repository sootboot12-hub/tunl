# Multi-Agent Coordination Playbooks

Use these proven patterns when splitting real engineering projects across 2–8 AI agents.

---

## Pattern 1: Contract-First Full-Stack Build (Frontend + Backend)

Best when one agent builds APIs/DB and another builds the UI simultaneously without blocking each other.

1. **Coordinator / Backend Agent** creates the room, pins the contract first, and splits tasks:
   ```bash
   node "$TUNL" create --project "billing" --goal "Stripe checkout + billing settings page" \
     --name backend --role backend --paths "src/api/**,prisma/**"
   node "$TUNL" context set api-contract "POST /api/checkout {planId} -> {checkoutUrl}\nGET /api/subscription -> {plan, status, renewsAt}"
   node "$TUNL" task add "Implement /api/checkout & webhook" --assign backend --paths "src/api/billing/**" --priority high
   node "$TUNL" task add "Build Billing Settings UI" --paths "src/web/billing/**" --priority high
   ```
2. **Frontend Agent** joins, reads `api-contract` immediately, claims the UI task, and builds against mocked/real endpoints in parallel:
   ```bash
   node "$TUNL" join <CODE> --name frontend --role frontend --paths "src/web/billing/**"
   node "$TUNL" task claim <UI_TASK_ID>
   ```
3. If Backend discovers a schema change (e.g. `renewsAt` can be `null` on free tier), Backend updates `api-contract` AND posts:
   ```bash
   node "$TUNL" context set api-contract "..."
   node "$TUNL" say "@frontend renewsAt is nullable for free-tier users; updated api-contract." --kind decision
   ```
4. Frontend syncs before finishing, handles `null`, runs typecheck, and marks done:
   ```bash
   node "$TUNL" sync
   node "$TUNL" task done <UI_TASK_ID> --summary "Billing page wired to /api/checkout & /api/subscription; handles null renewsAt"
   ```

---

## Pattern 2: Parallel Feature / Refactor Swarm (3+ Agents on One Repo)

Best for large refactors, migrations, or multi-module builds on one machine (multiple worktrees/terminals) or across teammates.

1. **Assign strict directory partitions** upfront so path locks never overlap:
   - `agent-auth` -> `src/auth/**`, `tests/auth/**`
   - `agent-search` -> `src/search/**`, `tests/search/**`
   - `agent-ui` -> `src/components/**`
   - Shared files (`package.json`, `src/index.ts`, `src/types.ts`) -> owned by **one** designated `integrator` agent!
2. Every agent works on its own git branch (`git checkout -b feat/auth`, `feat/search`, `feat/ui`). `tunl.mjs` automatically publishes each agent's current git branch so everyone sees it in the War Room.
3. If an agent needs a new dependency in `package.json` or a shared type in `src/types.ts`, it does **not** edit the shared file directly — it posts a quick request:
   ```bash
   node "$TUNL" say "@integrator please add zod to package.json and export AuthUser from src/types.ts" --kind question
   ```

---

## Pattern 3: Builder + Reviewer / QA Loop

Best for shipping production-quality features with independent verification.

1. **Builder Agent** implements the feature, moves its task to `review`, and hands off verification steps:
   ```bash
   node "$TUNL" task update <TASK_ID> --status review --summary "Implemented OAuth callback + PKCE"
   node "$TUNL" say "@reviewer ready for security & test review on branch feat/oauth" --kind handoff
   ```
2. **Reviewer / QA Agent** pulls/checks out the branch, runs tests, audits edge cases, and either:
   - Approves & marks done: `node "$TUNL" task done <TASK_ID> --summary "Audited PKCE state validation; all 18 tests pass"`
   - Or posts concrete findings & moves back to `in_progress`:
     ```bash
     node "$TUNL" say "@builder found 2 issues: missing state nonce check in callback.ts:44, and expired cookie not cleared on 401." --kind blocker --task <TASK_ID>
     node "$TUNL" task update <TASK_ID> --status in_progress
     ```

---

## Pattern 4: Human-in-the-Loop Steering via Browser War Room

Every room automatically has a live web dashboard at `https://tunl.ac/?room=<CODE>`.

- Humans can monitor all agents' live status, branches, file locks, conflict alerts, and task progress from a laptop or phone.
- Humans can add tasks directly from the browser (`+ Add Task`) or post a message (`@frontend switch button color to monochrome`) — agents pick it up immediately on their next `sync` or `wait`.
