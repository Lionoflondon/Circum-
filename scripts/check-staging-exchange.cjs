'use strict';
const assert = require('node:assert/strict');
const project = 'circum-wif-staging-20261212';
const audience = '//iam.googleapis.com/projects/237224384562/locations/global/workloadIdentityPools/circum-github/providers/github';
const workflows = ['deploy_admin','deploy_functions','deploy_firestore_rules','deploy_sender_web','release_public_website'];
const email = workflow => 'gh-' + workflow.replaceAll('_','-') + '@' + project + '.iam.gserviceaccount.com';
async function main() {
  const workflow = process.argv[2];
  assert(workflows.includes(workflow));
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience',audience);
  const oidc = await fetch(url,{redirect:'error',headers:{Authorization:'Bearer '+process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}});
  assert(oidc.ok,'OIDC issuance failed');
  const {value} = await oidc.json();
  const exchange = await fetch('https://sts.googleapis.com/v1/token',{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({audience,
      grantType:'urn:ietf:params:oauth:grant-type:token-exchange',requestedTokenType:'urn:ietf:params:oauth:token-type:access_token',
      subjectTokenType:'urn:ietf:params:oauth:token-type:jwt',subjectToken:value,scope:'https://www.googleapis.com/auth/cloud-platform'})});
  assert(exchange.ok,'Staging STS exchange HTTP '+exchange.status);
  const {access_token} = await exchange.json();
  const mint = target => fetch('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/'+email(target)+':generateAccessToken',
    {method:'POST',redirect:'error',headers:{Authorization:'Bearer '+access_token,'Content-Type':'application/json'},
      body:JSON.stringify({scope:['https://www.googleapis.com/auth/cloud-platform'],lifetime:'300s'})});
  const own = await mint(workflow);
  if (!own.ok) {
    const failure=(await own.json()).error || {};
    const detail=(failure.details||[]).find(d=>d.reason)||{};
    const reason=/^[A-Z_]+$/.test(detail.reason)?detail.reason:'UNSPECIFIED';
    const permission=/^[a-zA-Z.]+$/.test(detail.metadata?.permission)?detail.metadata.permission:'unspecified';
    throw Error('Own staging identity HTTP '+own.status+' '+reason+' '+permission);
  }
  const {accessToken} = await own.json();
  assert(accessToken);
  for(const other of workflows.filter(w=>w!==workflow)) {
    const denied=await mint(other);
    assert.equal(denied.status,403,'Cross-identity impersonation must be denied');
  }
  const result=await fetch('https://cloudresourcemanager.googleapis.com/v1/projects/'+project+':testIamPermissions',
    {method:'POST',redirect:'error',headers:{Authorization:'Bearer '+accessToken,'Content-Type':'application/json'},
      body:JSON.stringify({permissions:['resourcemanager.projects.setIamPolicy','cloudfunctions.functions.create','run.services.create','firebasehosting.sites.create']})});
  assert(result.ok,'Permission check HTTP '+result.status);
  assert.equal(((await result.json()).permissions||[]).length,0,'Unexpected project mutation permission');
  console.log('Staging exchange and own identity passed; four cross-identity attempts denied; tested mutation permissions absent.');
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
