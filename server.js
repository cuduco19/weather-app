// server.js - Local Node.js Weather Proxy & Static Server
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleWeatherRequest } from './lib/weatherProxy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;

const MIME_TYPES = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.webp': 'image/webp',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
};

const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host}`);

    // 1. Handle API Proxy Routes (/api/weather or /api/forecast) via shared module
    if (reqUrl.pathname === '/api/weather' || reqUrl.pathname === '/api/forecast') {
        const endpointType = reqUrl.pathname === '/api/forecast' ? 'forecast' : 'weather';
        const params = Object.fromEntries(reqUrl.searchParams.entries());
        const forwarded = req.headers['x-forwarded-for'];
        const clientIp = typeof forwarded === 'string'
            ? forwarded.split(',').at(-1).trim()
            : (req.socket?.remoteAddress || 'unknown');

        const result = await handleWeatherRequest({
            method: req.method,
            endpointType,
            params,
            clientIp,
        });

        res.writeHead(result.statusCode, result.headers);
        return res.end(result.body);
    }

    // 2. Serve Static Frontend Files (block secret/server files)
    const blockedNames = ['config.js', '.env', 'server.js', 'package.json', 'package-lock.json'];
    if (
        blockedNames.some((name) => reqUrl.pathname.includes(name)) ||
        reqUrl.pathname.startsWith('/lib') ||
        reqUrl.pathname.startsWith('/tests') ||
        reqUrl.pathname.startsWith('/netlify')
    ) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden');
    }

    const safeRoot = path.resolve(__dirname);
    const filePath = path.resolve(safeRoot, reqUrl.pathname === '/' ? 'index.html' : `.${reqUrl.pathname}`);

    if (filePath !== safeRoot && !filePath.startsWith(safeRoot + path.sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden');
    }

    const ext = path.extname(filePath);

    fs.readFile(filePath, (err, content) => {
        if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('Not Found');
        }
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(content);
    });
});

server.listen(PORT, () => {
    console.log(`Weather server running at http://localhost:${PORT}`);
});