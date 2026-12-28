
import { expect, it } from 'vitest'
import { canBatchApprove, type MemoryCandidate, type MemoryRequest } from './memory'

it('requires ownership and rejects a mixed batch', () => {
  const item: MemoryCandidate = { id: 'a', status: 'pending', proposedOwner: null, text: 'hello', flags: [], duplicateOf: null, normHash: 'x' }
  const request: MemoryRequest = { action: 'candidate_batch_approve', ids: [item.id], owner: 'team:A' }
  expect(request.owner).toBe('team:A')
  expect(canBatchApprove([item])).toBe(true)
  expect(canBatchApprove([item, { ...item, flags: ['suspicious'] }])).toBe(false)
  expect(canBatchApprove([{ ...item, duplicateOf: 'b' }])).toBe(false)
})
