const test = require('node:test');
const assert = require('node:assert/strict');
const { cardPage, catalogueCardPipeline, readCatalogueCards } = require('../utils/catalogueCards');
const Product = require('../models/Product');

test('deep links request only their slice, before variant projection and review lookup', () => {
  const page = cardPage({ view: 'cards', brand: 'Coitonic', limit: '12', page: '8' });
  assert.equal(page.offset, 84);
  const stages = catalogueCardPipeline(page);
  assert.deepEqual(Object.keys(stages[1].$project), ['cardRank']);
  const rows = stages[2].$facet.keys;
  const at = rows.findIndex(stage => stage.$skip);
  assert.deepEqual(rows[at - 1], {$limit: 97});
  assert.deepEqual(rows[at], {$skip: 84});
  assert.equal(at, rows.length - 1);
  assert.deepEqual(stages[3].$set.selected, { $slice: ['$keys._id', 12] });
  const hydration = stages[4].$lookup;
  assert.equal(hydration.localField, 'selected');
  assert.deepEqual(hydration.pipeline[0].$match, page.match);
  assert.equal(hydration.pipeline[1].$project['variantPrices.customerUnitAmount'], 1);
  assert.ok(hydration.pipeline[2].$lookup);
  assert.ok(!catalogueCardPipeline(cardPage({}))[2].$facet.keys.some(stage => stage.$skip));
});

test('simultaneous identical cards reads share work without caching results or errors', async t => {
  const match = { limit: '2', brand: 'Alpha' };
  const a = '0'.repeat(24), b = '1'.repeat(24), c = '2'.repeat(24);
  const card = (_id, price) => ({ _id, price, summary: [] });
  let reads = 0;
  t.mock.method(Product, 'aggregate', () => ({ collation: async () => {
    const n = ++reads;
    if (n === 4) throw Error('retry');
    return [{ totals: [{ count: 3 }], keys: [a, b, c].map(_id => ({ _id, cardRank: 3 })),
      rows: [card(b, 100), card(a, n * 100)] }];
  } }));
  const [first, shared] = await Promise.all([
    readCatalogueCards(match), readCatalogueCards({ ...match }), readCatalogueCards({ ...match, brand: 'Beta' }),
  ]);
  assert.equal(reads, 2);
  assert.deepEqual(first, shared);
  assert.deepEqual(first.products.map(p => p.id), [a, b]);
  assert.equal(first.nextCursor, '3.' + b);
  assert.equal((await readCatalogueCards(match)).products[0].price, 300);
  await assert.rejects(readCatalogueCards(match), /retry/);
  assert.equal((await readCatalogueCards(match)).products[0].price, 500);
});

test('reject invalid pages and ambiguous pagination', () => {
  for (const page of [[], {}, '0', '-3', '1e3', '10001', '2.0', '01']) {
    assert.throws(() => cardPage({ page }), { status: 400 });
  }
  for (const extra of [{ placement:'home' }, { after: '1.' + 'a'.repeat(24) }]) {
    assert.throws(() => cardPage({ page:'2', ...extra }), { status: 400 });
  }
});
