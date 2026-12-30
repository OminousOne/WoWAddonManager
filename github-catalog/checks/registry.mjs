import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedIndex, discoveryNominations, discoveryPath, nomination, parseRepositoryUrl, verifyReview } from '../src/registry.mjs';

const repoUrl = 'https://github.com/FixtureAuthor/AwesomeAddOn';
const review = { id: '81', state: 'reviewed', repoUrl, policy: 'approved', title: 'Fixture Addon',
  author: 'Fixture Author', description: 'Mock', license: 'MIT', directAuthorAssets: true,
  provenance: 'Synthetic fixture', distribution: 'Direct author-published downloads only' };
const upstream = { id: 81, html_url: repoUrl, full_name: 'FixtureAuthor/AwesomeAddOn', archived: false, fork: false, private: false };

test('validates nominations without registering or following any user-supplied URL', () => {
  assert.equal(nomination(`${repoUrl}/`, 'submission').key, 'fixtureauthor/awesomeaddon');
  assert.equal(nomination(repoUrl, 'submission').state, 'pending');
  assert.equal(nomination(repoUrl, 'approved'), null);
  for (const address of [repoUrl + '\n', repoUrl + '/releases', repoUrl + '?x=1', repoUrl + '#about',
    'https://github.com.example.org/x/y', 'https://user@github.com/x/y', 'https://github.com:443/x/y',
    'https://github.com./x/y', 'https://github.com/x/%2E%2E', 'https://github.com/x/..',
    'https://github.com/x/item.git', 'https://github.com/x/item\\another', 'https://github.com/topics/wow-addon']) {
    assert.equal(parseRepositoryUrl(address), null, address);
  }
});

test('topic discovery is bounded and de-duplicates candidates by repo ID, not display name', () => {
  assert.equal(discoveryPath('wow-addon', 1), '/search/repositories?q=topic%3Awow-addon+fork%3Afalse+archived%3Afalse&sort=updated&per_page=30&page=1');
  assert.throws(() => discoveryPath('wow-addon', 6));
  assert.throws(() => discoveryPath('fork:true'));
  assert.throws(() => discoveryNominations({ items: Array(31).fill(upstream) }));
  assert.deepEqual(discoveryNominations({ items: [upstream, upstream, { ...upstream, id: 82, fork: true }] })
    .map(({ id, state }) => ({ id, state })), [{ id: '81', state: 'pending' }]);
});

test('approved identity is pinned and rights-ambiguous additions remain metadata-only', () => {
  const approved = verifyReview(review, upstream);
  assert.equal(approvedIndex([approved]).get('81').repoUrl, repoUrl);
  assert.throws(() => approvedIndex([approved, approved]));
  const other = verifyReview({ ...review, id: '82' }, { ...upstream, id: 82 });
  assert.throws(() => approvedIndex([approved, other]));
  assert.throws(() => verifyReview(review, { ...upstream, id: 90 }));
  assert.throws(() => verifyReview(review, { ...upstream, fork: true }));
  assert.throws(() => verifyReview(review, { ...upstream, private: true }));
  assert.throws(() => verifyReview(review, { ...upstream, archived: true }));
  assert.throws(() => verifyReview({ ...review, policy: 'approved', license: null }, upstream));
  assert.throws(() => verifyReview({ ...review, directAuthorAssets: false }, upstream));
  assert.equal(verifyReview({ ...review, license: null, policy: 'metadata-only' }, upstream).policy, 'metadata-only');
});
