// lib/weatherProxy.js
const OW_BASE = 'https://api.openweathermap.org/data/2.5';

const WINDOW_MS = 60 * 1000; // 1-minute sliding window
const MAX_REQUESTS_PER_IP = 30; // 15 full searches/min (2 calls per search)
const CACHE_TTL_MS = 10 * 60 * 1000; // 10-minute response cache
const MAX_CACHE_ENTRIES = 200; // Prevent unbounded memory growth
const UPSTREAM_TIMEOUT_MS = 5000; // 5-second upstream timeout

const ipBuckets = new Map();
const responseCache = new Map();

function buildResponse(statusCode, body, extraHeaders = {}) {
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json',
            ...extraHeaders,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    };
}

function checkRateLimit(ip, now) {
    if (ipBuckets.size > 500) {
        for (const [key, timestamps] of ipBuckets.entries()) {
            const active = timestamps.filter((t) => now - t < WINDOW_MS);
            if (active.length === 0) ipBuckets.delete(key);
            else ipBuckets.set(key, active);
        }
    }

    const timestamps = (ipBuckets.get(ip) || []).filter((t) => now - t < WINDOW_MS);

    if (timestamps.length >= MAX_REQUESTS_PER_IP) {
        const oldest = timestamps.at(0);
        const retryAfterSec = Math.max(1, Math.ceil((WINDOW_MS - (now - oldest)) / 1000));
        ipBuckets.set(ip, timestamps);
        return { allowed: false, remaining: 0, retryAfterSec };
    }

    timestamps.push(now);
    ipBuckets.set(ip, timestamps);

    return {
        allowed: true,
        remaining: MAX_REQUESTS_PER_IP - timestamps.length,
        retryAfterSec: 0,
    };
}

function validateAndNormalizeQuery(endpointType, params = {}) {
    const endpoint = endpointType === 'forecast' ? 'forecast' : 'weather';
    const rawCity = typeof params.q === 'string' ? params.q.trim() : '';
    const hasLat = params.lat !== undefined && params.lat !== '';
    const hasLon = params.lon !== undefined && params.lon !== '';

    if (rawCity) {
        if (rawCity.length > 100) {
            return { error: 'City query must be 100 characters or fewer.' };
        }
        const normalizedCity = rawCity.toLowerCase().replace(/\s+/g, ' ');
        return {
            endpoint,
            queryParams: { q: rawCity },
            cacheKey: `${endpoint}:q:${normalizedCity}`,
        };
    }

    if (hasLat && hasLon) {
        const lat = Number(params.lat);
        const lon = Number(params.lon);
        if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
            return { error: 'Invalid coordinates: lat must be [-90, 90] and lon must be [-180, 180].' };
        }
        const roundedLat = lat.toFixed(2);
        const roundedLon = lon.toFixed(2);
        return {
            endpoint,
            queryParams: { lat: String(lat), lon: String(lon) },
            cacheKey: `${endpoint}:coords:${roundedLat},${roundedLon}`,
        };
    }

    return { error: 'Missing required query parameter: provide either "q" or both "lat" and "lon".' };
}

function getCachedEntry(cacheKey, now) {
    const entry = responseCache.get(cacheKey);
    if (!entry) return null;
    if (now >= entry.expiresAt) {
        responseCache.delete(cacheKey);
        return null;
    }
    return entry;
}

function setCachedEntry(cacheKey, data, now) {
    if (responseCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = responseCache.keys().next().value;
        responseCache.delete(oldestKey);
    }
    responseCache.set(cacheKey, { data, expiresAt: now + CACHE_TTL_MS });
}

export function __resetStateForTests() {
    ipBuckets.clear();
    responseCache.clear();
}

export async function handleWeatherRequest({ method = 'GET', endpointType = 'weather', params = {}, clientIp = 'unknown' }) {
    if (method && method !== 'GET') {
        return buildResponse(405, { message: 'Method Not Allowed. Use GET.' }, { Allow: 'GET' });
    }

    const now = Date.now();
    const validated = validateAndNormalizeQuery(endpointType, params);
    if (validated.error) {
        return buildResponse(400, { message: validated.error });
    }

    // 1. Serve from 10-minute server cache before consuming rate-limit quota
    const cached = getCachedEntry(validated.cacheKey, now);
    if (cached) {
        const remainingTtlSec = Math.max(1, Math.ceil((cached.expiresAt - now) / 1000));
        return buildResponse(200, cached.data, {
            'X-Cache': 'HIT',
            'Cache-Control': `public, max-age=${remainingTtlSec}`,
        });
    }

    // 2. Enforce per-IP sliding-window rate limit on cache misses
    const rateLimit = checkRateLimit(clientIp, now);
    const rateHeaders = {
        'X-RateLimit-Limit': String(MAX_REQUESTS_PER_IP),
        'X-RateLimit-Remaining': String(rateLimit.remaining),
    };

    if (!rateLimit.allowed) {
        return buildResponse(
            429,
            { message: 'Too many requests. Please try again later.' },
            { ...rateHeaders, 'Retry-After': String(rateLimit.retryAfterSec) }
        );
    }

    // 3. Verify API key
    const API_KEY = process.env.OPENWEATHER_API_KEY;
    if (!API_KEY) {
        return buildResponse(500, { message: 'Server missing OPENWEATHER_API_KEY' }, rateHeaders);
    }

    // 4. Build upstream URL & fetch with timeout protection
    const forwardUrl = new URL(`${OW_BASE}/${validated.endpoint}`);
    Object.entries(validated.queryParams).forEach(([key, value]) => {
        forwardUrl.searchParams.set(key, value);
    });
    forwardUrl.searchParams.set('units', 'metric');
    forwardUrl.searchParams.set('appid', API_KEY);

    try {
        const owRes = await fetch(forwardUrl, {
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        const data = await owRes.text();

        if (owRes.status === 200) {
            setCachedEntry(validated.cacheKey, data, Date.now());
        }

        return buildResponse(owRes.status, data, {
            ...rateHeaders,
            'X-Cache': 'MISS',
            ...(owRes.status === 200 ? { 'Cache-Control': `public, max-age=${CACHE_TTL_MS / 1000}` } : {}),
        });
    } catch (err) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
            return buildResponse(504, { message: 'Upstream weather service timed out' }, rateHeaders);
        }
        return buildResponse(502, { message: 'Failed to reach OpenWeatherMap' }, rateHeaders);
    }
}