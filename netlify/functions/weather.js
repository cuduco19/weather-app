// netlify/functions/weather.js
import { handleWeatherRequest, __resetStateForTests } from '../../lib/weatherProxy.js';

export { __resetStateForTests };

function extractNetlifyClientIp(event) {
    const headers = event.headers || {};
    const nfIp = headers['x-nf-client-connection-ip'] || headers['X-Nf-Client-Connection-Ip'];
    if (nfIp) return nfIp.trim();

    const forwarded = headers['x-forwarded-for'] || headers['X-Forwarded-For'];
    if (forwarded) return forwarded.split(',').at(-1).trim();

    return 'unknown';
}

export async function handler(event) {
    const params = event.queryStringParameters || {};
    const endpointType = event.path?.endsWith('/forecast') || params.type === 'forecast'
        ? 'forecast'
        : 'weather';

    return handleWeatherRequest({
        method: event.httpMethod || 'GET',
        endpointType,
        params,
        clientIp: extractNetlifyClientIp(event),
    });
}