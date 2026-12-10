import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const demoDate = '2026-12-10';

describe('Nest API', () => {
  let directory: string;
  let server: ChildProcess | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'butcher-api-'));
  });

  afterEach(async () => {
    await closeServer();
    rmSync(directory, { recursive: true, force: true });
  });

  async function closeServer(): Promise<void> {
    if (server?.connected && server.exitCode === null) {
      const exited = once(server, 'exit');
      server.send('close');
      await exited;
    }
    server = undefined;
  }

  async function listen(scenario: 'archive' | 'manual' | 'catchup'): Promise<string> {
    // Load Nest in Node itself so Node 22 handles its ESM packages outside Jest's runtime.
    const child = fork(join(__dirname, 'api-server.js'), [scenario, directory], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    server = child;
    let errors = '';
    child.stderr?.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    const result = await Promise.race([
      once(child, 'message').then(([url]) => url as string),
      once(child, 'exit').then(([code]) => { throw new Error(`Nest test server exited (${code}): ${errors}`); }),
    ]);
    return result;
  }

  test('seeds three historical demo issues and validates API date parameters', async () => {
    const base = await listen('archive');
    expect(await (await fetch(base + '/health')).json()).toEqual({ status: 'ok' });

    const response = await fetch(base + '/api/state?date=2026-12-09');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      mode: 'demo', timezone: 'Europe/Moscow', schedule: null,
      run: { status: 'idle', generation: 0 }, fallback: null,
      releases: [{ date: demoDate, count: 1 }, { date: '2026-12-09', count: 0 }, { date: '2026-12-08', count: 0 }],
      release: { date: '2026-12-09' },
    });
    for (const date of ['2026-02-31', '', '2026-12-09&date=2026-12-10']) {
      const invalid = await fetch(base + '/api/state?date=' + date);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: 'Укажите дату в формате ГГГГ-ММ-ДД.' });
    }
    const foreignHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      get(base + '/api/state', { headers: { host: 'other.example' } }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    expect(foreignHostStatus).toBe(403);
  });

  test('reserves one manual run, rejects a cross-origin trigger and exposes previous cards after failures', async () => {
    const base = await listen('manual');
    const url = base + '/api/runs';
    try {
      expect((await fetch(url, { method: 'POST', headers: { origin: 'https://other.example' } })).status).toBe(403);
      expect((await fetch(url, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
      const started = await fetch(url, { method: 'POST', headers: { origin: base } });
      expect(started.status).toBe(202);
      expect(await started.json()).toEqual({ status: 'running' });
      const repeated = await fetch(url, { method: 'POST' });
      expect(repeated.status).toBe(409);
      expect(await repeated.json()).toEqual({ status: 'running', error: 'Обновление уже выполняется.' });
      expect(await (await fetch(base + '/api/state')).json()).toMatchObject({
        run: { status: 'running', generation: 0 },
      });
    } finally {
      const resumed = once(server!, 'message');
      server!.send('resume');
      await resumed;
    }

    expect(await (await fetch(base + '/api/state')).json()).toMatchObject({
      release: { date: demoDate, status: 'failed', cards: [], sources: [{ status: 'unavailable' }] },
      fallback: { date: '2026-12-09', cards: [{ links: [{ url: 'https://authors.example/own-review' }] }] },
      run: { status: 'idle', generation: 1 },
    });
  });

  test('catches up today at startup and skips another scheduled collection after restarting', async () => {
    const base = await listen('catchup');
    const first = await (await fetch(base + '/api/state')).json();
    expect(first).toMatchObject({
      mode: 'live', schedule: { time: '00:00', timezone: 'Europe/Moscow' },
      release: { status: 'ok', sources: [{ status: 'ok' }] },
      run: { status: 'idle', generation: 1 },
    });
    expect(first.releases).toHaveLength(1);
    await closeServer();

    const again = await listen('catchup');
    expect(await (await fetch(again + '/api/state')).json()).toMatchObject({
      releases: first.releases,
      release: first.release,
      run: { status: 'idle', generation: 0 },
    });
  });
});
