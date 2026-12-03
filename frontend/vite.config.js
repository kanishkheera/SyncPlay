import { resolve } from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import apiHandler from '../backend/api/[...route].js';

function localApi() {
  return {
    name: 'syncplay-local-api',
    configureServer(server) {
      server.middlewares.use('/api', async (req, res) => {
        try {
          const url = new URL(req.url, 'http://localhost');
          req.query = Object.fromEntries(url.searchParams);
          req.query.route = url.pathname.split('/').filter(Boolean);
          if (req.method === 'POST') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            req.body = chunks.length
              ? JSON.parse(Buffer.concat(chunks).toString('utf8'))
              : {};
          }
          res.status = (code) => {
            res.statusCode = code;
            return res;
          };
          res.json = (data) => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(data));
            return res;
          };
          await apiHandler(req, res);
        } catch (error) {
          if (res.headersSent) return;
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: error.message || 'Local API error.' }));
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const root = resolve(process.cwd(), '..');
  const env = {
    ...loadEnv(mode, root, ''),
    ...loadEnv(mode, resolve(root, 'backend'), ''),
  };
  for (const name of [
    'YOUTUBE_API_KEY',
    'UPSTASH_REDIS_REST_URL',
    'UPSTASH_REDIS_REST_TOKEN',
  ]) {
    if (!process.env[name] && env[name]) process.env[name] = env[name];
  }
  return { plugins: [react(), localApi()] };
});
