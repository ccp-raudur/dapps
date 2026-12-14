// Proof against the live DEV world on Sui testnet. Off by default:
//   DEV_CHAIN=1 VITE_EVE_WORLD_TIER=dev bunx vitest run src/chain.dev.test.ts
// Finds real DEV creations with a power grid, resolves each owner the way the
// app does, builds every owner action and simulates it as the owner's wallet.
// Nothing is signed or sent.
import {
  fetchEntity,
  fetchEntityOwner,
  fetchProjectedSnapshot,
  getSuiGraphqlEndpoint,
  getWorldCallPackageId,
  parseEntity,
} from '@evefrontier/dapp-kit'
import { SuiGrpcClient } from '@mysten/sui/grpc'
import { describe, expect, it } from 'vitest'
import { buildOwnerTx, resolveOwnerPath, describe as say } from './chain'
import type { Action } from './grid'

declare const process: { env: Record<string, string | undefined> }

const run = process.env.DEV_CHAIN === '1'
const TENANT = process.env.DEV_TENANT ?? 'dev'

async function entities(type: string, max: number): Promise<string[]> {
  const ids: string[] = []
  let after: string | null = null
  while (ids.length < max) {
    const res = await fetch(getSuiGraphqlEndpoint('testnet'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `query($t: String!, $after: String) { objects(first: 50, after: $after, filter: { type: $t }) { pageInfo { hasNextPage endCursor } nodes { address } } }`,
        variables: { t: type, after },
      }),
    })
    const body = (await res.json()) as {
      data: {
        objects: {
          pageInfo: { hasNextPage: boolean; endCursor: string }
          nodes: { address: string }[]
        }
      }
    }
    ids.push(...body.data.objects.nodes.map((n) => n.address))
    if (!body.data.objects.pageInfo.hasNextPage) break
    after = body.data.objects.pageInfo.endCursor
  }
  return ids
}

describe.runIf(run)('owner actions on DEV', () => {
  it('simulate as the owner', { timeout: 600_000 }, async () => {
    const client = new SuiGrpcClient({
      network: 'testnet',
      baseUrl: 'https://fullnode.testnet.sui.io:443',
    })
    const core = getWorldCallPackageId('core', TENANT)
    const ids = await entities(`${core}::entity::Entity`, 400)
    console.log(`DEV entities: ${ids.length}`)
    let proven = 0
    for (const id of ids) {
      if (proven >= 3) break
      const raw = await fetchEntity(id)
      if (!raw) continue
      const e = parseEntity(raw)
      if (!e.powerGrid || !e.accessCapId) continue
      let snap: Awaited<ReturnType<typeof fetchProjectedSnapshot>>
      try {
        snap = await fetchProjectedSnapshot(client, id, TENANT)
      } catch {
        continue
      }
      if (snap.modules.length === 0) continue
      const owner = await fetchEntityOwner(e.accessCapId)
      if (!owner.walletAddress) continue
      const path = await resolveOwnerPath({
        wallet: owner.walletAddress,
        creationCap: e.accessCapId,
        capHolder: owner.holder,
        holderKind: owner.kind,
        tenant: TENANT,
      })
      console.log(
        `\ncreation ${id} item ${e.key.id} owner ${owner.kind} wallet ${owner.walletAddress} path ${path?.kind ?? 'none'}`,
      )
      if (!path) continue
      const m = snap.modules[0]
      const gen = snap.generators[0]
      const bay = snap.bays[0]
      const actions: Action[] = [
        {
          kind: 'switch',
          target: 'module',
          componentId: m.moduleId.toString(),
          on: !m.desiredOnline,
        },
        {
          kind: 'priority',
          componentId: m.moduleId.toString(),
          priority: (m.priority + 1n).toString(),
        },
      ]
      if (gen) {
        actions.push({
          kind: 'switch',
          target: 'generator',
          componentId: gen.generatorId.toString(),
          on: !gen.online,
        })
        actions.push({
          kind: 'fuelType',
          componentId: gen.generatorId.toString(),
          fuelType: gen.fuelType.toString(),
        })
      }
      if (bay)
        actions.push({
          kind: 'switch',
          target: 'fuelBay',
          componentId: bay.fuelBayId.toString(),
          on: !bay.online,
        })
      actions.push({ kind: 'switch', target: 'main', on: !snap.on })
      let ok = 0
      for (const a of actions) {
        const tx = buildOwnerTx({
          creation: id,
          path,
          action: a,
          tenant: TENANT,
        })
        tx.setSender(owner.walletAddress)
        const sim = await client.core.simulateTransaction({ transaction: tx })
        const err = sim.FailedTransaction?.status.error?.message
        console.log(`  ${say(a)}: ${err ? `FAILED ${err}` : 'ok'}`)
        if (!err) ok++
      }
      if (ok > 0) proven++
    }
    expect(proven).toBeGreaterThan(0)
  })
})
