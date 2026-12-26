import test from 'ava'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import { getConfig } from '../../config.ts'
import type { AetheriumConfig } from '../../../types.ts'
import { crwConfigured, fetchHtmlViaCrew } from '../crew.ts'
import { crewNote, fetchSearchPage, looksBlocked } from '../http.ts'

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

test('fetchSearchPage: real page returns via direct, crew not called', async (t) => {
    let crewCalled = false
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        undefined,
        {
            direct: async () => ({ status: 200, html: REAL_HTML }),
            crew: async () => {
                crewCalled = true
                return { status: 200, html: CREW_HTML }
            },
        },
    )
    t.false(crewCalled)
    t.is(out.via, 'direct')
    t.is(out.html, REAL_HTML)
    t.is(out.crewError, undefined)
})

test('fetchSearchPage: empty results page is NOT escalated to crew', async (t) => {
    let crewCalled = false
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        undefined,
        {
            direct: async () => ({ status: 200, html: '<html><body>no results</body></html>' }),
            crew: async () => {
                crewCalled = true
                return { status: 200, html: CREW_HTML }
            },
        },
    )
    t.false(crewCalled, 'a genuine empty page must not spend a CRW call')
    t.is(out.via, 'direct')
})

test('fetchSearchPage: challenge page escalates to crew', async (t) => {
    const out = await fetchSearchPage(
        'https://www.beatport.com/search',
        testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        undefined,
        {
            direct: async () => ({ status: 200, html: CHALLENGE_HTML }),
            crew: async () => ({ status: 200, html: CREW_HTML }),
        },
    )
    t.is(out.via, 'crew')
    t.is(out.html, CREW_HTML)
    t.is(out.crewError, undefined)
})

test('fetchSearchPage: unconfigured crew keeps the challenge for source detection', async (t) => {
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        testConfig({ scraper: { crw: { host: '' } } }),
        noSignal,
        undefined,
        {
            direct: async () => ({ status: 200, html: CHALLENGE_HTML }),
            crew: async () => {
                t.fail('crew must not be called when unconfigured')
                return { status: 200, html: CREW_HTML }
            },
        },
    )
    t.is(out.via, 'direct')
    t.is(out.html, CHALLENGE_HTML)
    t.is(out.crewError, undefined)
})

test('fetchSearchPage: crew failure keeps the direct result and records the error', async (t) => {
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        undefined,
        {
            direct: async () => ({ status: 200, html: CHALLENGE_HTML }),
            crew: async () => {
                throw new Error('boom')
            },
        },
    )
    t.is(out.via, 'direct')
    t.is(out.html, CHALLENGE_HTML)
    t.is(out.crewError, 'boom')
})

test('fetchSearchPage: direct network failure escalates to crew', async (t) => {
    const out = await fetchSearchPage(
        'https://www.amazon.com/s',
        testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        undefined,
        {
            direct: async () => {
                throw new Error('connect ECONNREFUSED')
            },
            crew: async () => ({ status: 200, html: CREW_HTML }),
        },
    )
    t.is(out.via, 'crew')
    t.is(out.html, CREW_HTML)
})

test('fetchSearchPage: both paths failing throws a combined reason', async (t) => {
    await t.throwsAsync(
        fetchSearchPage(
            'https://www.amazon.com/s',
            testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
            noSignal,
            undefined,
            {
                direct: async () => {
                    throw new Error('connect ECONNREFUSED')
                },
                crew: async () => {
                    throw new Error('boom')
                },
            },
        ),
        { message: /connect ECONNREFUSED.*boom/s },
    )
})

test('fetchSearchPage: direct failure without crew configured rethrows the direct error', async (t) => {
    await t.throwsAsync(
        fetchSearchPage(
            'https://www.amazon.com/s',
            testConfig({ scraper: { crw: { host: '' } } }),
            noSignal,
            undefined,
            {
                direct: async () => {
                    throw new Error('connect ECONNREFUSED')
                },
                crew: async () => {
                    t.fail('crew must not be called when unconfigured')
                    return { status: 200, html: CREW_HTML }
                },
            },
        ),
        { message: /connect ECONNREFUSED/ },
    )
})

test('crewNote: empty without a failure, suffixed with one', (t) => {
    t.is(crewNote(undefined), '')
    t.is(crewNote('boom'), ' The CRW fallback was also attempted and failed: boom.')
})

// ---------------------------------------------------------------------------
// fetchHtmlViaCrew (local mock CRW server)
// ---------------------------------------------------------------------------

type CrewRequest = { path: string; auth: string | null; body: Record<string, unknown> }

function startCrewMock(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; requests: CrewRequest[]; close: () => Promise<void> }> {
    const requests: CrewRequest[] = []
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

test('fetchHtmlViaCrew: requests rawHtml and returns the rendered document', async (t) => {
    const mock = await startCrewMock((_req, res) => {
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
    const out = await fetchHtmlViaCrew('https://www.amazon.com/s?k=test', config, noSignal)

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

test('fetchHtmlViaCrew: falls back to the html format when rawHtml is absent', async (t) => {
    const mock = await startCrewMock((_req, res) => {
        res.end(
            JSON.stringify({
                success: true,
                data: { html: CREW_HTML, metadata: { statusCode: 200 } },
            }),
        )
    })
    t.teardown(mock.close)

    const config = testConfig({ scraper: { crw: { host: mock.url } } })
    const out = await fetchHtmlViaCrew('https://www.amazon.com/s?k=test', config, noSignal)
    t.is(out.html, CREW_HTML)
})

test('fetchHtmlViaCrew: CRW error response throws with the reason', async (t) => {
    const mock = await startCrewMock((_req, res) => {
        res.end(JSON.stringify({ success: false, error: 'scrape timeout', error_code: 'TIMEOUT' }))
    })
    t.teardown(mock.close)

    const config = testConfig({ scraper: { crw: { host: mock.url } } })
    await t.throwsAsync(
        fetchHtmlViaCrew('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /scrape timeout \(TIMEOUT\)/ },
    )
})

test('fetchHtmlViaCrew: HTTP error throws with the status and error body', async (t) => {
    const mock = await startCrewMock((_req, res) => {
        res.statusCode = 500
        res.end(JSON.stringify({ error: 'internal error' }))
    })
    t.teardown(mock.close)

    const config = testConfig({ scraper: { crw: { host: mock.url } } })
    await t.throwsAsync(
        fetchHtmlViaCrew('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /CRW returned internal error/ },
    )
})

test('fetchHtmlViaCrew: empty payload throws', async (t) => {
    const mock = await startCrewMock((_req, res) => {
        res.end(JSON.stringify({ success: true, data: { markdown: '# nothing', metadata: {} } }))
    })
    t.teardown(mock.close)

    const config = testConfig({ scraper: { crw: { host: mock.url } } })
    await t.throwsAsync(
        fetchHtmlViaCrew('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /no HTML/ },
    )
})

test('fetchHtmlViaCrew: unconfigured throws', async (t) => {
    const config = testConfig({ scraper: { crw: { host: '' } } })
    await t.throwsAsync(
        fetchHtmlViaCrew('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /not configured/ },
    )
})

test('crwConfigured: reflects the host setting', (t) => {
    t.true(crwConfigured(testConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } })))
    t.false(crwConfigured(testConfig({ scraper: { crw: { host: '' } } })))
})
