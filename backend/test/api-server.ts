import 'reflect-metadata';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app';
import type { Collect, Material } from '../src/contracts';
import { Digest } from '../src/digest';
import type { Settings } from '../src/settings';

async function main(): Promise<void> {
  const [scenario, directory] = process.argv.slice(2);
  const live = scenario === 'catchup';
  const demoDate = '2026-12-10';
  const options: Settings = {
    mode: live ? 'live' : 'demo', host: '127.0.0.1', port: 0, fixturePath: '',
    databasePath: join(directory, 'archive.sqlite3'),
    config: { demo_date: demoDate, demo_archive_days: 3 },
    schedule: { hour: live ? 0 : 9, minute: 0, timezone: 'Europe/Moscow' },
  };
  const item: Material = {
    url: 'https://authors.example/own-review', source: 'Блог',
    published_at: (scenario === 'manual' ? '2026-12-09' : demoDate) + 'T10:00:00Z',
    title: 'Butcher Hero: обзор автора', text: 'Автор сравнил урон.',
  };
  let canUpdate = false;
  let resume!: () => void;
  const wait = new Promise<void>(resolve => { resume = resolve; });
  const collect: Collect = async () => {
    if (canUpdate) {
      await wait;
      return [[], [{ name: 'Блог', status: 'unavailable', detail: 'Нет ответа' }]];
    }
    if (live) return [[], [{ name: 'Блог', status: 'ok', detail: '' }]];
    return [[item], [{ name: 'Блог', status: 'fixture', detail: 'Демо' }]];
  };
  const digest = new Digest(options.databasePath, options.mode, collect,
    async () => ({ title: item.title, summary: item.text! }), options.config);
  const module = AppModule.register(options);
  module.providers = [...(module.providers ?? []), { provide: Digest, useValue: digest }];
  const app = await NestFactory.create(module, { logger: false, abortOnError: false });
  await app.listen(options.port, options.host);
  canUpdate = scenario === 'manual';
  process.on('message', message => {
    if (message === 'close') {
      resume();
      void app.close().then(() => process.disconnect());
    }
    if (message === 'resume') {
      resume();
      setImmediate(() => process.send?.('resumed'));
    }
  });
  process.send?.(await app.getUrl());
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
  process.disconnect();
});
