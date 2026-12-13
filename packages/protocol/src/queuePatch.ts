import type { QueuePatchOp, RoomState } from './types.js'

export function applyQueuePatch(room: RoomState, rev: number, op: QueuePatchOp): RoomState {
  const queue = [...room.queue]
  let currentIndex = op.currentIndex
  switch (op.kind) {
    case 'add': {
      if (op.insert === 'next' && room.currentIndex >= 0 && room.currentIndex < queue.length) {
        queue.splice(room.currentIndex + 1, 0, ...op.tracks)
      } else {
        queue.push(...op.tracks)
      }
      break
    }
    case 'remove': {
      const idx = queue.findIndex((t) => t.uid === op.uid)
      if (idx >= 0) queue.splice(idx, 1)
      break
    }
    case 'move': {
      if (
        op.fromIndex >= 0 &&
        op.fromIndex < queue.length &&
        op.toIndex >= 0 &&
        op.toIndex < queue.length
      ) {
        const [item] = queue.splice(op.fromIndex, 1)
        if (item) queue.splice(op.toIndex, 0, item)
      }
      break
    }
    case 'clear': {
      queue.length = 0
      currentIndex = -1
      break
    }
    case 'select':
      break
    case 'replace':
      return { ...room, queue: op.queue, queueRev: rev, currentIndex }
  }
  return { ...room, queue, queueRev: rev, currentIndex }
}
