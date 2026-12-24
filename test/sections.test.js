import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readSections } from '../src/sections.js'

const settings = {
  preferences: {
    epitaxyPrefs: {
      'dframe-group-scopes': { 'me/org': { groups: [{ id: 'cg-1', name: 'Reviews' }, { id: 'cg-2', name: 'Mine' }], assignments: { 'code:local_a': 'cg-1', 'code:local_b': 'cg-2', 'code:local_c': 'cg-gone' } } },
      'dframe-code-sections': { 'me/org': { sections: [{ id: 'pinned', kind: 'pinned', name: '', order: 0 }, { id: 'cg-2', kind: 'manual', name: 'Mine', order: 1 }, { id: 'cg-1', kind: 'manual', name: 'Reviews', order: 2 }] } }
    }
  }
}

test('a session is in the section you put it in, at its place in the sidebar', () => {
  const sectionOf = readSections(settings)
  assert.deepEqual(sectionOf('local_a'), { id: 'cg-1', name: 'Reviews', order: 2 })
  assert.deepEqual(sectionOf('local_b'), { id: 'cg-2', name: 'Mine', order: 1 })
})

test('a session in no section, or in one since deleted, has none', () => {
  const sectionOf = readSections(settings)
  assert.equal(sectionOf('local_c'), null)
  assert.equal(sectionOf('local_d'), null)
})

test('settings without sections, or none at all, leave every session without one', () => {
  for (const other of [undefined, {}, { preferences: {} }]) assert.equal(readSections(other)('local_a'), null)
})
