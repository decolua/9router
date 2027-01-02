import assert from 'node:assert/strict';

// Caller owns a disposable Rust server and an offline, sandboxed Playwright shell.
export async function smokeLogin(browser, port) {
  assert(Number.isInteger(port) && port >= 49152 && port <= 65535);
  const origin = `http://127.0.0.1:${port}`;
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' });
  try {
    context.setDefaultTimeout(15000);
    const failures = new Set();
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      failures.add('external request');
      return route.abort();
    });
    await context.routeWebSocket('**/*', socket => {
      failures.add('websocket');
      return socket.close();
    });
    const page = await context.newPage();
    page.on('pageerror', () => failures.add('React runtime error'));
    page.on('response', response => {
      const type = response.request().resourceType();
      if (['script', 'stylesheet'].includes(type) && !response.ok()) failures.add(type);
    });
    const api = (path, method) => page.waitForResponse(response =>
      response.url() === origin + path && response.request().method() === method
      && response.status() === 200 && response.headers()['content-type']?.includes('application/json'));
    const documentOK = response => {
      assert.equal(response?.status(), 200);
      assert(response.headers()['content-type']?.includes('text/html'));
    };
    const [login] = await Promise.all([page.goto(origin + '/dashboard'), api('/api/auth/status', 'GET')]);
    documentOK(login);
    assert.equal(page.url(), origin + '/login');
    assert.equal(login.request().redirectedFrom()?.url(), origin + '/dashboard');
    await page.locator('#root form input[autocomplete="current-password"]').fill('m1-offline-fixture');
    await Promise.all([
      api('/api/auth/login', 'POST'),
      page.waitForURL(origin + '/dashboard'),
      page.locator('#root form button[type="submit"]').click(),
    ]);
    async function endpoint(path) {
      assert.equal(page.url(), origin + path);
      await page.locator(`#root input[readonly][value="${origin}/v1"]`).waitFor({ state: 'visible' });
      assert.deepEqual([...failures], []);
    }
    await endpoint('/dashboard');
    documentOK(await page.goto(origin + '/dashboard/endpoint'));
    await endpoint('/dashboard/endpoint');
    documentOK(await page.reload());
    await endpoint('/dashboard/endpoint');

    const status = (path, method) => page.evaluate(async ({ path, method }) => {
      const response = await fetch(path, { method, redirect: 'error', cache: 'no-store' });
      return response.status;
    }, { path, method });
    assert.equal(await status('/api/settings', 'GET'), 200);
    assert.equal(await status('/api/auth/logout', 'POST'), 200);
    assert.equal(await status('/api/settings', 'GET'), 401);
    const reopened = await page.goto(origin + '/dashboard/endpoint');
    documentOK(reopened);
    assert.equal(reopened.url(), origin + '/login');
    assert.equal(reopened.request().redirectedFrom()?.url(), origin + '/dashboard/endpoint');
    await page.locator('#root form input[autocomplete="current-password"]').waitFor({ state: 'visible' });
    assert.deepEqual([...failures], []);
  } finally {
    await context.close();
  }
}
