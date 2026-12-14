# Grid Ops

A builder's power console for one Creation, as a third-party dApp would build it:
the connected wallet signs and pays its own gas, no sponsor and no server. Ported
from the frontier-dev-client grid console (5 Dec), which signed with keys kept on a
server.

## What it does

- Reads the grid with `power_grid::projected_snapshot` (simulated, free).
- Owner switches: grid on/off (and "Bring back on" after a trip), generator on/off and
  fuel type (generator must be off), fuel bay on/off, module on/off.
- Shed order (local), "Shed now", auto shed with an optional fuel-time floor and
  Firm-only headroom.
- Rules: when every condition holds (fuel time below N min, headroom below N MW, grid
  tripped, UTC time window), run actions in order. Checked every 20 s while the page
  is open; each action asks the wallet.
- Settings and the action log live in the browser (localStorage), per creation.

Not ported yet: the delegate allowlist (its Move package was built for world 1.1.22).

## How a write is built

One PTB per action: `entity::borrow_access` (when the creation's cap is parked on the
owner's Character), `entity::interact(action)`, the power handler,
`access::verify_owner`, `entity::complete_request`, `entity::return_access`. See
`src/chain.ts`.

## Run

    bun install
    VITE_EVE_WORLD_TIER=dev bun run dev      # http://localhost:3010/?itemId=<item id>&tenant=<tenant>

The wallet needs testnet SUI for gas: `sui client faucet --address <wallet>`.

## Test

    bunx vitest run                                                  # logic
    DEV_CHAIN=1 VITE_EVE_WORLD_TIER=dev bunx vitest run src/chain.dev.test.ts   # simulate every owner action on real DEV creations as their owner
