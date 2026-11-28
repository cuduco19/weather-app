// tests/weather.test.js
import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { handler, __resetStateForTests } from '../netlify/functions/weather.js';

describe('Weather Netlify Function', () => {
    const originalEnvKey = process.env.OPENWEATHER_API_KEY;

    beforeEach(() => {
        __resetStateForTests();
        process.env.OPENWEATHER_API_KEY = 'test-api-key';
    });

    afterEach(() => {
        mock.restoreAll();
        if (originalEnvKey === undefined) delete process.env.OPENWEATHER_API_KEY;
        else process.env.OPENWEATHER_API_KEY = originalEnvKey;
    });

    it('returns 405 for non-GET methods', async () => {
        const res = await handler({ httpMethod: 'POST' });
        assert.equal(res.statusCode, 405);
        assert.equal(res.headers.Allow, 'GET');
    });

    it('returns 400 when missing query parameters or invalid coordinates', async () => {
        const missing = await handler({ httpMethod: 'GET', queryStringParameters: {} });
        assert.equal(missing.statusCode, 400);

        const badCoords = await handler({
            httpMethod: 'GET',
            queryStringParameters: { lat: '120', lon: '45' },
        });
        assert.equal(badCoords.statusCode, 400);
    });

    it('returns 500 when OPENWEATHER_API_KEY is missing', async () => {
        delete process.env.OPENWEATHER_API_KEY;
        const res = await handler({
            httpMethod: 'GET',
            queryStringParameters: { q: 'Santo Domingo' },
        });
        assert.equal(res.statusCode, 500);
    });

    it('caches successful responses for 10 minutes and skips upstream fetch on HIT', async () => {
        let fetchCalls = 0;
        mock.method(globalThis, 'fetch', async () => {
            fetchCalls += 1;
            return new Response(JSON.stringify({ name: 'Santo Domingo', main: { temp: 29 } }), {
                status: 200,
            });
        });

        const first = await handler({
            httpMethod: 'GET',
            headers: { 'x-nf-client-connection-ip': '1.2.3.4' },
            queryStringParameters: { q: 'Santo Domingo' },
        });
        assert.equal(first.statusCode, 200);
        assert.equal(first.headers['X-Cache'], 'MISS');
        assert.equal(fetchCalls, 1);

        const second = await handler({
            httpMethod: 'GET',
            headers: { 'x-nf-client-connection-ip': '9.9.9.9' },
            queryStringParameters: { q: '  santo   domingo ' },
        });
        assert.equal(second.statusCode, 200);
        assert.equal(second.headers['X-Cache'], 'HIT');
        assert.equal(fetchCalls, 1);
    });

    it('enforces per-IP rate limit of 30 requests per minute without blocking other IPs', async () => {
        mock.method(globalThis, 'fetch', async () => {
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        });

        for (let i = 0; i < 30; i += 1) {
            const res = await handler({
                httpMethod: 'GET',
                headers: { 'x-nf-client-connection-ip': '10.0.0.1' },
                queryStringParameters: { q: `City-${i}` },
            });
            assert.equal(res.statusCode, 200);
        }

        const blocked = await handler({
            httpMethod: 'GET',
            headers: { 'x-nf-client-connection-ip': '10.0.0.1' },
            queryStringParameters: { q: 'City-30' },
        });
        assert.equal(blocked.statusCode, 429);
        assert.ok(Number(blocked.headers['Retry-After']) >= 1);

        const otherIp = await handler({
            httpMethod: 'GET',
            headers: { 'x-nf-client-connection-ip': '10.0.0.2' },
            queryStringParameters: { q: 'City-Other' },
        });
        assert.equal(otherIp.statusCode, 200);
    });

    it('returns 504 on upstream timeout', async () => {
        mock.method(globalThis, 'fetch', async () => {
            const timeoutErr = new Error('The operation was aborted due to timeout');
            timeoutErr.name = 'TimeoutError';
            throw timeoutErr;
        });

        const timeoutRes = await handler({
            httpMethod: 'GET',
            queryStringParameters: { q: 'Madrid' },
        });
        assert.equal(timeoutRes.statusCode, 504);
    });

    it('returns 502 on upstream network failure', async () => {
        mock.method(globalThis, 'fetch', async () => {
            throw new Error('ECONNREFUSED');
        });

        const networkRes = await handler({
            httpMethod: 'GET',
            queryStringParameters: { q: 'Tokyo' },
        });
        assert.equal(networkRes.statusCode, 502);
    });
});