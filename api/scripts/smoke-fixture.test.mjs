import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

const smoke = fileURLToPath(new URL('./smoke.mjs', import.meta.url))

async function run(t, options = {}) {
  const calls = []
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, undefined)
    calls.push(req.url)
    const responses = {
      '/api/health': { mode: options.mode ?? 'demo', marketProvider: options.provider ?? 'none', marketFallback: 'none', quoteProvider:'none' },
      '/api/v2/market/cache': { stats: { symbols: 0, bars: 0 } },
      '/api/market/universes': { universes: [{ id: 'NIFTY_50' }] },
      '/api/market/symbols?q=RELIANCE&limit=1': { symbols: [{ ticker: 'RELIANCE' }] },
      '/api/market/series?ticker=RELIANCE&limit=5': { mode: 'demo', provenance: { source: options.source ?? 'DETERMINISTIC_DEMO_V1' }, bars: [1,2,3,4,5] }
    }
    res.writeHead(responses[req.url] ? 200 : 404, {'content-type':'application/json'})
    res.end(JSON.stringify(responses[req.url] ?? {}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => server.close())
  const child = spawn(process.execPath,[smoke,'--fixture-only',`http://127.0.0.1:${server.address().port}`],{env:{MARKET_API_TOKEN:'unit-test-fixture-not-a-credential'},stdio:'ignore'})
  const [code] = await once(child,'exit')
  return {code,calls}
}

test('zero observed bars are valid; smoke only calls agreed read-only fixture routes', async t => {
  const {code,calls} = await run(t)
  assert.equal(code,0)
  assert.deepEqual(calls, ['/api/health','/api/v2/market/cache','/api/market/universes','/api/market/symbols?q=RELIANCE&limit=1',...Array(2).fill('/api/market/series?ticker=RELIANCE&limit=5')])
})
test('refuses live mode or enabled price providers before querying anything else', async t => {
  for (const args of [{mode:'real'},{provider:'example-provider'}]) {
    const {code,calls} = await run(t,args)
    assert.equal(code,1)
    assert.deepEqual(calls,['/api/health'])
  }
})
test('cannot accidentally present observed series as synthetic', async t => {
  const {code} = await run(t,{source:'OBSERVED_EXAMPLE'})
  assert.equal(code,1)
})
