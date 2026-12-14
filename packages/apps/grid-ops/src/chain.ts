// Chain writes for the grid console. The connected wallet signs and pays the
// gas, exactly as a third-party builder's dApp would: no sponsor, no server.
// Ported from frontier-dev-client internal/devworld/world.go (ownerAction).
import {
  getSuiGraphqlEndpoint,
  getWorldCallPackageId,
} from '@evefrontier/dapp-kit'
import { Transaction } from '@mysten/sui/transactions'
import type { Action } from './grid'

const CLOCK = '0x6'

async function gql<T>(
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(getSuiGraphqlEndpoint('testnet'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  if (!res.ok) throw new Error(`Sui GraphQL answered ${res.status}`)
  const body = (await res.json()) as {
    data?: T
    errors?: { message: string }[]
  }
  if (body.errors?.length) throw new Error(body.errors[0].message)
  if (!body.data) throw new Error('Sui GraphQL returned no data')
  return body.data
}

const OWNED_CAPS = `query($a: SuiAddress!, $t: String!, $after: String) {
  address(address: $a) {
    objects(first: 50, after: $after, filter: { type: $t }) {
      pageInfo { hasNextPage endCursor }
      nodes { address contents { json } }
    }
  }
}`

interface OwnedCaps {
  address: {
    objects: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null }
      nodes: { address: string; contents: { json: { entity?: string } } }[]
    }
  } | null
}

/** Every AccessCap the address owns, as cap id -> entity id it opens. */
export async function capsOwnedBy(
  owner: string,
  tenant: string,
): Promise<Map<string, string>> {
  const type = `${getWorldCallPackageId('core', tenant)}::access_cap::AccessCap`
  const out = new Map<string, string>()
  let after: string | null = null
  for (let page = 0; page < 10; page++) {
    const d: OwnedCaps = await gql<OwnedCaps>(OWNED_CAPS, {
      a: owner,
      t: type,
      after,
    })
    const objs = d.address?.objects
    if (!objs) break
    for (const n of objs.nodes) {
      if (n.contents?.json?.entity) out.set(n.address, n.contents.json.entity)
    }
    if (!objs.pageInfo.hasNextPage) break
    after = objs.pageInfo.endCursor
  }
  return out
}

const BALANCE = `query($a: SuiAddress!) { address(address: $a) { balance(coinType: "0x2::sui::SUI") { totalBalance } } }`

/** The address's SUI, in MIST. */
export async function suiBalance(owner: string): Promise<bigint> {
  const d = await gql<{
    address: { balance: { totalBalance: string } | null } | null
  }>(BALANCE, { a: owner })
  return BigInt(d.address?.balance?.totalBalance ?? '0')
}

/**
 * How the wallet reaches the creation's AccessCap.
 * - `direct`: the wallet itself holds the creation's cap.
 * - `character`: the cap is parked on the wallet's Character, opened with the
 *   wallet's own Character cap (borrow_access / return_access).
 */
export type OwnerPath =
  | { kind: 'direct'; creationCap: string }
  | {
      kind: 'character'
      character: string
      characterCap: string
      creationCap: string
    }

/**
 * Work out whether `wallet` may act as owner of the creation, and how.
 * Returns null when it may not.
 */
export async function resolveOwnerPath(args: {
  wallet: string
  creationCap: string | null
  capHolder: string | null
  holderKind: string
  tenant: string
}): Promise<OwnerPath | null> {
  const { wallet, creationCap, capHolder, holderKind, tenant } = args
  if (!creationCap || !capHolder) return null
  if (holderKind === 'wallet') {
    return capHolder.toLowerCase() === wallet.toLowerCase()
      ? { kind: 'direct', creationCap }
      : null
  }
  if (holderKind !== 'character') return null
  const caps = await capsOwnedBy(wallet, tenant)
  for (const [cap, entity] of caps) {
    if (entity.toLowerCase() === capHolder.toLowerCase()) {
      return {
        kind: 'character',
        character: capHolder,
        characterCap: cap,
        creationCap,
      }
    }
  }
  return null
}

const INTERACT_ACTION: Record<string, string> = {
  main: 'set_power_grid',
  generator: 'set_generator',
  fuelBay: 'set_fuel_bay',
  module: 'set_desired_state',
}

/** One owner action as a PTB: borrow the cap, interact, handle, verify, complete. */
export function buildOwnerTx(args: {
  creation: string
  path: OwnerPath
  action: Action
  tenant: string
}): Transaction {
  const { creation, path, action, tenant } = args
  const core = getWorldCallPackageId('core', tenant)
  const power = getWorldCallPackageId('power', tenant)
  const tx = new Transaction()

  const borrowed =
    path.kind === 'character'
      ? tx.moveCall({
          target: `${core}::entity::borrow_access`,
          arguments: [
            tx.object(path.character),
            tx.object(path.characterCap),
            tx.object(path.creationCap),
          ],
        })
      : null
  const cap = borrowed ? borrowed[0] : tx.object(path.creationCap)
  const receipt = borrowed ? borrowed[1] : null

  const interactName =
    action.kind === 'switch'
      ? INTERACT_ACTION[action.target]
      : action.kind === 'fuelType'
        ? 'set_generator'
        : 'set_priority'
  const req = tx.moveCall({
    target: `${core}::entity::interact`,
    arguments: [tx.object(creation), tx.pure.string(interactName)],
  })

  if (action.kind === 'switch') {
    if (action.target === 'main') {
      tx.moveCall({
        target: `${power}::power_grid::set_power_grid`,
        arguments: [
          tx.object(creation),
          req,
          tx.pure.bool(action.on),
          tx.object(CLOCK),
        ],
      })
    } else {
      const fn =
        action.target === 'generator'
          ? 'grid_generator::set_generator'
          : action.target === 'fuelBay'
            ? 'grid_fuel::set_fuel_bay'
            : 'grid_load::set_desired_state'
      tx.moveCall({
        target: `${power}::${fn}`,
        arguments: [
          tx.object(creation),
          req,
          tx.pure.u64(BigInt(action.componentId ?? '0')),
          tx.pure.bool(action.on),
          tx.object(CLOCK),
        ],
      })
    }
  } else if (action.kind === 'fuelType') {
    tx.moveCall({
      target: `${power}::grid_generator::set_generator_fuel_type`,
      arguments: [
        tx.object(creation),
        req,
        tx.pure.u64(BigInt(action.componentId)),
        tx.pure.u64(BigInt(action.fuelType)),
      ],
    })
  } else {
    tx.moveCall({
      target: `${power}::grid_load::set_priority`,
      arguments: [
        tx.object(creation),
        req,
        tx.pure.u64(BigInt(action.componentId)),
        tx.pure.u64(BigInt(action.priority)),
        tx.object(CLOCK),
      ],
    })
  }

  // Power permissions are met by access::verify_owner; entity::verify_owner
  // aborts for power handlers since world 1.1.22.
  tx.moveCall({
    target: `${core}::access::verify_owner`,
    arguments: [tx.object(creation), req, cap],
  })
  tx.moveCall({
    target: `${core}::entity::complete_request`,
    arguments: [tx.object(creation), req],
  })
  if (path.kind === 'character' && receipt) {
    tx.moveCall({
      target: `${core}::entity::return_access`,
      arguments: [tx.object(path.character), cap, receipt],
    })
  }
  return tx
}

export function describe(a: Action): string {
  if (a.kind === 'switch') {
    const what = a.target === 'main' ? 'Grid' : `${a.target} ${a.componentId}`
    return `${what} ${a.on ? 'on' : 'off'}`
  }
  if (a.kind === 'fuelType')
    return `generator ${a.componentId} fuel type ${a.fuelType}`
  return `module ${a.componentId} priority ${a.priority}`
}
