import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Config, Mode } from './contracts';
import { defaultTimezone, isDate, type ScheduleTime } from './time';

export const DIGEST_SETTINGS = Symbol('DIGEST_SETTINGS');

export interface Settings {
  config: Config;
  mode: Mode;
  databasePath: string;
  fixturePath: string;
  host: string;
  port: number;
  schedule: ScheduleTime;
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const root = resolve(__dirname, '../..');
  const mode = env.DIGEST_MODE ?? 'demo';
  if (mode !== 'demo' && mode !== 'live') throw new RangeError('DIGEST_MODE должен быть demo или live.');
  const configPath = env.DIGEST_CONFIG_PATH ?? resolve(root, 'config.json');
  const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('Конфигурация должна содержать JSON-объект.');
  }
  const config = parsed as Config;
  const timezone = config.timezone ?? defaultTimezone;
  new Intl.DateTimeFormat('en', { timeZone: timezone });
  const hour = config.schedule_hour ?? 9;
  const minute = config.schedule_minute ?? 0;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new RangeError('Расписание должно содержать время от 00:00 до 23:59.');
  }
  const demoArchiveDays = config.demo_archive_days ?? 1;
  if (mode === 'demo' && (!isDate(config.demo_date) || !Number.isInteger(demoArchiveDays) || demoArchiveDays < 1)) {
    throw new RangeError('Для деморежима укажите корректные demo_date и demo_archive_days.');
  }
  const port = Number(env.PORT ?? 3001);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError('PORT должен быть числом от 0 до 65535.');
  }
  return {
    mode, config, port, host: env.HOST ?? '127.0.0.1', schedule: { hour, minute, timezone },
    databasePath: resolve(env.DIGEST_DB_PATH ?? resolve(root, 'data', mode + '.sqlite3')),
    fixturePath: resolve(env.DIGEST_FIXTURE_PATH ?? resolve(root, 'fixtures', 'demo.json')),
  };
}
