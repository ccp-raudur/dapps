// Flows saved per Creation in the grid_flows FlowBook (move/grid_flows).
// Only the holder of the Creation's current AccessCap can save; anyone reads.
import { bcs } from '@mysten/sui/bcs'
import type { ClientWithCoreApi } from '@mysten/sui/client'
import { Transaction } from '@mysten/sui/transactions'
import type { OwnerPath } from './chain'
import { decodeDoc, encodeDoc, type FlowDoc } from './flows'

/** grid_flows on Sui testnet, built against DEV world 1.1.29 (see move/grid_flows/Published.toml). */
export const FLOWS_PACKAGE =
  '0xcba0c952f63f8567bc69f2ca7fad20cbc44c646ce47fe19997f643b1f51a3424'
export const FLOW_BOOK =
  '0x6abd904bc2aaf19c51b8251c85ec35b58c810517179bb2f99949a69626889923'

/**
 * The core package version grid_flows is linked to (DEV 1.1.29, core v2). A
 * transaction may use only one version of a package, so the save transaction
 * borrows and returns the cap through this one, not dapp-kit's core id.
 */
export const FLOWS_CORE =
  '0xa873d34aefd8c525d9ffaa5fa33db3c24e02c73af08a92201907d76a96d87e0a'

export const MAX_BYTES = 32_000

export interface SavedFlows {
  doc: FlowDoc | null
  revision: number
  savedMs: number
}

/** Read a Creation's flows (simulated, free, no wallet). */
export async function loadFlows(
  client: ClientWithCoreApi,
  creation: string,
): Promise<SavedFlows> {
  const tx = new Transaction()
  tx.setSender('0x0')
  tx.moveCall({
    target: `${FLOWS_PACKAGE}::flows::get`,
    arguments: [tx.object(FLOW_BOOK), tx.pure.id(creation)],
  })
  const res = await client.core.simulateTransaction({
    transaction: tx,
    include: { commandResults: true },
  })
  if (res.FailedTransaction) {
    throw new Error(
      res.FailedTransaction.status.error?.message ?? 'flows::get failed',
    )
  }
  const rv = res.commandResults?.[0]?.returnValues ?? []
  if (rv.length < 3) return { doc: null, revision: 0, savedMs: 0 }
  const data = bcs.vector(bcs.u8()).parse(rv[0].bcs)
  const revision = Number(bcs.u64().parse(rv[1].bcs))
  const savedMs = Number(bcs.u64().parse(rv[2].bcs))
  return { doc: decodeDoc(Uint8Array.from(data)), revision, savedMs }
}

/** Save a Creation's flows as its owner; the wallet signs and pays. */
export function buildSaveFlowsTx(args: {
  creation: string
  path: OwnerPath
  doc: FlowDoc
  tenant: string
}): Transaction {
  const { creation, path, doc } = args
  const bytes = encodeDoc(doc)
  if (bytes.length > MAX_BYTES)
    throw new Error(
      `Flows are ${bytes.length} bytes; the limit is ${MAX_BYTES}.`,
    )
  const core = FLOWS_CORE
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
  tx.moveCall({
    target: `${FLOWS_PACKAGE}::flows::save`,
    arguments: [
      tx.object(FLOW_BOOK),
      tx.object(creation),
      cap,
      tx.pure.vector('u8', Array.from(bytes)),
      tx.object('0x6'),
    ],
  })
  if (path.kind === 'character' && borrowed) {
    tx.moveCall({
      target: `${core}::entity::return_access`,
      arguments: [tx.object(path.character), cap, borrowed[1]],
    })
  }
  return tx
}
