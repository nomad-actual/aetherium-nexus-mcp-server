import test from 'ava'

import { getConfig } from '../../config.ts'
import { cleanMediaTitle, detectMediaUrl, resolveMediaQuery } from '../resolve.ts'

const noSignal = new AbortController().signal
const config = getConfig()

test('detectMediaUrl: YouTube watch/shorts and youtu.be', (t) => {
    t.deepEqual(detectMediaUrl('https://www.youtube.com/watch?v=abc'), { kind: 'youtube', url: 'https://www.youtube.com/watch?v=abc' })
    t.is(detectMediaUrl('https://youtu.be/abc123')?.kind, 'youtube')
    t.is(detectMediaUrl('https://www.youtube.com/shorts/abc123')?.kind, 'youtube')
    t.is(detectMediaUrl('https://www.youtube.com/feed/subscriptions'), null)
})

test('detectMediaUrl: Spotify track/album, other URLs and free text rejected', (t) => {
    t.is(detectMediaUrl('https://open.spotify.com/track/abc?si=1')?.kind, 'spotify')
    t.is(detectMediaUrl('https://open.spotify.com/artist/abc'), null)
    t.is(detectMediaUrl('https://example.com/track/abc'), null)
    t.is(detectMediaUrl('daft punk random access memories'), null)
})

test('cleanMediaTitle: strips upload noise', (t) => {
    t.is(cleanMediaTitle('Daft Punk - Get Lucky (Official Music Video)'), 'Daft Punk - Get Lucky')
    t.is(cleanMediaTitle('Song [Lyrics]'), 'Song')
    t.is(cleanMediaTitle('Song (HD)'), 'Song')
    t.is(cleanMediaTitle('Artist - Song (Remix)'), 'Artist - Song (Remix)')
})

test('resolveMediaQuery: plain text passes through', async (t) => {
    t.is(await resolveMediaQuery('daft punk', config, noSignal), 'daft punk')
})

test('resolveMediaQuery: YouTube oEmbed title with separator is used as-is', async (t) => {
    const resolved = await resolveMediaQuery('https://www.youtube.com/watch?v=abc', config, noSignal, {
        fetchJson: async () => ({ title: 'Daft Punk - Get Lucky (Official Music Video)', author_name: 'Daft Punk' }),
    })
    t.is(resolved, 'Daft Punk - Get Lucky')
})

test('resolveMediaQuery: YouTube bare title gets the channel name', async (t) => {
    const resolved = await resolveMediaQuery('https://youtu.be/abc', config, noSignal, {
        fetchJson: async () => ({ title: 'Get Lucky', author_name: 'Daft Punk - Topic' }),
    })
    t.is(resolved, 'Daft Punk Get Lucky')
})

test('resolveMediaQuery: Spotify oEmbed combines author and title', async (t) => {
    const resolved = await resolveMediaQuery('https://open.spotify.com/track/abc', config, noSignal, {
        fetchJson: async () => ({ title: 'Get Lucky', author_name: 'Daft Punk' }),
    })
    t.is(resolved, 'Daft Punk Get Lucky')
})

test('resolveMediaQuery: Spotify falls back to page meta tags', async (t) => {
    const resolved = await resolveMediaQuery('https://open.spotify.com/track/abc', config, noSignal, {
        fetchJson: async () => {
            throw new Error('oEmbed unavailable')
        },
        fetchPage: async () =>
            '<html><head><meta property="og:title" content="Get Lucky">' +
            '<meta name="description" content="Daft Punk · Get Lucky · Random Access Memories · 2013"></head></html>',
    })
    t.is(resolved, 'Daft Punk Get Lucky')
})

test('resolveMediaQuery: resolution failure returns the original query', async (t) => {
    const resolved = await resolveMediaQuery('https://www.youtube.com/watch?v=abc', config, noSignal, {
        fetchJson: async () => {
            throw new Error('network down')
        },
    })
    t.is(resolved, 'https://www.youtube.com/watch?v=abc')
})
