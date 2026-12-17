import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { CONFIG } from '../../../config';
import {
  INormalizedSchedule,
  IPowerScheduleFetchResult,
  PowerScheduleProviderId,
  type IScheduleItemHours,
} from '../../power-schedule/interfaces/schedule.interface';
import { BasePowerScheduleProvider } from '../../power-schedule/base/base-power-schedule-provider';
import { PowerScheduleOrchestratorService } from '../../power-schedule/services/power-schedule-orchestrator.service';
import { normalizeScheduleDate } from '../../power-schedule/helpers/normalize-schedule-date.helper';
import { BotService } from '../../bot/services/bot.service';
import { PowerScheduleConfigService } from '../../power-schedule/services/power-schedule-config.service';
import { BotMessageText } from '../../bot/helpers/bot-message-text.helper';
import {
  normalizeYasnoSlots,
  YasnoSlot,
} from '../helpers/yasno-normalize.helper';

const YASNO_API = 'https://app.yasno.ua/api/blackout-service/public/shutdowns';

interface YasnoIdValue {
  id: number;
  value: string;
}

interface YasnoGroupResponse {
  group: number;
  subgroup: number;
}

interface YasnoDaySchedule {
  slots: YasnoSlot[];
  date: string;
  status: 'ScheduleApplies' | 'EmergencyShutdowns';
}

interface YasnoGroupSchedule {
  today?: YasnoDaySchedule;
  tomorrow?: YasnoDaySchedule;
  updatedOn?: string;
}

type YasnoPlannedOutages = Record<string, YasnoGroupSchedule>;

interface YasnoPlannedOutagesResponse {
  planned: YasnoPlannedOutages;
  headers: Record<string, unknown>;
}

/** Response headers that tell which server or cache answered, logged to tell apart responses that disagree. */
const LOGGED_RESPONSE_HEADERS = [
  'date',
  'age',
  'etag',
  'last-modified',
  'cache-control',
  'x-cache',
  'cf-cache-status',
  'cf-ray',
  'server',
  'via',
  'x-served-by',
  'x-request-id',
];

@Injectable()
export class YasnoScheduleService
  extends BasePowerScheduleProvider
  implements OnApplicationBootstrap, OnModuleDestroy
{
  protected readonly logger = new Logger(YasnoScheduleService.name);
  protected readonly pollIntervalMs = CONFIG.yasno.pollIntervalMs;
  protected readonly providerId = PowerScheduleProviderId.Yasno;
  private readonly regionId = CONFIG.yasno.regionId;
  private readonly dsoId = CONFIG.yasno.dsoId;
  private readonly streetQuery = CONFIG.yasno.street;
  private readonly buildingQuery = CONFIG.yasno.building;
  private readonly fallbackBuildingQuery = CONFIG.yasno.fallbackBuilding;
  private readonly newestUpdatedOnByGroupKey = new Map<string, number>();
  private lastGroupScheduleJson?: string;

  constructor(
    private readonly httpService: HttpService,
    powerScheduleOrchestrator: PowerScheduleOrchestratorService,
    botService: BotService,
    powerScheduleConfigService: PowerScheduleConfigService,
  ) {
    super(powerScheduleOrchestrator, botService, powerScheduleConfigService);
  }

  protected override shouldSkipSchedule(_scheduleItemHours: IScheduleItemHours): boolean {
    return false;
  }

  override async fetchSchedules(): Promise<IPowerScheduleFetchResult> {
    const groupKey = await this.resolveGroupKey();
    if (!groupKey) {
      return { schedules: [], isEmergencyShutdowns: null };
    }

    const { planned, headers } = await this.fetchPlannedOutages();
    const groupSchedule = planned[groupKey];
    if (!groupSchedule) {
      this.logger.error(`Yasno: No schedule for group ${groupKey} in planned-outages`);
      this.logger.debug(planned);
      void this.botService.sendMessageToOwner(new BotMessageText(`Yasno: No schedule for group ${groupKey} in planned-outages`));
      return { schedules: [], isEmergencyShutdowns: null };
    }

    this.logGroupScheduleIfChanged(groupKey, groupSchedule, headers);
    if (this.isOlderThanSeen(groupKey, groupSchedule)) {
      return { schedules: [], isEmergencyShutdowns: null };
    }

    const schedules: INormalizedSchedule[] = [];

    for (const day of ['today', 'tomorrow'] as const) {
      const dayData = groupSchedule[day];
      if (
        !dayData
        || dayData.status !== 'ScheduleApplies'
        || !dayData.slots?.length
      ) {
        continue;
      }

      const hours = normalizeYasnoSlots(dayData.slots);
      const date = normalizeScheduleDate(new Date(dayData.date));
      schedules.push({ date, hours, groupKey });
    }

    const todayStatus = groupSchedule.today?.status;
    const isEmergencyShutdowns = todayStatus ? todayStatus === 'EmergencyShutdowns' : null;
    const emergencyShutdownsUpdatedAt = groupSchedule.updatedOn ? new Date(groupSchedule.updatedOn) : undefined;

    return { schedules, isEmergencyShutdowns, emergencyShutdownsUpdatedAt, emergencyShutdownsGroupKey: groupKey };
  }

  /**
   * Logs the group's schedule and the response headers whenever the schedule differs from the previous
   * response, so responses that alternate between versions show which server or cache sent each one.
   */
  private logGroupScheduleIfChanged(
    groupKey: string,
    groupSchedule: YasnoGroupSchedule,
    headers: Record<string, unknown>,
  ): void {
    const groupScheduleJson = JSON.stringify(groupSchedule);
    if (groupScheduleJson === this.lastGroupScheduleJson) {
      return;
    }
    this.lastGroupScheduleJson = groupScheduleJson;

    const loggedHeaders = Object.fromEntries(
      LOGGED_RESPONSE_HEADERS
        .filter((name) => headers[name] !== undefined)
        .map((name) => [name, headers[name]]),
    );
    this.logger.debug(
      `Yasno: Group ${groupKey} schedule differs from previous response: ${groupScheduleJson}, headers: ${JSON.stringify(loggedHeaders)}`,
    );
  }

  /**
   * Whether the response was updated earlier than one already seen for the group. Yasno sometimes answers
   * from an out-of-date copy, and acting on it would announce an old schedule as a new one.
   */
  private isOlderThanSeen(groupKey: string, groupSchedule: YasnoGroupSchedule): boolean {
    const updatedOn = groupSchedule.updatedOn ? new Date(groupSchedule.updatedOn).getTime() : NaN;
    if (Number.isNaN(updatedOn)) {
      return false;
    }

    const newestUpdatedOn = this.newestUpdatedOnByGroupKey.get(groupKey);
    if (newestUpdatedOn !== undefined && updatedOn < newestUpdatedOn) {
      this.logger.debug(
        `Yasno: Ignoring response for group ${groupKey} updated ${groupSchedule.updatedOn}, older than ${new Date(newestUpdatedOn).toISOString()}`,
      );
      return true;
    }

    this.newestUpdatedOnByGroupKey.set(groupKey, updatedOn);
    return false;
  }

  private async resolveGroupKey(): Promise<string | null> {
    const streetId = await this.resolveStreetId();
    if (!streetId) {
      return null;
    }

    const houseId = await this.resolveHouseId(streetId);
    if (!houseId) {
      return null;
    }

    const group = await this.fetchGroup(streetId, houseId);
    if (!group) {
      return null;
    }

    return `${group.group}.${group.subgroup}`;
  }

  private async resolveStreetId(): Promise<number | null> {
    const url = `${YASNO_API}/addresses/v2/streets`;
    const { data } = await firstValueFrom(
      this.httpService.get<YasnoIdValue[]>(url, {
        params: {
          regionId: this.regionId,
          query: this.streetQuery,
          dsoId: this.dsoId,
        },
      }),
    );

    const match = data?.[0];
    if (!match) {
      this.logger.error(`Yasno: Street not found for query "${this.streetQuery}"`);
      this.logger.debug(data);
      void this.botService.sendMessageToOwner(new BotMessageText(`Yasno: Street not found for query "${this.streetQuery}"`));
      return null;
    }

    return match.id;
  }

  private async resolveHouseId(streetId: number): Promise<number | null> {
    let houseId = await this.fetchHouseId(streetId, this.buildingQuery);
    if (!houseId) {
      houseId = await this.fetchHouseId(streetId, this.fallbackBuildingQuery);
    }

    if (!houseId) {
      this.logger.warn(`Yasno: House not found for street ${streetId}, query "${this.buildingQuery}", fallback query "${this.fallbackBuildingQuery}"`);
      void this.botService.sendMessageToOwner(new BotMessageText(`Yasno: House not found for street ${streetId}, query "${this.buildingQuery}", fallback query "${this.fallbackBuildingQuery}"`));
    }

    return houseId || null;
  }

  private async fetchGroup(
    streetId: number,
    houseId: number,
  ): Promise<YasnoGroupResponse | null> {
    const url = `${YASNO_API}/addresses/v2/group`;
    const { data } = await firstValueFrom(
      this.httpService.get<YasnoGroupResponse>(url, {
        params: {
          regionId: this.regionId,
          streetId,
          houseId,
          dsoId: this.dsoId,
        },
      }),
    );
    return data ?? null;
  }

  private async fetchPlannedOutages(): Promise<YasnoPlannedOutagesResponse> {
    const url = `${YASNO_API}/regions/${this.regionId}/dsos/${this.dsoId}/planned-outages`;
    const { data, headers } = await firstValueFrom(
      this.httpService.get<YasnoPlannedOutages>(url),
    );
    return { planned: data ?? {}, headers };
  }

  private async fetchHouseId(streetId: number, buildingQuery: string): Promise<number | null> {
    const url = `${YASNO_API}/addresses/v2/houses`;
    const { data } = await firstValueFrom(
      this.httpService.get<YasnoIdValue[]>(url, {
        params: {
          regionId: this.regionId,
          streetId,
          query: buildingQuery,
          dsoId: this.dsoId,
        },
      }),
    );

    return data?.[0]?.id;
  }
}
