const test = require('node:test');
const assert = require('node:assert/strict');
const { cardPage, catalogueCardPipeline } = require('../utils/catalogueCards');

test('deep links request only their slice, before variant projection and review lookup', () => {
  const page = cardPage({ view: 'cards', brand: 'Coitonic', limit: '12', page: '8' });
  assert.equal(page.offset, 84);
  const rows = catalogueCardPipeline(page)[1].$facet.rows;
  const at = rows.findIndex(stage => stage.$skip);
  assert.deepEqual(rows[at - 1], {$limit: 97});
  assert.deepEqual(rows[at], {$skip: 84});
  assert.ok(rows[at + 1].$project);
  assert.ok(rows[at + 2].$lookup);
  assert.ok(!catalogueCardPipeline(cardPage({}))[1].$facet.rows.some(stage => stage.$skip));
});

test('reject invalid pages and ambiguous pagination', () => {
  for (const page of [[], {}, '0', '-3', '1e3', '10001', '2.0', '01']) {
    assert.throws(() => cardPage({ page }), { status: 400 });
  }
  for (const extra of [{ placement:'home' }, { after: '1.' + 'a'.repeat(24) }]) {
    assert.throws(() => cardPage({ page:'2', ...extra }), { status: 400 });
  }
});
