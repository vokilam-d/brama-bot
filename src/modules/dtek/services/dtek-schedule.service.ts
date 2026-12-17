import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { CONFIG } from '../../../config';
import { BotService } from '../../bot/services/bot.service';
import { BasePowerScheduleProvider } from '../../power-schedule/base/base-power-schedule-provider';
import { normalizeScheduleDate } from '../../power-schedule/helpers/normalize-schedule-date.helper';
import {
  INormalizedSchedule,
  IPowerScheduleFetchResult,
  PowerScheduleProviderId,
  type IScheduleItemHours
} from '../../power-schedule/interfaces/schedule.interface';
import { PowerScheduleConfigService } from '../../power-schedule/services/power-schedule-config.service';
import { PowerScheduleOrchestratorService } from '../../power-schedule/services/power-schedule-orchestrator.service';
import { PuppeteerService } from '../../puppeteer/services/puppeteer.service';
import {
  DtekSlotValue,
  isAllPowerOn,
  normalizeDtekDaySlots,
} from '../helpers/dtek-normalize.helper';

type DisconSchedule = {
  form: {
    find: (sel: string) => {
      val: (v?: string) => unknown;
      prop: (name: string, val?: boolean) => unknown;
      length: number;
      append: (el: unknown) => void;
    };
    append: (el: unknown) => void;
    serializeArray: () => { name: string; value: string }[];
  };
  fact?: { update?: string };
  ajax: {
    url: string;
    obj: Record<string, unknown>;
    send: (
      success: (a: unknown) => void,
      failure: (a: unknown) => void,
    ) => void;
  };
};

type DtekFactData = Record<
  string,
  Record<string, Record<string, DtekSlotValue>>
>;

interface DtekFactPayload {
  today?: number;
  update?: string;
  data?: DtekFactData;
}

interface DtekBuildingInfo {
  sub_type: string;
  start_date: string;
  end_date: string;
  type: string;
  sub_type_reason: string[];
  voluntarily: unknown;
}

interface DtekGetHomeNumResponse {
  result: boolean;
  data?: Record<string, DtekBuildingInfo>;
  showCurOutageParam?: boolean;
  showCurSchedule?: boolean;
  showTableSchedule?: boolean;
  showTablePlan?: boolean;
  showTableFact?: boolean;
  showUserGroup?: boolean;
  updateTimestamp?: string;
}

interface DtekFetchResult {
  response: DtekGetHomeNumResponse;
  fact?: DtekFactPayload;
  isEmergencyShutdowns: boolean;
}

const INCAPSULA_WAIT_MS = 4000;
const GET_HOME_NUM_TIMEOUT_MS = 30_000;
const ERROR_EXCERPT_MAX_LENGTH = 250;
/** Text of the attention popup DTEK shows while emergency shutdowns are in effect. */
const EMERGENCY_SHUTDOWNS_TEXT = 'введені екстрені відключення електроенергії';

@Injectable()
export class DtekScheduleService
  extends BasePowerScheduleProvider
  implements OnApplicationBootstrap, OnModuleDestroy
{
  protected readonly logger = new Logger(DtekScheduleService.name);
  protected readonly pollIntervalMs = CONFIG.dtek.pollIntervalMs;
  protected readonly providerId = PowerScheduleProviderId.Dtek;
  private readonly street = CONFIG.dtek.street;
  private readonly building = CONFIG.dtek.building;
  private readonly powerSupplyFeedIndex = CONFIG.dtek.powerSupplyFeedIndex;
  private readonly fallbackPowerSupplyFeedIndex = CONFIG.dtek.fallbackPowerSupplyFeedIndex;

  private skippedDates: Set<string> = new Set();

  constructor(
    powerScheduleOrchestrator: PowerScheduleOrchestratorService,
    botService: BotService,
    powerScheduleConfigService: PowerScheduleConfigService,
    private readonly puppeteerService: PuppeteerService,
  ) {
    super(powerScheduleOrchestrator, botService, powerScheduleConfigService);
  }

  protected override shouldSkipSchedule(_hours: IScheduleItemHours): boolean {
    return false;
  }

  override async fetchSchedules(): Promise<IPowerScheduleFetchResult> {
    const payload = await this.fetchDtekPagePayload();
    if (!payload) {
      this.logger.warn('fetchSchedules: returning [] (no payload)');
      return { schedules: [], isEmergencyShutdowns: null };
    }

    const { response, fact, isEmergencyShutdowns } = payload;
    const subTypeReasons = response.data?.[this.building]?.sub_type_reason;
    const subTypeReason = this.resolveSubTypeReason(subTypeReasons);

    const emergencyShutdownsGroupKey = subTypeReason?.replace(/^GPV/, '');
    return { schedules: this.buildSchedules(response, fact), isEmergencyShutdowns, emergencyShutdownsGroupKey };
  }

  private buildSchedules(response: DtekGetHomeNumResponse, fact?: DtekFactPayload): INormalizedSchedule[] {
    if (!response.result) {
      this.logger.warn(`DTEK response missing result flag`);
      return [];
    }

    const buildingInfo = response.data?.[this.building];
    const groupKey = this.resolveSubTypeReason(buildingInfo?.sub_type_reason);
    if (!groupKey) {
      this.logger.warn(`DTEK response does not contain sub_type_reason for building ${this.building}`);
      return [];
    }

    if (!fact?.data) {
      this.logger.warn(`DTEK fact data is empty`);
      return [];
    }

    const schedules: INormalizedSchedule[] = [];

    Object.keys(fact.data).forEach((dateKey) => {
      const isShouldSkipEverySubType = Object.keys(fact.data[dateKey]).length
        && Object.values(fact.data[dateKey]).every(slots => isAllPowerOn(normalizeDtekDaySlots(slots)));
      if (isShouldSkipEverySubType) {
        if (!this.skippedDates.has(dateKey)) {
          this.logger.warn(`fetchSchedules: skip dateKey=${dateKey} (shouldSkipEverySubType)`);
        }

        this.skippedDates.add(dateKey);
        return;
      }

      this.skippedDates.delete(dateKey);

      const slots = fact.data[dateKey]?.[groupKey];
      if (!slots) {
        this.logger.warn(`fetchSchedules: skip dateKey=${dateKey} (no slots for groupKey)`);
        return;
      }

      const hours = normalizeDtekDaySlots(slots);
      if (!hours) {
        this.logger.warn(`fetchSchedules: skip dateKey=${dateKey} (normalizeDtekDaySlots returned null)`);
        return;
      }

      const date = this.dateFromTimestamp(dateKey);
      schedules.push({ date, hours, groupKey: groupKey.replace(/^GPV/, '') });
    });

    return schedules;
  }

  private async fetchDtekPagePayload(): Promise<DtekFetchResult | null> {
    const result = await this.puppeteerService.executeWithPage(async (page) => {
      await page.setViewport({ width: 1920, height: 1080 });
      await page.setUserAgent(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36`);
      await page.setExtraHTTPHeaders({
        'Accept-Language': 'uk-UA,uk;q=0.9,en;q=0.8',
      });
      page.setDefaultNavigationTimeout(60_000);
      await page.goto('https://www.dtek-kem.com.ua/ua/shutdowns', {
        waitUntil: 'networkidle2',
        timeout: 60_000,
      });

      await new Promise((r) => setTimeout(r, INCAPSULA_WAIT_MS));

      // Indirect eval, since variables declared with `let`/`const` are not accessible any other way
      const isDisconScheduleAvailable = await page.evaluate(() => (0, eval)('typeof DisconSchedule !== "undefined"') as boolean);
      if (!isDisconScheduleAvailable) {
        const html = await page.content();
        this.logger.error(`DisconSchedule is not available, full html: ${html}`);
        throw new Error(`DisconSchedule is not available (html excerpt=${this.excerpt(html)})`);
      }

      const isEmergencyShutdowns = await page.evaluate((text) => {
        const popupText = document.querySelector('#modal-attention')?.textContent ?? '';
        return popupText.replace(/\s+/g, ' ').toLowerCase().includes(text);
      }, EMERGENCY_SHUTDOWNS_TEXT);

      const evaluatePromise = page.evaluate(
        ({ street, maxLength }) => {
          return new Promise((resolve, reject) => {
            const ds: DisconSchedule = (0, eval)('typeof DisconSchedule !== "undefined" ? DisconSchedule : null');
            if (!ds?.ajax?.url) {
              const dsJson = JSON.stringify(ds) ?? '';
              reject(new Error(`DisconSchedule.ajax not available. (ds=${dsJson.slice(0, maxLength)})`));
              return;
            }
            ds.ajax.obj.method = 'getHomeNum';
            ds.ajax.obj.data = [
              { name: 'street', value: street },
              { name: 'updateFact', value: ds.fact?.update },
            ];
            ds.ajax.send(
              (answer) => resolve({
                response: answer as DtekGetHomeNumResponse,
                fact: ds.fact as DtekFactPayload | undefined,
              }),
              (answer) => reject(new Error((answer as { message?: string })?.message ?? 'DTEK getHomeNum failed')),
            );
          });
        },
        { street: this.street, maxLength: ERROR_EXCERPT_MAX_LENGTH },
      );

      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(
          () => reject(new Error(`DTEK getHomeNum timed out after ${GET_HOME_NUM_TIMEOUT_MS}ms`)),
          GET_HOME_NUM_TIMEOUT_MS,
        );
      });

      const payload = await Promise.race([evaluatePromise, timeoutPromise]);

      return { ...(payload as Omit<DtekFetchResult, 'isEmergencyShutdowns'>), isEmergencyShutdowns };
    });
    return result;
  }

  private excerpt(text: string): string {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    return collapsed.length > ERROR_EXCERPT_MAX_LENGTH
      ? `${collapsed.slice(0, ERROR_EXCERPT_MAX_LENGTH)}…`
      : collapsed;
  }

  private dateFromTimestamp(timestamp: string): Date {
    const numeric = Number(timestamp);
    if (Number.isNaN(numeric)) {
      return new Date();
    }

    return normalizeScheduleDate(new Date(numeric * 1000));
  }
  
  private resolveSubTypeReason(subTypeReasons: string[] | undefined): string | undefined {
    let subTypeReason = subTypeReasons?.[this.powerSupplyFeedIndex];
    if (subTypeReason === undefined) {
      subTypeReason = subTypeReasons?.[this.fallbackPowerSupplyFeedIndex];
    }
    return subTypeReason;
  }
}
