'use strict';
const assert = require('node:assert/strict');
const { createPublicKey, verify } = require('node:crypto');

async function verifyIdentity() {
  const issuer = 'https://token.actions.githubusercontent.com';
  const repository = 'Lionoflondon/Circum-';
  const ref = 'refs/heads/staging/circum-wif-identity-check';
  const scope = process.argv[2];
  const expected = new Set(['deploy_admin', 'deploy_sender_web', 'deploy_functions',
    'deploy_firestore_rules', 'release_public_website', 'rc1_deploy']);
  assert(expected.has(scope));
  const audience = 'urn:circum:staging:identity-check:' + scope;
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', audience);
  const response = await fetch(url, {redirect:'error', headers:{
    Authorization:'Bearer ' + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  }});
  assert(response.ok, 'GitHub identity request failed');
  const {value} = await response.json();
  const parts = value.split('.');
  assert.equal(parts.length, 3);
  const decode = part => JSON.parse(Buffer.from(part, 'base64url'));
  const header = decode(parts[0]);
  assert.equal(header.alg, 'RS256');
  const keyResponse = await fetch(issuer + '/.well-known/jwks', {redirect:'error'});
  assert(keyResponse.ok, 'GitHub signing keys unavailable');
  const {keys} = await keyResponse.json();
  const key = keys.find(k => k.kid === header.kid && k.kty === 'RSA');
  assert(key, 'Unknown signing key');
  assert(verify('RSA-SHA256', Buffer.from(parts[0]+'.'+parts[1]),
    createPublicKey({key, format:'jwk'}), Buffer.from(parts[2], 'base64url')), 'Signature invalid');
  const claims = decode(parts[1]);
  const required = {iss:issuer, aud:audience, repository, repository_id:'917561377',
    repository_owner_id:'195276291', ref, event_name:'workflow_dispatch',
    workflow_ref:repository+'/.github/workflows/'+scope+'.yml@'+ref,
    workflow_sha:process.env.GITHUB_SHA, sha:process.env.GITHUB_SHA,
    sub:'repo:'+repository+':ref:'+ref};
  for (const [name, expectedValue] of Object.entries(required)) {
    assert(claims[name] === expectedValue, 'Unexpected claim: '+name);
  }
  const now = Math.floor(Date.now()/1000);
  assert(claims.nbf <= now+30 && claims.iat <= now+30 && claims.exp > now, 'Token time invalid');
  console.log('Verified GitHub staging identity for '+scope+' at '+process.env.GITHUB_SHA);
}

verifyIdentity().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
