import {
  Controller, Get, Header, HttpCode, HttpException, HttpStatus, Inject, Injectable, Logger, Module, Post, Query, Req,
  type DynamicModule, type OnApplicationBootstrap, type OnModuleDestroy,
} from '@nestjs/common';
import { Cron, ScheduleModule } from '@nestjs/schedule';
import { Digest, RunBusy } from './digest';
import { buildAnalyzeEditorial, buildCollect, buildSummarize } from './integrations';
import { DIGEST_SETTINGS, type Settings } from './settings';
import { dueDate, isDate, shiftDate } from './time';

export function createDigest(settings: Settings): Digest {
  const { databasePath, mode, config, fixturePath } = settings;
  return new Digest(databasePath, mode, buildCollect(mode, config, fixturePath), buildSummarize(mode, config), config,
    undefined, buildAnalyzeEditorial(mode, config));
}

@Injectable()
class DigestApplication implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DigestApplication.name);
  private running: Promise<void> | null = null;
  private failed = false;
  private stopping = false;
  private generation = 0;
  private lastScheduledAttempt: string | null = null;

  constructor(
    private readonly digest: Digest,
    @Inject(DIGEST_SETTINGS) private readonly settings: Settings,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.settings.mode === 'demo') {
      if (this.digest.lastRunDate() !== null) return;
      const { demo_date: latest, demo_archive_days: days = 1 } = this.settings.config;
      if (!latest) return;
      for (let offset = days - 1; offset >= 0; offset--) {
        await this.digest.run(shiftDate(latest, -offset));
      }
    } else {
      this.checkSchedule();
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    await this.running;
  }

  start(scheduledDay?: string): boolean {
    if (this.running || this.stopping) return false;
    try {
      const run = scheduledDay ? this.digest.runScheduled(scheduledDay) : this.digest.run();
      if (!run) return false;
      this.failed = false;
      this.running = run.then(
        () => undefined,
        error => {
          this.failed = true;
          this.logger.error('Сбой при обновлении выпуска', error);
        },
      ).finally(() => {
        this.running = null;
        this.generation++;
      });
      return true;
    } catch (error) {
      if (error instanceof RunBusy) return false;
      throw error;
    }
  }

  @Cron('*/15 * * * * *')
  checkSchedule(): void {
    if (this.settings.mode !== 'live' || this.stopping) return;
    try {
      const previous = [this.lastScheduledAttempt, this.digest.lastRunDate()]
        .filter((day): day is string => day !== null).sort().at(-1) ?? null;
      const day = dueDate(new Date(), this.settings.schedule, previous);
      if (day && this.start(day)) this.lastScheduledAttempt = day;
    } catch (error) {
      this.logger.error('Сбой при проверке расписания', error);
    }
  }

  state(selected?: string) {
    const { timezone, hour, minute } = this.settings.schedule;
    const status = this.running ? 'running' : this.failed ? 'error' : 'idle';
    const time = String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
    return {
      ...this.digest.state(selected),
      run: { status, generation: this.generation },
      schedule: this.settings.mode === 'live' ? { time, timezone } : null,
      timezone,
    };
  }
}

interface ApiRequest {
  headers: Record<string, string | string[] | undefined>;
  socket: { localPort?: number };
}

@Controller()
class DigestController {
  private readonly logger = new Logger(DigestController.name);

  constructor(
    private readonly digest: DigestApplication,
    @Inject(DIGEST_SETTINGS) private readonly settings: Settings,
  ) {}

  @Get('health')
  @Header('Cache-Control', 'no-store')
  health() {
    return { status: 'ok' };
  }

  @Get('api/state')
  @Header('Cache-Control', 'no-store')
  state(@Query('date') date: unknown, @Req() request: ApiRequest) {
    if (!this.validHost(request)) {
      throw new HttpException({ error: 'Доступ разрешён по локальному адресу.' }, HttpStatus.FORBIDDEN);
    }
    if (date !== undefined && !isDate(date)) {
      throw new HttpException({ error: 'Укажите дату в формате ГГГГ-ММ-ДД.' }, HttpStatus.BAD_REQUEST);
    }
    try {
      return this.digest.state(date);
    } catch (error) {
      this.logger.error('Сбой при чтении архива', error);
      throw new HttpException({ error: 'Не удалось прочитать выпуски.' }, HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  @Post('api/runs')
  @HttpCode(HttpStatus.ACCEPTED)
  @Header('Cache-Control', 'no-store')
  run(@Req() request: ApiRequest) {
    const origin = request.headers.origin;
    const fetchSite = request.headers['sec-fetch-site'];
    const sameOrigin = (origin === undefined || origin === 'http://' + request.headers.host)
      && (fetchSite === undefined || fetchSite === 'same-origin' || fetchSite === 'none');
    if (!this.validHost(request) || !sameOrigin) {
      throw new HttpException({ error: 'Запустите обновление со страницы дайджеста.' }, HttpStatus.FORBIDDEN);
    }
    if (this.digest.start()) return { status: 'running' };
    throw new HttpException({ status: 'running', error: 'Обновление уже выполняется.' }, HttpStatus.CONFLICT);
  }

  private validHost(request: ApiRequest): boolean {
    const supplied = request.headers.host;
    const port = request.socket.localPort;
    if (typeof supplied !== 'string' || port === undefined) return false;
    const bound = this.settings.host.toLowerCase();
    const configured = bound.includes(':') && !bound.startsWith('[') ? '[' + bound + ']' : bound;
    const hosts = ['localhost', '127.0.0.1', '[::1]', configured];
    if (bound === '0.0.0.0' || bound === '::') hosts.push('backend');
    const actual = supplied.toLowerCase();
    return hosts.some(host => actual === `${host}:${port}` || (port === 80 && actual === host));
  }
}

@Module({
  imports: [ScheduleModule.forRoot()],
  controllers: [DigestController],
  providers: [DigestApplication],
})
export class AppModule {
  static register(settings: Settings): DynamicModule {
    return {
      module: AppModule,
      providers: [
        { provide: DIGEST_SETTINGS, useValue: settings },
        { provide: Digest, useFactory: createDigest, inject: [DIGEST_SETTINGS] },
      ],
    };
  }
}
