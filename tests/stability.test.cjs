// Load project TypeScript without adding a test runner dependency.
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => {
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText;
  module._compile(source, filename);
};
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const auth = require('../lib/adminAuth.ts');
const { validateArticleInput, validatePublication } = require('../lib/articleValidation.ts');
const { parseEvent, getScores } = require('../lib/sports/scores.ts');
const { authorizeAgentRun } = require('../lib/agentAccess.ts');
const llm = require('../agents/llm.ts');
const { reviewArticle } = require('../agents/SeniorEditorAgent.ts');
const { runScout } = require('../agents/ScoutAgent.ts');
const headlines = require('../lib/headlines.ts');
const { getPublishedArticles, getRepositoryPublications } = require('../lib/articles.ts');
const repositoryArticles = require('../data/published.json').articles;
const originalArticles = require('../data/sample.json').articles;

const req = (cookie, origin) => new Request('https://keyam.test/admin', { headers: { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) } });
const article = { title: 'A verified headline', summary: 'A sourced summary.', category: 'basketball', date: '2026-01-01', status: 'published', sources: ['https://example.com/source'] };

test('signed admin sessions reject tampering, expiry, wrong secret and missing configuration', () => {
  process.env.ADMIN_PASSWORD = 'unit-test-password-not-a-real-secret';
  const cookie = auth.adminCookieHeader().split(';')[0];
  assert.equal(auth.isAdmin(req(cookie)), true);
  assert.equal(auth.isAdmin(req(cookie + 'x')), false);
  assert.equal(auth.isAdmin(req()), false);
  const expiry = String(Math.floor(Date.now() / 1000) - 1);
  const sig = createHmac('sha256', process.env.ADMIN_PASSWORD).update(`keyam-session:${expiry}`).digest('hex');
  assert.equal(auth.isAdmin(req(`keyam-admin=${expiry}.${sig}`)), false);
  process.env.ADMIN_PASSWORD = 'a-different-test-password';
  assert.equal(auth.isAdmin(req(cookie)), false);
  delete process.env.ADMIN_PASSWORD;
  assert.equal(auth.isAdmin(req(cookie)), false);
});

test('administrative origin checks reject cross-origin mutations', () => {
  assert.equal(auth.isTrustedOrigin(req(null, 'https://attacker.test')), false);
  assert.equal(auth.isTrustedOrigin(req(null, 'https://keyam.test')), true);
  const proxied = new Request('https://internal.test/admin', {headers:{host:'keyam.test',origin:'https://keyam.test'}});
  assert.equal(auth.isTrustedOrigin(proxied),true);
  assert.equal(auth.isTrustedOrigin(new Request('https://internal.test/admin', {headers:{host:'keyam.test',origin:'https://attacker.test','x-forwarded-host':'attacker.test'}})),false);
  assert.equal(auth.isTrustedOrigin(req(null,'null')),false);
});

test('article validation rejects arbitrary field updates, impossible/future dates and unsafe links', () => {
  assert.throws(() => validateArticleInput({ ...article, created_at: 'changed' }));
  assert.throws(() => validateArticleInput({ ...article, date: '2026-02-30' }));
  assert.throws(() => validateArticleInput({ ...article, date: '2999-01-01' }));
  assert.throws(() => validateArticleInput({ ...article, sources: ['javascript:alert(1)'] }));
  assert.throws(() => validateArticleInput({ ...article, sources: ['https://user:password@example.com'] }));
  assert.throws(() => validateArticleInput({ summary: ' ' }, true));
  assert.deepEqual(validateArticleInput({ title: ' New headline ' }, true), { title: 'New headline' });
  assert.equal(validateArticleInput(article).status, 'published');
});

test('publication requires a complete article and source URLs', () => {
  assert.throws(() => validatePublication({ ...article, sources: [] }));
  assert.throws(() => validatePublication({ ...article, summary: '' }));
  assert.doesNotThrow(() => validatePublication(article));
});

test('score parser retains unknown scores and rejects invalid events', () => {
  const event = { idEvent: '1', strHomeTeam: 'Home fixture', strAwayTeam: 'Away fixture', dateEvent: '2026-01-01', intHomeScore: null, intAwayScore: '0' };
  assert.deepEqual(parseEvent(event).scores, { home: null, away: 0 });
  assert.deepEqual(parseEvent({ ...event, intHomeScore: 'bad', intAwayScore: -1 }).scores, { home: null, away: null });
  assert.equal(parseEvent({ ...event, strHomeTeam: '' }), null);
  assert.equal(parseEvent(null), null);
});

test('missing score credentials produce no invented results or live claim', async () => {
  delete process.env.THESPORTSDB_API_KEY;
  const result = await getScores();
  assert.equal(result.live, false);
  assert.equal(result.available, false);
  assert.deepEqual(result.results, []);
  assert.equal(result.updatedAt, null);
});

test('score requests deduplicate, cache snapshots and never replay stale scores on failure', async () => {
  process.env.THESPORTSDB_API_KEY = 'test-only';
  const originalFetch = global.fetch;
  const originalNow = Date.now;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return Response.json({ events: [{ idEvent: 'test', idLeague: '4387', strHomeTeam: 'Fixture home', strAwayTeam: 'Fixture away', dateEvent: new Date().toISOString().slice(0, 10), intHomeScore: '0', intAwayScore: null }] });
  };
  try {
    const results = await Promise.all([getScores(), getScores(), getScores()]);
    assert.equal(calls, 1);
    assert.equal(results[0].results.length, 1);
    assert.equal(results[0].live, false);
    assert.ok(results[0].updatedAt);
    await getScores();
    assert.equal(calls, 1);
    Date.now = () => originalNow() + 120_000;
    global.fetch = async () => { throw new Error('provider unavailable'); };
    const failed = await getScores();
    assert.equal(failed.available, false);
    assert.equal(failed.stale, true);
    assert.deepEqual(failed.results, []);
    assert.equal(failed.updatedAt, results[0].updatedAt);
  } finally { global.fetch = originalFetch; Date.now = originalNow; delete process.env.THESPORTSDB_API_KEY; }
});

test('all costly endpoints require authentication before running agents', async () => {
  for (const route of ['agents', 'run-agent', 'injury-report']) {
    const { GET } = require(`../app/api/${route}/route.ts`);
    const response = await GET(new Request(`https://keyam.test/api/${route}`));
    assert.equal(response.status, 401, route);
  }
});

test('AI remains off by default even for an authenticated editor', async () => {
  process.env.ADMIN_PASSWORD = 'test-only';
  delete process.env.KEYAM_ENABLE_AI;
  const response = await authorizeAgentRun(req(auth.adminCookieHeader().split(';')[0]));
  assert.equal(response.status, 503);
  delete process.env.ADMIN_PASSWORD;
});

test('malformed or failed automated reviews never approve content', async () => {
  const originalComplete = llm.completeFor;
  const originalHasKey = llm.hasApiKey;
  const originalSleep = llm.sleep;
  llm.hasApiKey = () => true;
  llm.sleep = async () => {};
  const ctx = { topic: 'Fixture', findings: 'Fixture facts', recap: '', stats: '', article: 'Fixture draft' };
  try {
    for (const raw of ['not json', '{}', '{"verdict":"unexpected"}', '{"verdict":"APPROVED","notes":[123],"correctedArticle":"test"}']) {
      llm.completeFor = async () => raw;
      assert.equal((await reviewArticle(ctx, () => {})).verdict, 'NEEDS_REVIEW');
    }
    llm.completeFor = async () => { throw new Error('provider failed'); };
    assert.equal((await reviewArticle(ctx, () => {})).verdict, 'NEEDS_REVIEW');
    llm.hasApiKey = () => false;
    assert.equal((await reviewArticle(ctx, () => {})).verdict, 'NEEDS_REVIEW');
  } finally { llm.completeFor = originalComplete; llm.hasApiKey = originalHasKey; llm.sleep = originalSleep; }
});

test('source outage stops scouting instead of asking for news from model memory', async () => {
  const original = { complete: llm.completeFor, key: llm.hasApiKey, sleep: llm.sleep, headlines: headlines.getHeadlines };
  let generated = false;
  llm.hasApiKey = () => true;
  llm.sleep = async () => {};
  llm.completeFor = async () => { generated = true; return ''; };
  headlines.getHeadlines = async () => [];
  try {
    await assert.rejects(runScout(() => {}), /No source headlines/);
    assert.equal(generated, false);
  } finally { llm.completeFor = original.complete; llm.hasApiKey = original.key; llm.sleep = original.sleep; headlines.getHeadlines = original.headlines; }
});

test('production preserves editorial publications while excluding original seed examples', async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  process.env.KEYAM_ENABLE_SAMPLE_CONTENT = 'true';
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  try {
    const actual = await getPublishedArticles();
    assert.equal(actual.length, 13);
    assert.equal(new Set(actual.map(a => a.id)).size, 13);
    assert.equal(actual.some(a => a.title === 'Lakers Rally Past Celtics'), false);
    assert.equal(actual.some(a => a.title === 'Rookie Drops 40 in Debut'), false);
    for (const expected of repositoryArticles) {
      const restored = actual.find(a => a.id === expected.id);
      assert.equal(restored.title, expected.title);
      assert.equal(restored.summary, expected.summary);
      assert.equal(restored.date, expected.date);
      assert.deepEqual(restored.sources, expected.sources);
    }
  } finally { process.env.NODE_ENV = previous; delete process.env.KEYAM_ENABLE_SAMPLE_CONTENT; }
});

test('production sensitive rate limiting fails closed without Redis', async () => {
  const { rateLimit } = require('../lib/rateLimit.ts');
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  try { assert.equal((await rateLimit('test-private', 5, 60_000, true)).ok, false); }
  finally { process.env.NODE_ENV = previous; }
});

test('login validates input, sets a usable cookie and throttles repeated attempts', async () => {
  const { POST } = require('../app/api/admin/login/route.ts');
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  process.env.ADMIN_PASSWORD = 'test-login-only';
  const request = (body) => new Request('https://keyam.test/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': 'unit-test-login' }, body });
  try {
    assert.equal((await POST(request('{bad'))).status, 400);
    assert.equal((await POST(request('{"password":123}'))).status, 401);
    const response = await POST(request('{"password":"test-login-only"}'));
    assert.equal(response.status, 200);
    const cookie = response.headers.get('set-cookie');
    assert.ok(cookie.includes('HttpOnly'));
    assert.ok(cookie.includes('SameSite=Strict'));
    assert.equal(auth.isAdmin(req(cookie.split(';')[0])), true);
    await POST(request('{"password":"wrong"}'));
    await POST(request('{"password":"wrong"}'));
    assert.equal((await POST(request('{"password":"wrong"}'))).status, 429);
  } finally { process.env.NODE_ENV = previous; delete process.env.ADMIN_PASSWORD; }
});

test('database failures retain existing editorial notes without serving seed examples', async () => {
  const db = require('../lib/supabase.ts');
  const original = db.supabaseAnon;
  db.supabaseAnon = () => ({ from: () => ({ select: () => ({ eq: () => ({ order: async () => ({ data: null, error: { message: 'fixture database outage' } }) }) }) }) });
  try {
    assert.equal((await getPublishedArticles()).length, 13);
    db.supabaseAnon = () => { throw new Error('fixture malformed configuration'); };
    assert.equal((await getPublishedArticles()).length, 13);
  } finally { db.supabaseAnon = original; }
});


test('recovered notes preserve all originally published copy and attribution', () => {
  for (const restored of getRepositoryPublications()) {
    const index = Number(restored.id.replace('sample-', ''));
    const original = originalArticles[index];
    assert.deepEqual({ title: restored.title, summary: restored.summary, date: restored.date, ai: restored.ai, category: restored.category, sources: restored.sources },
      { title: original.title, summary: original.summary, date: original.date, ai: original.ai, category: original.category, sources: original.sources });
  }
});

test('a successful database result stays authoritative, including intentional unpublishing', async () => {
  const db = require('../lib/supabase.ts');
  const original = db.supabaseAnon;
  let rows = [];
  db.supabaseAnon = () => ({ from: () => ({ select: () => ({ eq: () => ({ order: async () => ({ data: rows, error: null }) }) }) }) });
  try {
    assert.deepEqual(await getPublishedArticles(), []);
    rows = [{ id: 'db-fixture', ...article, ai: false }];
    const actual = await getPublishedArticles();
    assert.equal(actual.length, 1);
    assert.equal(actual[0].id, 'db-fixture');
    assert.equal(actual.some(a => a.id.startsWith('sample-')), false);
  } finally { db.supabaseAnon = original; }
});

test('explicit database-only mode never revives repository notes on an outage', async () => {
  const db = require('../lib/supabase.ts');
  const original = db.supabaseAnon;
  process.env.KEYAM_CONTENT_SOURCE = 'database';
  try {
    db.supabaseAnon = () => null;
    assert.deepEqual(await getPublishedArticles(), []);
    db.supabaseAnon = () => { throw new Error('fixture outage after editorial unpublishing'); };
    assert.deepEqual(await getPublishedArticles(), []);
  } finally { db.supabaseAnon = original; delete process.env.KEYAM_CONTENT_SOURCE; }
});

test('private job controls and scheduled entry reject unauthenticated requests', async () => {
  const jobs = require('../app/api/admin/agent-jobs/route.ts');
  const cron = require('../app/api/cron/agents/route.ts');
  delete process.env.CRON_SECRET;
  assert.equal((await jobs.GET(req())).status, 401);
  assert.equal((await jobs.POST(req())).status, 401);
  assert.equal((await cron.GET(req())).status, 401);
  process.env.CRON_SECRET = 'local-test-secret-with-at-least-32-characters';
  delete process.env.KEYAM_ENABLE_SCHEDULED_AGENTS;
  const request = new Request('https://keyam.test/api/cron/agents', {headers:{authorization:`Bearer ${process.env.CRON_SECRET}`}});
  assert.equal((await cron.GET(request)).status, 503);
  delete process.env.CRON_SECRET;
});

test('draft persistence requires sources and never accepts a publication state', () => {
  const { draftFromContext } = require('../lib/agentJobs.ts');
  const ctx = {topic:'Fixture', findings:'Fixture evidence', category:'basketball', article:'Fixture title\nFixture draft', sources:['https://example.com/story?utm_source=test#part'], publicationStatus:'needs_review'};
  const draft = draftFromContext(ctx);
  assert.equal(draft.status,'draft');
  assert.equal(draft.title,'Fixture title');
  assert.deepEqual(draft.sources,['https://example.com/story']);
  assert.throws(()=>draftFromContext({...ctx, sources:[]}));
  assert.throws(()=>draftFromContext({...ctx, publicationStatus:'published'}));
});

test('tracked jobs persist drafts and usage, deduplicate before AI, and record failures', async()=>{
  const database=require('../lib/supabase.ts');
  const runner=require('../agents/AgentRunner.ts');
  const limits=require('../lib/rateLimit.ts');
  const {runDraftJob}=require('../lib/agentJobs.ts');
  const {recordModelUsage}=require('../agents/usage.ts');
  const originals={db:database.supabaseAdmin,run:runner.runCrew,limit:limits.rateLimit};
  const names=['NEXT_PUBLIC_SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','OPENAI_API_KEY','KEYAM_ENABLE_AI',...['SCOUT','WRITER','STATS','EDITOR','SENIOR_EDITOR'].map(x=>'KEYAM_MODEL_'+x)];
  const env=Object.fromEntries(names.map(n=>[n,process.env[n]]));
  names.forEach(n=>process.env[n]=n==='KEYAM_ENABLE_AI'?'true':n.includes('URL')?'https://fixture.test':'test-only');
  const calls=[]; let claimed=true; let fail=false; let runs=0;
  database.supabaseAdmin=()=>({from:()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:null,error:null})})})}),rpc:async(name,args)=>{
    calls.push({name,args});
    if(name==='claim_agent_job') return {data:{claimed,job:{id:'fixture-id',lease:'fixture-lease',state:'needs_review'}},error:null};
    if(name==='finish_agent_job') return {data:{id:'fixture-id',state:'needs_review',article_id:'00000000-0000-4000-8000-000000000003'},error:null};
    if(name==='decide_agent_publication') return {data:{state:'hold'},error:null};
    return {data:null,error:null};
  }});
  limits.rateLimit=async(key)=>{
    assert.equal(key,`ai:global:daily:${new Date().toISOString().slice(0,10)}`);
    return {ok:true,retryAfter:0};
  };
  runner.runCrew=async()=>{
    runs++;
    if(fail) throw new Error('Fixture provider failure');
    await recordModelUsage({agent:'writer',model:'fixture',inputTokens:12,outputTokens:4,incomplete:false});
    return {topic:'Fixture',findings:'Evidence',article:'Fixture title\nFixture body',category:'soccer',sources:['https://example.com/fixture'],publicationStatus:'needs_review'};
  };
  try {
    assert.equal((await runDraftJob('fixture1')).job.state,'needs_review');
    assert.equal(calls.find(c=>c.name==='finish_agent_job').args.p_draft.status,'draft');
    assert.equal(calls.find(c=>c.name==='record_agent_usage').args.p_usage.outputTokens,4);
    claimed=false;
    assert.equal((await runDraftJob('fixture1')).claimed,false);
    assert.equal(runs,1);
    claimed=true; fail=true;
    await assert.rejects(runDraftJob('fixture2'),/publication audit/);
    assert.ok(calls.some(c=>c.name==='fail_agent_job'));
    assert.equal(calls.filter(c=>c.name==='finish_agent_job').length,1);
  } finally {
    database.supabaseAdmin=originals.db; runner.runCrew=originals.run; limits.rateLimit=originals.limit;
    for(const n of names){ if(env[n]===undefined) delete process.env[n]; else process.env[n]=env[n]; }
  }
});

test('per-run model call and input limits bound tracked generation',async()=>{
  const {withUsageTracking,reserveModelCall}=require('../agents/usage.ts');
  await withUsageTracking(async()=>{},async()=>{
    for(let i=0;i<10;i++) reserveModelCall('fixture','fixture');
    assert.throws(()=>reserveModelCall('fixture','fixture'),/call limit/);
  });
  assert.throws(()=>reserveModelCall('x'.repeat(16001),'fixture'),/input limit/);
});


test('preferred admin password overrides the legacy value for login and signed sessions', async () => {
  const original = { first: process.env.ADMIN_PASSWORD, second: process.env.ADMIN_PASSWORD_2, mode: process.env.NODE_ENV };
  const { POST } = require('../app/api/admin/login/route.ts');
  process.env.NODE_ENV = 'development';
  process.env.ADMIN_PASSWORD = 'legacy-fixture-only';
  process.env.ADMIN_PASSWORD_2 = 'preferred-fixture-only';
  const request = password => new Request('https://keyam.test/api/admin/login', { method: 'POST', headers: {'content-type':'application/json','x-forwarded-for':'preferred-password-test'}, body: JSON.stringify({password}) });
  try {
    assert.equal((await POST(request('legacy-fixture-only'))).status,401);
    const response = await POST(request('preferred-fixture-only'));
    assert.equal(response.status,200);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    assert.equal(auth.isAdmin(req(cookie)),true);
    process.env.ADMIN_PASSWORD = 'another-unused-legacy-value';
    assert.equal(auth.isAdmin(req(cookie)),true);
    delete process.env.ADMIN_PASSWORD_2;
    assert.equal(auth.isAdmin(req(cookie)),false);
    assert.equal(auth.adminPassword(),'another-unused-legacy-value');
  } finally {
    for (const [key,value] of [['ADMIN_PASSWORD',original.first],['ADMIN_PASSWORD_2',original.second],['NODE_ENV',original.mode]]) {
      if(value===undefined) delete process.env[key]; else process.env[key]=value;
    }
  }
});

test('scheduler diagnostics are private, read-only, and do not require enabling the schedule',async()=>{
  const diagnostics=require('../lib/agentDiagnostics.ts');
  const original=diagnostics.agentDiagnostics;
  const originalSecret=process.env.CRON_SECRET;
  const cron=require('../app/api/cron/agents/route.ts');
  const secret='fixture-scheduler-key-with-at-least-32-characters';
  process.env.CRON_SECRET=secret;
  let checks=0;
  diagnostics.agentDiagnostics=async()=>{checks++;return {ok:true,databaseReady:true};};
  try {
    assert.equal((await cron.GET(new Request('https://keyam.test/api/cron/agents?mode=check'))).status,401);
    assert.equal(checks,0);
    const response=await cron.GET(new Request('https://keyam.test/api/cron/agents?mode=check',{headers:{authorization:`Bearer ${secret}`}}));
    assert.equal(response.status,200);
    assert.equal((await response.json()).databaseReady,true);
    assert.equal(checks,1);
    assert.equal((await cron.GET(new Request('https://keyam.test/api/cron/agents?mode=unknown',{headers:{authorization:`Bearer ${secret}`}}))).status,400);
  } finally {diagnostics.agentDiagnostics=original;if(originalSecret===undefined)delete process.env.CRON_SECRET;else process.env.CRON_SECRET=originalSecret;}
});


test('automatic publication requires fresh primary evidence, explicit approval and low risk',()=>{
  const {publicationDecision}=require('../lib/editorialPolicy.ts');
  const evidence={primary:true,relevant:true,url:'https://www.nba.com/news/fixture',text:'Fixture primary evidence.',publishedAt:new Date().toISOString(),checkedAt:new Date().toISOString()};
  const input={topic:'Home team wins basketball game',article:'Home team wins. Fixture match report.',verdict:'APPROVED',research:{primaryVerified:true,evidence:[evidence],reasons:[]},assessment:{decision:'APPROVE',riskTier:1,allClaimsSupported:true,contradictions:false,contentType:'game_result'}};
  assert.equal(publicationDecision(input).decision,'APPROVE');
  for(const changed of [
    {...input,research:{...input.research,primaryVerified:false}},
    {...input,verdict:'NEEDS_REVIEW'},
    {...input,assessment:{...input.assessment,riskTier:3}},
    {...input,assessment:{...input.assessment,contradictions:true}},
    {...input,assessment:{...input.assessment,allClaimsSupported:false}},
    {...input,article:'Player arrested following allegations.'},
    {...input,research:{...input.research,evidence:[{...evidence,checkedAt:'2020-01-01'}]}},
    {...input,research:{...input.research,evidence:[{...evidence,publishedAt:'2020-01-01'}]}},
    {...input,research:{...input.research,evidence:[{...evidence,publishedAt:undefined}]}},
    {...input,assessment:{}},
  ])assert.equal(publicationDecision(changed).decision,'HOLD');
});
test('research rejects untrusted destinations and irrelevant or navigation-only primary pages',()=>{
  const {permittedEvidenceUrl,evidenceFromHtml}=require('../agents/ResearchAgent.ts');
  assert.equal(permittedEvidenceUrl('https://www.nba.com/news/fixture'),true);
  for(const url of ['http://nba.com/news','https://nba.com.attacker.test/news','https://user:pass@nba.com/news','https://127.0.0.1/news','https://nba.com:9000/news','https://mlb.com/news/permission-needed'])assert.equal(permittedEvidenceUrl(url),false);
  assert.equal(evidenceFromHtml('https://nba.com/news','<title>Team news</title><nav>Fixture text</nav>','Lakers win basketball game'),null);
  const html='<h1>Lakers Celtics match result</h1><article>'+('Fixture evidence describing the basketball match. '.repeat(8))+'</article>';
  assert.equal(evidenceFromHtml('https://nba.com/news',html,'Lakers Celtics game result').relevant,true);
  assert.equal(evidenceFromHtml('https://nba.com/news',html,'Arsenal Liverpool game result').relevant,false);
});
test('publisher verifies a real public article marker and never follows a different host',async()=>{
  const {verifyPublishedUrl}=require('../lib/autoPublisher.ts');
  const original=global.fetch;let calls=0;
  const id='00000000-0000-4000-8000-000000000001';
  global.fetch=async()=>{calls++;return new Response(`<article data-article-id="${id}">Fixture</article>`);};
  try{
    assert.equal(await verifyPublishedUrl('https://attacker.test/news/'+id,id),false);
    assert.equal(calls,0);
    assert.equal(await verifyPublishedUrl('https://keyamsports-new.vercel.app/news/fixture-'+id,id),true);
    assert.equal(calls,1);
  }finally{global.fetch=original;}
});
test('pause prevents autonomous generation without changing the job queue',async()=>{
  const original=process.env.PAUSE_PUBLISHING;process.env.PAUSE_PUBLISHING='true';
  try{assert.equal((await require('../lib/agentJobs.ts').runDraftJob('paused-fixture')).paused,true);}
  finally{if(original===undefined)delete process.env.PAUSE_PUBLISHING;else process.env.PAUSE_PUBLISHING=original;}
});

test('discovery identities remove tracking and slot keys preserve 15/30-minute boundaries',()=>{
  const {discoveryRecord,editorialSlotKey}=require('../lib/editorialCycle.ts');
  const fixture={sport:'NBA',headline:'Local fixture result',description:'Fixture only',link:'https://www.espn.com/story/123?utm_source=test#part',published:new Date().toISOString()};
  const a=discoveryRecord(fixture), b=discoveryRecord({...fixture,link:'https://espn.com/story/123'});
  assert.equal(a.sourceKey,b.sourceKey);assert.equal(a.storyKey,b.storyKey);
  assert.equal(editorialSlotKey(new Date('2026-11-22T12:29:59Z'),30),'cycle:2026-11-22:12:00');
  assert.equal(editorialSlotKey(new Date('2026-11-22T12:30:00Z'),30),'cycle:2026-11-22:12:30');
  assert.equal(editorialSlotKey(new Date('2026-11-22T12:29:59Z'),15),'cycle:2026-11-22:12:15');
  assert.throws(()=>discoveryRecord({...fixture,link:'https://attacker.test/story'}));
});
test('a queued cycle persists discovery first, uses a stable event job and defers exhausted budgets',async()=>{
  const db=require('../lib/supabase.ts'), feeds=require('../lib/headlines.ts'), jobs=require('../lib/agentJobs.ts');
  const {runEditorialCycle}=require('../lib/editorialCycle.ts');
  const research=require('../agents/ResearchAgent.ts');
  const saved={db:db.supabaseAdmin,batch:feeds.getHeadlineBatch,job:jobs.runDraftJob,research:research.researchStory};
  research.researchStory=async()=>({primaryVerified:true,evidence:[],reasons:[]});
  const fixture={sport:'NBA',headline:'Local queued story',description:'Fixture only',link:'https://espn.com/story/fixture',published:new Date().toISOString()};
  const calls=[];let limited=false,blocked=false,failIngest=false;
  db.supabaseAdmin=()=>({rpc:async(name,args)=>{
    calls.push({name,args});
    if(name==='claim_editorial_cycle')return {data:blocked?{claimed:false,reason:'ACTIVE_RUN'}:{claimed:true,cycle:{lease:'cycle-lease'}},error:null};
    if(name==='ingest_editorial_events')return failIngest?{error:{message:'fixture transaction failed'}}:{data:1,error:null};
    if(name==='claim_editorial_event')return {data:{id:'00000000-0000-4000-8000-000000000004',lease:'event-lease',headlines:[fixture]},error:null};
    return {data:null,error:null};
  }});
  feeds.getHeadlineBatch=async()=>({headlines:[fixture],feeds:[{id:'espn:nba',available:true,accepted:1,error:null}]});
  jobs.runDraftJob=async(key,emit,opts)=>{
    assert.equal(key,'event:00000000-0000-4000-8000-000000000004');
    assert.deepEqual(opts.headlines,[fixture]);
    assert.ok(calls.some(c=>c.name==='ingest_editorial_events'));
    return limited?{limited:true,job:null}:{publication:{state:'hold'},job:{id:'fixture-job'}};
  };
  try{
    assert.equal((await runEditorialCycle('fixture-cycle')).held,1);
    assert.equal(calls.find(c=>c.name==='finish_editorial_event').args.p_outcome,'held');
    calls.length=0;limited=true;
    assert.equal((await runEditorialCycle('fixture-budget')).budgetLimited,true);
    assert.equal(calls.find(c=>c.name==='finish_editorial_event').args.p_outcome,'budget');
    calls.length=0;blocked=true;
    assert.equal((await runEditorialCycle('fixture-overlap')).skipped,'ACTIVE_RUN');
    assert.equal(calls.length,1);
    calls.length=0;blocked=false;failIngest=true;
    assert.equal((await runEditorialCycle('fixture-failure')).failed,1);
    assert.equal(calls.some(c=>c.name==='claim_editorial_event'),false);
    assert.equal(calls.find(c=>c.name==='finish_editorial_cycle').args.p_failed,true);
  }finally{db.supabaseAdmin=saved.db;feeds.getHeadlineBatch=saved.batch;jobs.runDraftJob=saved.job;research.researchStory=saved.research;}
});
test('feed failure is distinct from an empty successful feed',async()=>{
  const {getHeadlineBatch}=require('../lib/headlines.ts');const original=global.fetch;
  try{
    global.fetch=async()=>Response.json({articles:[]});
    const empty=await getHeadlineBatch('NBA');assert.equal(empty.feeds[0].available,true);assert.equal(empty.headlines.length,0);
    global.fetch=async()=>Response.json({}, {status:503});
    const failed=await getHeadlineBatch('NBA');assert.equal(failed.feeds[0].available,false);assert.equal(failed.feeds[0].error,'UPSTREAM_HTTP_503');
  }finally{global.fetch=original;}
});

test('article presentation removes only duplicate URL footers and preserves source evidence', () => {
  const { articlePresentation } = require('../lib/articlePresentation.ts');
  const url = 'https://www.espn.com/nfl/story/_/id/123/test';
  assert.deepEqual(articlePresentation(`Article body.\nSources: - ${url}`, [url, url]), {body:'Article body.',sources:[url]});
  assert.equal(articlePresentation(`Article body.\nFuentes:\n- ${url}`, [url]).body, 'Article body.');
  const prose = `Body.\nSources: Reporting remains disputed. ${url}`;
  assert.equal(articlePresentation(prose, [url]).body, prose);
  const unknown = 'Body.\nSources: https://example.com/another';
  assert.equal(articlePresentation(unknown, [url]).body, unknown);
  assert.equal(articlePresentation(`Body with inline reference ${url}`, [url]).body, `Body with inline reference ${url}`);
});

test('Admin Agent cannot override missing evidence or an unapproved Senior Editor review', () => {
  const { reviewForPublication, superviseOperations } = require('../agents/AdminAgent.ts');
  const ctx={topic:'Official update',article:'Routine team update.',verdict:'APPROVED',assessment:{decision:'APPROVE',riskTier:1,allClaimsSupported:true,contradictions:false,contentType:'official_team_update'}};
  const held=reviewForPublication(ctx);
  assert.equal(held.decision.decision,'HOLD');
  assert.ok(held.decision.reasons.includes('Fresh primary evidence not verified.'));
  const now=new Date().toISOString();const research={primaryVerified:true,evidence:[{url:'https://nba.com/news/fixture',primary:true,relevant:true,publishedAt:now,checkedAt:now,text:'Fixture only.'}],reasons:[]};
  assert.equal(reviewForPublication({...ctx,research}).decision.decision,'APPROVE');
  assert.equal(reviewForPublication({...ctx,research,verdict:'NEEDS_REVIEW'}).decision.decision,'HOLD');
  assert.equal(reviewForPublication({...ctx,research,topic:'Unconfirmed arrest'}).decision.decision,'HOLD');
  const monitor={ready:true,storageReady:true,queueReady:true,paused:false,scheduled:true,jobs:[]};
  assert.equal(superviseOperations(monitor).status,'unverified');
  assert.equal(superviseOperations({...monitor,paused:true}).status,'attention');
  assert.equal(superviseOperations({...monitor,jobs:[{state:'failed'}]}).status,'attention');
  assert.equal(superviseOperations({...monitor,jobs:[{state:'needs_review'}]}).status,'observed');
});

test('Admin cycle executes the newsroom and checks storage without bypassing pause or holds', async () => {
  const jobs=require('../lib/agentJobs.ts'),db=require('../lib/supabase.ts'),publisher=require('../lib/autoPublisher.ts'),cycles=require('../lib/editorialCycle.ts');
  const originals={ready:jobs.agentReadiness,db:db.supabaseAdmin,reconcile:publisher.reconcilePendingPublication,cycle:cycles.runEditorialCycle,pause:process.env.PAUSE_PUBLISHING,env:process.env.VERCEL_ENV};
  const {runAdminCycle}=require('../lib/adminCycle.ts');let calls=[];
  try {
    process.env.VERCEL_ENV='production';delete process.env.PAUSE_PUBLISHING;
    jobs.agentReadiness=()=>({ready:true,scheduled:true});
    db.supabaseAdmin=()=>({rpc:async()=>{calls.push('storage');return {data:{events:{held:1}},error:null}}});
    publisher.reconcilePendingPublication=async()=>{calls.push('reconcile');return null};
    cycles.runEditorialCycle=async()=>{calls.push('cycle');return {published:0,held:1,failed:0,error:null}};
    const result=await runAdminCycle();assert.equal(result.held,1);assert.equal(result.published,0);assert.equal(result.admin.status,'checked');
    assert.deepEqual(calls,['storage','reconcile','cycle','storage']);
    calls=[];process.env.PAUSE_PUBLISHING='true';assert.equal((await runAdminCycle()).paused,true);assert.deepEqual(calls,[]);
    delete process.env.PAUSE_PUBLISHING;
    db.supabaseAdmin=()=>({rpc:async()=>({data:null,error:{message:'fixture'}})});
    await assert.rejects(runAdminCycle(),/ADMIN_QUEUE_UNAVAILABLE/);assert.deepEqual(calls,[]);
  } finally {
    jobs.agentReadiness=originals.ready;db.supabaseAdmin=originals.db;publisher.reconcilePendingPublication=originals.reconcile;cycles.runEditorialCycle=originals.cycle;
    for(const [k,v] of [['PAUSE_PUBLISHING',originals.pause],['VERCEL_ENV',originals.env]]){if(v===undefined)delete process.env[k];else process.env[k]=v;}
  }
});

test('research retains a fourth official source and follows allowed relative/protocol-relative links', async () => {
  const {researchStory}=require('../agents/ResearchAgent.ts');const previous=global.fetch;
  const date=new Date().toISOString();const text='Alpha Bravo won the fixture. '.repeat(12);
  const article=`<h1>Alpha Bravo result</h1><meta property="article:published_time" content="${date}"><article>${text}</article>`;
  let visited=[];
  global.fetch=async url=>{visited.push(String(url));return new Response(String(url).includes('nba.com')?article:article+'<a href="//www.nba.com/news/alpha-bravo-result">Official account</a>',{headers:{'content-type':'text/html'}})};
  try {
    const result=await researchStory(['https://espn.com/story/a','https://reuters.com/story/b','https://apnews.com/story/c'],'Alpha Bravo result');
    assert.equal(result.primaryVerified,true);
    assert.ok(result.evidence.some(e=>e.primary));assert.equal(result.evidence.length,3);
    assert.ok(visited.includes('https://www.nba.com/news/alpha-bravo-result'));
  }finally{global.fetch=previous;}
});

test('research accepts actual typed structured article text, not navigation or unrelated JSON dates', () => {
  const {evidenceFromHtml}=require('../agents/ResearchAgent.ts');
  const date=new Date().toISOString();
  const data={'@type':'NewsArticle',headline:'Alpha Bravo official result',datePublished:date,articleBody:'Alpha Bravo fixture verified text. '.repeat(8)};
  const html=`<script type="application/ld+json">${JSON.stringify(data)}</script>`;
  const evidence=evidenceFromHtml('https://nba.com/news/fixture',html,'Alpha Bravo result');
  assert.equal(evidence.primary,true);assert.equal(evidence.relevant,true);assert.equal(evidence.publishedAt,date);
  assert.equal(evidenceFromHtml('https://nba.com/news/fixture','<h1>Alpha Bravo result</h1><script type="application/ld+json">{"@type":"WebSite","datePublished":"2026-01-01"}</script>','Alpha Bravo result'),null);
});

test('NBA research discovers the official team statement even without an outbound ESPN link', async () => {
  const {researchStory}=require('../agents/ResearchAgent.ts'); const original=global.fetch;
  const report='https://www.espn.com/nba/story/fixture';
  const index='https://www.nba.com/kings/news';
  const story='https://www.nba.com/kings/news/doug-christie-relieved-as-kings-head-coach';
  const heading='Doug Christie Relieved as Kings Head Coach';
  const pages=new Map([[report,'<h1>'+heading+'</h1><article>'+('Secondary report only. '.repeat(10))+'</article>'],[index,'<a href="https://nba.com.untrusted.example/kings/news/doug-christie-relieved-as-kings-head-coach">Wrong domain</a><a href="/kings/news/doug-christie-relieved-as-kings-head-coach">Official statement</a>']]);
  let date=new Date().toISOString(); const calls=[];
  global.fetch=async input=>{const url=String(input);calls.push(url);
    const data=url===story?'<h1>'+heading+'</h1><script type="application/ld+json">'+JSON.stringify({'@type':'NewsArticle',headline:heading,datePublished:date,articleBody:'The official team report describes the coaching change in detail. '.repeat(8)})+'</script>':pages.get(url);
    return new Response(data || '',{status:data?200:404,headers:{'content-type':'text/html'}});};
  try {
    const result=await researchStory([report],'Inside the Kings firing of Doug Christie','NBA');
    assert.equal(result.primaryVerified,true); assert.equal(result.evidence[0].url,story); assert.ok(calls.includes(index));
    assert.ok(!calls.some(url=>url.includes('untrusted.example')));
    date='2020-01-01T00:00:00.000Z';
    assert.equal((await researchStory([report],'Inside the Kings firing of Doug Christie','NBA')).primaryVerified,false);
    calls.length=0; await researchStory([report],'Inside the Kings firing of Doug Christie','NFL');
    assert.deepEqual(calls,[report]);
  } finally { global.fetch=original; }
});

test('bounded bodies enforce actual streamed bytes even without Content-Length', async () => {
  const {readBoundedText}=require('../lib/requestBody.ts');
  assert.equal(await readBoundedText(new Request('https://keyam.test',{method:'POST',body:'{}'}),2),'{}');
  await assert.rejects(readBoundedText(new Request('https://keyam.test',{method:'POST',body:'ááá'}),4),/too large/);
  const stream=new ReadableStream({start(c){c.enqueue(new Uint8Array(3));c.enqueue(new Uint8Array(3));c.close()}});
  await assert.rejects(readBoundedText(new Request('https://keyam.test',{method:'POST',body:stream,duplex:'half'}),4),/too large/);
});

test('forged IPs cannot avoid the global administrative login ceiling', async () => {
  const limiter=require('../lib/rateLimit.ts');const original=limiter.rateLimit;let calls=[];
  limiter.rateLimit=async key=>{calls.push(key);return {ok:false,retryAfter:60}};
  try {
    const login=require('../app/api/admin/login/route.ts');
    for(const ip of ['1.1.1.1','2.2.2.2'])assert.equal((await login.POST(new Request('https://keyam.test/api/admin/login',{method:'POST',headers:{'x-forwarded-for':ip},body:'{}'}))).status,429);
    assert.deepEqual(calls,['admin-login:global','admin-login:global']);
  }finally{limiter.rateLimit=original;}
});

test('queued evidence failure inspects at most three events and never spends model quota', async () => {
  const db=require('../lib/supabase.ts'),feeds=require('../lib/headlines.ts'),jobs=require('../lib/agentJobs.ts'),research=require('../agents/ResearchAgent.ts');
  const old={db:db.supabaseAdmin,feed:feeds.getHeadlineBatch,job:jobs.runDraftJob,research:research.researchStory};let finished=0,generated=0;
  const headline={sport:'NBA',headline:'Alpha Bravo fixture',description:'Fixture',link:'https://espn.com/story/test',published:new Date().toISOString()};
  db.supabaseAdmin=()=>({rpc:async name=>({error:null,data:name==='claim_editorial_cycle'?{claimed:true,cycle:{lease:'fixture'}}:name==='claim_editorial_event'?{id:'event-'+finished,lease:'fixture',headlines:[headline]}:name==='finish_editorial_event'?(finished++,null):null})});
  feeds.getHeadlineBatch=async()=>({headlines:[],feeds:[{available:true}]});research.researchStory=async()=>({primaryVerified:false,evidence:[],reasons:['Fixture missing evidence']});jobs.runDraftJob=async()=>{generated++;throw Error('Must not run')};
  try {const r=await require('../lib/editorialCycle.ts').runEditorialCycle('fixture-preflight');assert.equal(r.held,3);assert.equal(finished,3);assert.equal(generated,0);}
  finally{db.supabaseAdmin=old.db;feeds.getHeadlineBatch=old.feed;jobs.runDraftJob=old.job;research.researchStory=old.research;}
});

test('research never borrows a fresh structured date from a different recommended article', () => {
  const {evidenceFromHtml}=require('../agents/ResearchAgent.ts');
  const html=`<h1>Alpha Bravo official result</h1><main>${'Alpha Bravo verified fixture text. '.repeat(8)}</main><script type="application/ld+json">${JSON.stringify({'@type':'NewsArticle',headline:'Different unrelated story',datePublished:new Date().toISOString(),articleBody:'Unrelated content'})}</script>`;
  assert.equal(evidenceFromHtml('https://nba.com/news/fixture',html,'Alpha Bravo result').publishedAt,undefined);
});

test('a delayed schedule delivery uses its original slot instead of creating a new cycle', () => {
  const { editorialDeliveryKey } = require('../lib/editorialCycle.ts');
  const time = '2026-12-04T12:00:00.000Z';
  const headers = new Headers({'ce-vssschedulename':'editorial-daily','ce-vssscheduledat':time});
  assert.equal(editorialDeliveryKey(headers, new Date('2026-12-04T12:05Z')), 'cycle:2026-12-04:12:00');
  assert.equal(editorialDeliveryKey(headers, new Date('2026-12-04T13:02Z')), 'cycle:2026-12-04:12:00');
  assert.equal(editorialDeliveryKey(headers, new Date('2026-12-04T11:59Z')), undefined);
  headers.set('ce-vssscheduledat','invalid');
  assert.equal(editorialDeliveryKey(headers, new Date('2026-12-04T13:02Z')), undefined);
  assert.equal(editorialDeliveryKey(new Headers()), undefined);
});

test('a stale candidate does not block fresh evidence; unfinished publication is retryable and visible', async () => {
  const db = require('../lib/supabase.ts'), feeds = require('../lib/headlines.ts');
  const jobs = require('../lib/agentJobs.ts'), research = require('../agents/ResearchAgent.ts');
  const original = [db.supabaseAdmin, feeds.getHeadlineBatch, jobs.runDraftJob, research.researchStory];
  const {runEditorialCycle} = require('../lib/editorialCycle.ts');
  const headline = {sport:'NBA',headline:'Fixture result',description:'Fixture',link:'https://espn.com/story/fixture',published:new Date().toISOString()};
  const old = {...headline,published:'2020-01-01T12:00:00.000Z'};
  const events = [{id:'stale',lease:'fixture',headlines:[old]}, {id:'fresh',lease:'fixture',headlines:[headline]}];
  const finished = [];
  let cycle, generations = 0;
  db.supabaseAdmin = () => ({rpc: async (name,args) => {
    if(name==='claim_editorial_cycle') return {data:{claimed:true,cycle:{lease:'fixture'}}};
    if(name==='claim_editorial_event') return {data:events.shift() ?? null};
    if(name==='finish_editorial_event') finished.push(args);
    if(name==='finish_editorial_cycle') cycle=args;
    return {data:0};
  }});
  feeds.getHeadlineBatch = async () => ({headlines:[],feeds:[{available:true}]});
  research.researchStory = async () => ({primaryVerified:true,evidence:[],reasons:[]});
  jobs.runDraftJob = async (key) => {
    assert.equal(key,'event:fresh');
    generations++;
    return {claimed:true,publication:{state:'pending'},job:{id:'fixture-job',state:'needs_review'}};
  };
  try {
    const result=await runEditorialCycle('fixture-stale-and-pending');
    assert.equal(generations,1);
    assert.equal(result.held,1);
    assert.equal(result.published,0);
    assert.equal(result.failed,1);
    assert.equal(result.error,'PUBLICATION_NOT_VERIFIED');
    assert.deepEqual(finished.map(x=>[x.p_id,x.p_outcome,x.p_reason]),[
      ['stale','held','EVENT_EVIDENCE_EXPIRED'], ['fresh','failed','PUBLICATION_NOT_VERIFIED'],
    ]);
    assert.equal(cycle.p_failed,true);
  } finally {
    [db.supabaseAdmin, feeds.getHeadlineBatch, jobs.runDraftJob, research.researchStory]=original;
  }
});

test('explicit editorial holds are hidden publicly and blocked on publication without rejecting ordinary prose', async () => {
  const {hasEditorialHold}=require('../lib/editorialHold.ts');
  const {validatePublication}=require('../lib/articleValidation.ts');
  const db=require('../lib/supabase.ts');
  const {getPublishedArticles}=require('../lib/articles.ts');
  const clear={id:'clear',category:'baseball',title:'Pitchers Hold the Lead',summary:'In the ninth they held the lead. The inline reference [HOLD: example] is quoted here.',date:'2026-01-01',status:'published',sources:['https://example.com/news']};
  const held={...clear,id:'held',summary:'Headline\r\n\r\n[HOLD: missing primary evidence.]'};
  assert.equal(hasEditorialHold(clear.title,clear.summary),false);
  assert.equal(hasEditorialHold(held.title,held.summary),true);
  assert.equal(hasEditorialHold('', '> **[hold]**'),true);
  assert.equal(hasEditorialHold('', '[HOLDING: unrelated]'),false);
  assert.doesNotThrow(()=>validatePublication(clear));
  assert.doesNotThrow(()=>validatePublication({...held,status:'draft'}));
  assert.throws(()=>validatePublication(held),/editorial HOLD/);
  const original=db.supabaseAnon;
  db.supabaseAnon=()=>({from:()=>({select:()=>({eq:()=>({order:async()=>({data:[held,clear],error:null})})})})});
  try { assert.deepEqual((await getPublishedArticles()).map(x=>x.id),['clear']); }
  finally {db.supabaseAnon=original;}
});
