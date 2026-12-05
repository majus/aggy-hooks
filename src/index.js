import { Hono } from 'hono';
import { ApiError } from './lib/errors.js';
import { requestContext } from './middleware.js';
import auth from './routes/auth.js';
import { me, apiKey } from './routes/account.js';
import { chainsRoute, pools } from './routes/pools.js';
import { probes, poolHistory } from './routes/probes.js';
import { hooks } from './routes/hooks.js';
import { openapi } from './openapi.js';

export { ProbeRunner } from './probes/runner.js';

const app = new Hono();
app.use('*', requestContext);

app.route('/v1/auth', auth);
app.route('/v1/me', me);
app.route('/v1/api-key', apiKey);
app.route('/v1/chains', chainsRoute);
app.route('/v1/pools', pools);
app.route('/v1/pools', poolHistory);
app.route('/v1/probes', probes);
app.route('/v1/hooks', hooks);
app.get('/openapi.json', (c) => c.json(openapi));

app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Not found' } }, 404));
app.onError((err, c) => {
  if (err instanceof ApiError) {
    for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
    return c.json({ error: { code: err.code, message: err.message } }, err.status);
  }
  console.error(JSON.stringify({ level: 'error', request_id: c.get('requestId'), msg: 'unhandled', error: String(err?.message ?? err) }));
  return c.json({ error: { code: 'internal_error', message: 'Internal error' } }, 500);
});

export default app;
