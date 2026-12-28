import test from 'ava'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import { getConfig } from '../../config.ts'
import type { AetheriumConfig } from '../../../types.ts'
import { crwConfigured, fetchHtmlViaCrw } from '../crw.ts'
import { crwNote, fetchSearchPage, looksBlocked } from '../http.ts'

const noSignal = new AbortController().signal

const REAL_HTML = '<html><div data-asin="B000145704">real results</div></html>'
const CHALLENGE_HTML = '<html><title>Just a moment...</title></html>'
const CREW_HTML = '<html><div data-asin="B000145704">rendered results</div></html>'

function testConfig(
    overrides: {
        scraper?: { crw?: Partial<AetheriumConfig['scraper']['crw']> }
        music?: Partial<AetheriumConfig['music']>
    } = {},
): AetheriumConfig {
    const base = getConfig()
    return {
        ...base,
        scraper: {
            ...base.scraper,
            crw: { ...base.scraper.crw, ...(overrides.scraper?.crw ?? {}) },
        },
        music: { ...base.music, ...(overrides.music ?? {}) },
    }
}

// ---------------------------------------------------------------------------
// looksBlocked
// ---------------------------------------------------------------------------

test('looksBlocked: 403/503 are blocked regardless of body', (t) => {
    t.true(looksBlocked(403, '<html>anything</html>'))
    t.true(looksBlocked(503, '<html>anything</html>'))
    t.false(looksBlocked(200, '<html>anything</html>'))
    t.false(looksBlocked(404, '<html>not found</html>'))
})

test('looksBlocked: challenge markers are detected', (t) => {
    t.true(looksBlocked(200, '<html>Just a moment...</html>'))
    t.true(looksBlocked(200, '<html>Client Challenge</html>'))
    t.true(looksBlocked(200, '<html>var _fs-ch-1T1wmsGaOgGaSxcX</html>'))
    t.true(looksBlocked(200, '<html>Attention Required</html>'))
    t.true(looksBlocked(200, '<html>cf-browser-verification</html>'))
    t.true(looksBlocked(200, '<html>Sorry! Something went wrong!</html>'))
    t.true(looksBlocked(200, '<html><meta http-equiv="refresh" content="5; URL=/s?bm-verify=AAQ"></html>'))
    t.true(looksBlocked(200, '<html><script>triggerInterstitialChallenge()</script></html>'))
})

test('looksBlocked: a real results page is not blocked', (t) => {
    t.false(looksBlocked(200, REAL_HTML))
    t.false(looksBlocked(200, '<html><li class="searchresult">Cross by Justice</li></html>'))
})

// ---------------------------------------------------------------------------
// fetchSearchPage (injected fetchers, no network)
// ---------------------------------------------------------------------------

test('fetchSearchPage: real page returns via direct, crw not called', async (t) => {
    let crwCalled = false
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        {
            direct: async () => ({ status: 200, html: REAL_HTML }),
            crw: async () => {
                crwCalled = true
                return { status: 200, html: CREW_HTML }
            },
        },
    )
    t.false(crwCalled)
    t.is(out.via, 'direct')
    t.is(out.html, REAL_HTML)
    t.is(out.crwError, undefined)
})

test('fetchSearchPage: empty results page is NOT escalated to crw', async (t) => {
    let crwCalled = false
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        {
            direct: async () => ({ status: 200, html: '<html><body>no results</body></html>' }),
            crw: async () => {
                crwCalled = true
                return { status: 200, html: CREW_HTML }
            },
        },
    )
    t.false(crwCalled, 'a genuine empty page must not spend a CRW call')
    t.is(out.via, 'direct')
})

test('fetchSearchPage: challenge page escalates to crw', async (t) => {
    const out = await fetchSearchPage(
        'https://www.beatport.com/search',
        testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        {
            direct: async () => ({ status: 200, html: CHALLENGE_HTML }),
            crw: async () => ({ status: 200, html: CREW_HTML }),
        },
    )
    t.is(out.via, 'crw')
    t.is(out.html, CREW_HTML)
    t.is(out.crwError, undefined)
})

test('fetchSearchPage: unconfigured crw keeps the challenge for source detection', async (t) => {
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        testConfig({ scraper: { crw: { host: '' } } }),
        noSignal,
        {
            direct: async () => ({ status: 200, html: CHALLENGE_HTML }),
            crw: async () => {
                t.fail('crw must not be called when unconfigured')
                return { status: 200, html: CREW_HTML }
            },
        },
    )
    t.is(out.via, 'direct')
    t.is(out.html, CHALLENGE_HTML)
    t.is(out.crwError, undefined)
})

test('fetchSearchPage: crw failure keeps the direct result and records the error', async (t) => {
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        {
            direct: async () => ({ status: 200, html: CHALLENGE_HTML }),
            crw: async () => {
                throw new Error('boom')
            },
        },
    )
    t.is(out.via, 'direct')
    t.is(out.html, CHALLENGE_HTML)
    t.is(out.crwError, 'boom')
})

test('fetchSearchPage: direct network failure escalates to crw', async (t) => {
    const out = await fetchSearchPage(
        'https://www.amazon.com/s',
        testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        {
            direct: async () => {
                throw new Error('connect ECONNREFUSED')
            },
            crw: async () => ({ status: 200, html: CREW_HTML }),
        },
    )
    t.is(out.via, 'crw')
    t.is(out.html, CREW_HTML)
})

test('fetchSearchPage: both paths failing throws a combined reason', async (t) => {
    await t.throwsAsync(
        fetchSearchPage(
            'https://www.amazon.com/s',
            testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
            noSignal,
            {
                direct: async () => {
                    throw new Error('connect ECONNREFUSED')
                },
                crw: async () => {
                    throw new Error('boom')
                },
            },
        ),
        { message: /connect ECONNREFUSED.*boom/s },
    )
})

test('fetchSearchPage: direct failure without crw configured rethrows the direct error', async (t) => {
    await t.throwsAsync(
        fetchSearchPage(
            'https://www.amazon.com/s',
            testConfig({ scraper: { crw: { host: '' } } }),
            noSignal,
            {
                direct: async () => {
                    throw new Error('connect ECONNREFUSED')
                },
                crw: async () => {
                    t.fail('crw must not be called when unconfigured')
                    return { status: 200, html: CREW_HTML }
                },
            },
        ),
        { message: /connect ECONNREFUSED/ },
    )
})

test('crwNote: empty without a failure, suffixed with one', (t) => {
    t.is(crwNote(undefined), '')
    t.is(crwNote('boom'), ' The CRW fallback was also attempted and failed: boom.')
})

// ---------------------------------------------------------------------------
// fetchHtmlViaCrw (local mock CRW server)
// ---------------------------------------------------------------------------

type CrwRequest = { path: string; auth: string | null; body: Record<string, unknown> }

function startCrwMock(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; requests: CrwRequest[]; close: () => Promise<void> }> {
    const requests: CrwRequest[] = []
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = []
            req.on('data', (c) => chunks.push(c))
            req.on('end', () => {
                requests.push({
                    path: req.url ?? '',
                    auth: (req.headers.authorization as string | undefined) ?? null,
                    body: JSON.parse(Buffer.concat(chunks).toString() || '{}'),
                })
                handler(req, res)
            })
        })
        server.listen(0, '127.0.0.1', () => {
            const address = server.address() as AddressInfo
            resolve({
                url: `http://127.0.0.1:${address.port}`,
                requests,
                close: () => new Promise<void>((r) => server.close(() => r())),
            })
        })
    })
}

test('fetchHtmlViaCrw: requests rawHtml and returns the rendered document', async (t) => {
    const mock = await startCrwMock((_req, res) => {
        res.setHeader('Content-Type', 'application/json')
        res.end(
            JSON.stringify({
                success: true,
                data: {
                    rawHtml: CREW_HTML,
                    metadata: { title: 'Search', statusCode: 200 },
                },
            }),
        )
    })
    t.teardown(mock.close)

    const config = testConfig({ scraper: { crw: { host: mock.url, apiKey: 'test-key' } } })
    const out = await fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal)

    t.is(out.status, 200)
    t.is(out.html, CREW_HTML)

    t.is(mock.requests.length, 1)
    t.is(mock.requests[0].path, '/v1/scrape')
    t.is(mock.requests[0].auth, 'Bearer test-key')
    t.deepEqual(mock.requests[0].body.formats, ['rawHtml', 'html'])
    t.is(mock.requests[0].body.onlyMainContent, false)
    t.is(mock.requests[0].body.url, 'https://www.amazon.com/s?k=test')
    t.true(typeof mock.requests[0].body.deadlineMs === 'number')
})

test('fetchHtmlViaCrw: falls back to the html format when rawHtml is absent', async (t) => {
    const mock = await startCrwMock((_req, res) => {
        res.end(
            JSON.stringify({
                success: true,
                data: { html: CREW_HTML, metadata: { statusCode: 200 } },
            }),
        )
    })
    t.teardown(mock.close)

    const config = testConfig({ scraper: { crw: { host: mock.url } } })
    const out = await fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal)
    t.is(out.html, CREW_HTML)
})

test('fetchHtmlViaCrw: CRW error response throws with the reason', async (t) => {
    const mock = await startCrwMock((_req, res) => {
        res.end(JSON.stringify({ success: false, error: 'scrape timeout', error_code: 'TIMEOUT' }))
    })
    t.teardown(mock.close)

    const config = testConfig({ scraper: { crw: { host: mock.url } } })
    await t.throwsAsync(
        fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /scrape timeout \(TIMEOUT\)/ },
    )
})

test('fetchHtmlViaCrw: HTTP error throws with the status and error body', async (t) => {
    const mock = await startCrwMock((_req, res) => {
        res.statusCode = 500
        res.end(JSON.stringify({ error: 'internal error' }))
    })
    t.teardown(mock.close)

    const config = testConfig({ scraper: { crw: { host: mock.url } } })
    await t.throwsAsync(
        fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /CRW returned internal error/ },
    )
})

test('fetchHtmlViaCrw: empty payload throws', async (t) => {
    const mock = await startCrwMock((_req, res) => {
        res.end(JSON.stringify({ success: true, data: { markdown: '# nothing', metadata: {} } }))
    })
    t.teardown(mock.close)

    const config = testConfig({ scraper: { crw: { host: mock.url } } })
    await t.throwsAsync(
        fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /no HTML/ },
    )
})

test('fetchHtmlViaCrw: unconfigured throws', async (t) => {
    const config = testConfig({ scraper: { crw: { host: '' } } })
    await t.throwsAsync(
        fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /not configured/ },
    )
})

test('crwConfigured: reflects the host setting', (t) => {
    t.true(crwConfigured(testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } })))
    t.false(crwConfigured(testConfig({ scraper: { crw: { host: '' } } })))
})
