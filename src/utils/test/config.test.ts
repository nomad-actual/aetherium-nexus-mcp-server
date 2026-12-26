import test from 'ava'
import { stripEnvComment } from '../config.ts'

test('stripEnvComment removes an inline comment (Docker Compose env_file keeps it)', (t) => {
    t.is(
        stripEnvComment('http://scraper.homelab.ist:3002       # e.g. http://localhost:3000 (self-hosted)'),
        'http://scraper.homelab.ist:3002',
    )
})

test('stripEnvComment leaves plain values unchanged', (t) => {
    t.is(stripEnvComment('https://example.com'), 'https://example.com')
    t.is(stripEnvComment('true'), 'true')
})

test('stripEnvComment keeps a # that is not preceded by a space', (t) => {
    t.is(stripEnvComment('https://example.com/page#section'), 'https://example.com/page#section')
})

test('stripEnvComment trims surrounding whitespace', (t) => {
    t.is(stripEnvComment('  imperial  '), 'imperial')
})

test('stripEnvComment maps empty and unset values to an empty string', (t) => {
    t.is(stripEnvComment(''), '')
    t.is(stripEnvComment(undefined), '')
    t.is(stripEnvComment('   # only a comment'), '')
})
