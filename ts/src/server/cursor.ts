export interface SyncCursor {
  txid: number
  seq: number
}

export const ZERO_CURSOR: SyncCursor = { txid: 0, seq: 0 }

export function cursorOf(txid: unknown, seq: unknown): SyncCursor {
  return { txid: Number(txid ?? 0), seq: Number(seq ?? 0) }
}

export function cursorLess(a: SyncCursor, b: SyncCursor): boolean {
  return a.txid < b.txid || (a.txid === b.txid && a.seq < b.seq)
}

export function cursorIsZero(c: SyncCursor): boolean {
  return c.txid === 0 && c.seq === 0
}

export function cursorString(c: SyncCursor): string {
  return `${c.txid}.${c.seq}`
}

export function parseCursor(value: string): SyncCursor {
  const dot = value.indexOf('.')
  if (dot < 0) throw new Error(`sync cursor "${value}": want <txid>.<seq>`)
  const txid = Number(value.slice(0, dot))
  const seq = Number(value.slice(dot + 1))
  if (!Number.isInteger(txid) || txid < 0) throw new Error(`sync cursor "${value}": bad txid`)
  if (!Number.isInteger(seq) || seq < 0) throw new Error(`sync cursor "${value}": bad seq`)
  return { txid, seq }
}

export class RequestSeq {
  private value: SyncCursor = { ...ZERO_CURSOR }

  constructor(readonly timeoutMs: number) {}

  get(): SyncCursor {
    return { ...this.value }
  }

  put(v: SyncCursor): void {
    if (cursorLess(this.value, v)) this.value = { ...v }
  }
}
