import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule, createDigest } from './app';
import { loadSettings } from './settings';

async function main(): Promise<void> {
  const settings = loadSettings();
  if (process.argv.includes('--once')) {
    const release = await createDigest(settings).run();
    process.stdout.write(JSON.stringify(release) + '\n');
    if (release.status === 'failed') process.exitCode = 1;
    return;
  }

  const app = await NestFactory.create(AppModule.register(settings), { abortOnError: false });
  app.enableShutdownHooks();
  await app.listen(settings.port, settings.host);
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Не удалось запустить дайджест.');
  process.exitCode = 1;
});
