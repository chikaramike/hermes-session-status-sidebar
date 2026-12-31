import assert from 'node:assert/strict'
import { test } from 'node:test'

import plugin, { STATUS_ORDER } from '../desktop/plugin.js'

function bundles() {
  let registered = null
  plugin.register({
    register: () => () => undefined,
    onEvent: () => () => undefined,
    onDispose: () => undefined,
    setTimeout: () => () => undefined,
    storage: { get: (_k, f) => f, set: () => undefined, remove: () => undefined },
    i18n: { register: b => (registered = b), t: k => k }
  })
  return registered
}

function shape(tree, prefix = '') {
  return Object.entries(tree).flatMap(([key, value]) =>
    value && typeof value === 'object' ? shape(value, `${prefix}${key}.`) : [`${prefix}${key}:${typeof value}`]
  )
}

const leaf = (tree, path) => path.split('.').reduce((node, key) => node?.[key], tree)

test('English and Japanese bundles have the same keys and value kinds', () => {
  const { en, ja } = bundles()
  assert.ok(ja, 'ja bundle registered')
  assert.deepEqual(shape(ja).sort(), shape(en).sort())
})

test('every status and group mode has a label in each locale', () => {
  for (const [locale, bundle] of Object.entries(bundles())) {
    for (const bucket of STATUS_ORDER) {
      assert.equal(typeof leaf(bundle, `status.${bucket}`), 'string', `${locale} status.${bucket}`)
    }
    for (const mode of ['agents', 'sessions', 'pinned', 'projects', 'noProject', 'messaging', 'all']) {
      assert.equal(typeof leaf(bundle, `group.${mode}`), 'string', `${locale} group.${mode}`)
    }
    assert.equal(typeof bundle.emptyPinned, 'string', `${locale} emptyPinned`)
    assert.equal(typeof bundle.emptyPinnedFiltered, 'string', `${locale} emptyPinnedFiltered`)
    assert.equal(typeof bundle.emptyPinnedSearch, 'string', `${locale} emptyPinnedSearch`)
    assert.equal(typeof bundle.emptyPinnedSearchFiltered, 'string', `${locale} emptyPinnedSearchFiltered`)
    assert.equal(typeof bundle.emptySearch, 'string', `${locale} emptySearch`)
    assert.equal(typeof bundle.emptySearchFiltered, 'string', `${locale} emptySearchFiltered`)
    assert.equal(typeof leaf(bundle, 'search.placeholder'), 'string', `${locale} search.placeholder`)
    assert.equal(typeof leaf(bundle, 'search.label'), 'string', `${locale} search.label`)
    assert.equal(typeof bundle.pinned, 'string', `${locale} pinned`)
  }
})

test('interpolated strings include their arguments', () => {
  for (const [locale, bundle] of Object.entries(bundles())) {
    assert.match(bundle.filter.some(2, 6), /2/, locale)
    assert.match(bundle.filter.some(2, 6), /6/, locale)
    assert.match(bundle.needsYouCount(3), /3/, locale)
    assert.match(bundle.unavailable.asleep('Old cloud box'), /Old cloud box/, locale)
    assert.match(bundle.unavailable.unreachable('Studio laptop'), /Studio laptop/, locale)
    assert.match(bundle.mainChat('Atlas'), /Atlas/, locale)
  }
})
