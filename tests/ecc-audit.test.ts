import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';

process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.SUPABASE_URL ||= 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';
process.env.CRM_API_KEY ||= 'test-crm-api-key-minimum-24-chars';
process.env.SHOPIFY_STORE_DOMAIN ||= 'test-store.myshopify.com';
process.env.SHOPIFY_ADMIN_ACCESS_TOKEN ||= 'shpat_test_token';
process.env.WHATSAPP_VERIFY_TOKEN ||= 'test-verify-token-16chars';

let server: Server | null = null;
let baseUrl = '';

before(async () => {
  const mod: any = await import('../src/index.js');
  assert.ok(mod.app, 'src/index.ts debe exportar `app` sin abrir puerto fijo en NODE_ENV=test');
  await new Promise<void>((resolve) => {
    server = mod.app.listen(0, '127.0.0.1', () => {
      const addr = server!.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
});

test('GET / redirige 302 a /dashboard/', async () => {
  const res = await fetch(`${baseUrl}/`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/dashboard/');
});

test('GET /?conv=abc-123 preserva query string hacia /dashboard/?conv=abc-123', async () => {
  const res = await fetch(`${baseUrl}/?conv=abc-123`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/dashboard/?conv=abc-123');
});

test('GET /login redirige 302 a /dashboard/', async () => {
  const res = await fetch(`${baseUrl}/login`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/dashboard/');
});

test('No permite open-redirect con doble slash //evil.com', async () => {
  const res = await fetch(`${baseUrl}//evil.com`, { redirect: 'manual' });
  assert.notEqual(res.headers.get('location'), '//evil.com');
});

test('Assets criticos de PWA responden con Cache-Control no-cache y bundle v=31', async () => {
  for (const asset of ['/dashboard/', '/dashboard/sw.js', '/dashboard/manifest.json']) {
    const res = await fetch(`${baseUrl}${asset}`);
    assert.equal(res.status, 200, `Fallo carga de ${asset}`);
    const cc = res.headers.get('cache-control') || '';
    assert.match(cc, /no-cache/i, `${asset} debe incluir no-cache (recibio: ${cc})`);
    if (asset === '/dashboard/') {
      const html = await res.text();
      assert.match(html, /app\.js\?v=31/);
      assert.match(html, /ui-motion\.js\?v=31/);
    }
  }
});

test('Rutas /crm rechazan tokens falsos antes del bucket de sesion autenticada', async () => {
  const res = await fetch(`${baseUrl}/crm/conversations`, {
    headers: { Authorization: 'Bearer fake-spoofed-token-12345678901234567890' },
  });
  assert.equal(res.status, 401);
});

test('buildProductSearchOrClause sanitiza comodines y soporta decimales en PostgREST', async () => {
  const toolsMod: any = await import('../src/agent/tools.js');
  assert.equal(typeof toolsMod.tokenizeProductSearch, 'function');
  assert.equal(typeof toolsMod.buildProductSearchOrClause, 'function');

  const tokens = toolsMod.tokenizeProductSearch('HDMI 2.1 (4K), 100% "Pro"');
  assert.deepEqual(tokens, ['HDMI', '2.1', '4K', '100', 'Pro']);

  const clause = toolsMod.buildProductSearchOrClause('2.1');
  assert.equal(
    clause,
    'title.ilike."%2.1%",vendor.ilike."%2.1%",product_type.ilike."%2.1%",description.ilike."%2.1%"'
  );
});
