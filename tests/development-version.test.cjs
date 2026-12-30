const assert = require('node:assert/strict');
const version = require('../scripts/development-version.cjs');

const tags = ['v1.9.99', 'v1.10.2', 'development/v1.10.12', 'v2.0.0-rc.1', 'v2.0.0/hotfix'];
assert.equal(version('feat/router', tags), '1.11.0');
for (const type of ['fix', 'cleanup', 'hotfix']) {
  assert.equal(version(`${type}/router`, tags), '1.10.13');
}
assert.equal(version('docs/router', tags), null);
assert.equal(version('fix/router', []), '0.0.1');
