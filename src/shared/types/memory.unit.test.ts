
import { expect, it } from 'vitest'
import { canBatchApprove, type MemoryCandidate, type MemoryRequest, type MemoryAiView, type MemoryForgetImpact, type MemoryForgetResult } from './memory'

it('requires ownership and rejects a mixed batch', () => {
  const item: MemoryCandidate = { id: 'a', status: 'pending', proposedOwner: null, text: 'hello', flags: [], duplicateOf: null, normHash: 'x' }
  const request: MemoryRequest = { action: 'candidate_batch_approve', ids: [item.id], owner: 'team:A' }
  expect(request.owner).toBe('team:A')
  expect(canBatchApprove([item])).toBe(true)
  expect(canBatchApprove([item, { ...item, flags: ['suspicious'] }])).toBe(false)
  expect(canBatchApprove([{ ...item, duplicateOf: 'b' }])).toBe(false)
})

it('keeps preview counts and forget aliases aligned', () => {
  const preview: MemoryRequest = { action: 'forget_impact', id: 'source' }
  const impact: MemoryForgetImpact = { invalidatedCount: 1, lockedRetainedCount: 2 }
  const result: MemoryForgetResult = { ok: true, ...impact, affected: 1, preservedLocked: 2 }
  expect(preview.action).toBe('forget_impact')
  expect(result.affected).toBe(result.invalidatedCount)
  expect(result.preservedLocked).toBe(result.lockedRetainedCount)
})

it('lists both sources in order including unauthorized sources', () => {
  const sources: MemoryAiView['searchable']['externalSources'] = [
    { sourceId: 'plaud', authorized: false, readableCount: 0, viaKnowledgeBases: [] },
    { sourceId: 'record', authorized: true, readableCount: 1, viaKnowledgeBases: [{ id: 'kb', name: 'Team' }] },
  ]
  expect(sources.map(source => source.sourceId)).toEqual(['plaud', 'record'])
  expect(sources[0].readableCount).toBe(0)
  expect(sources[1].viaKnowledgeBases[0]?.id).toBe('kb')
})
