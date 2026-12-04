# Security Review: Multiplayer Worker

Scope: `src/worker.js`. This review focuses on cheating and abuse possible through client-controlled game messages and persisted game state. Severity reflects likely impact in the current design.

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|
| 1 | 🟠 HIGH | src/worker.js | 263, 294-298, 334, 389-392, 461-469 | Client-reported inventories and chest contents can be persisted without verified provenance, allowing unauthorized items or state to survive audits or reconnects. | 9/10 |
| 2 | 🟡 MEDIUM | src/worker.js | 451 | Claimstone placement creates a persistent claim without verifying or charging a server-tracked Claimstone item. | 10/10 |
| 3 | 🟡 MEDIUM | src/worker.js | 486-507 | The mob owner can submit mob positions and health; later hit handling can rely on these client-influenced records for kills and drops. | 9/10 |
| 4 | 🟡 MEDIUM | src/worker.js | 364-365 | A pre-join connection can set and persist the lobby's global spawn point without authorization or safe-location checks. | 9/10 |
| 5 | 🟡 MEDIUM | src/worker.js | 393-402 | Player position is accepted from the client with limited bounds and speed checks, without authoritative collision or movement-state validation. | 9/10 |
| 6 | 🟡 MEDIUM | src/worker.js | 549-550 | A dead player can respawn immediately because the dead-state condition bypasses the elapsed-time check. | 10/10 |

## Recommended fixes

1. **Make progression state server-authoritative.** Keep a canonical server-side inventory and armor state. Accept only validated actions (gather, craft, transfer, equip) and derive inventory changes from server-verified outcomes. Persist only verified state. Apply the same ownership and atomicity rules to chests, drops, and transfers.
2. **Validate item costs for claims.** Require and consume a verified Claimstone in the same server-side operation that creates a claim. Ensure failed or rolled-back placements do not consume items or leave claims behind.
3. **Own mob simulation and rewards on the server.** Treat client messages as intents, not authoritative mob state. Simulate movement, validate damage against server-held player and weapon state, and issue drops only after a server-authorized kill.
4. **Protect lobby configuration.** Set spawn from server-controlled configuration or require an authenticated owner/admin role. Validate the chosen spawn against world bounds, terrain, and safety requirements.
5. **Validate movement against the world.** Check candidate movement against collision, support, vertical motion, and valid state transitions; keep server-controlled teleports and knockback authoritative. Do not use client coordinates as trusted positions for reach checks.
6. **Enforce respawn cooldowns using server timestamps.** Track death and combat cooldown state on the server and require the cooldown to expire before allowing respawn.

## General anti-cheat guidance

Userscripts can change client-side code, UI, and outgoing messages, so obfuscation or client-side checks are not a security boundary. Validate every state-changing message on the server, enforce per-player message rate and size limits, and log anomalous actions for review. Prefer rejecting invalid state transitions over accepting them and attempting to reconcile later. Add regression tests for inventory persistence, claim costs, mob rewards, spawn authorization, movement validation, and respawn timing.
