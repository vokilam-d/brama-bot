import { Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import {
  INormalizedSchedule,
  IPowerScheduleFetchResult,
  IScheduleItemHours,
  PowerScheduleProviderId,
} from '../interfaces/schedule.interface';
import { PowerScheduleOrchestratorService } from '../services/power-schedule-orchestrator.service';
import { normalizeScheduleDate } from '../helpers/normalize-schedule-date.helper';
import { BotService } from '../../bot/services/bot.service';
import { PowerScheduleConfigService } from '../services/power-schedule-config.service';
import { BotMessageText } from '../../bot/helpers/bot-message-text.helper';

/** Failed polls in a row after which the owner is told, once per failure streak. */
const CONSECUTIVE_ERROR_THRESHOLD = 3;

export abstract class BasePowerScheduleProvider implements OnApplicationBootstrap, OnModuleDestroy {
  protected abstract readonly logger: Logger;
  protected abstract readonly pollIntervalMs: number;
  protected abstract readonly providerId: PowerScheduleProviderId;

  protected readonly lastScheduleHashes = new Map<string, string>();
  /** Failed polls in a row; the owner is told at the threshold, and again once a poll succeeds. */
  private consecutiveErrorCount = 0;
  /** How many failed polls of the current streak had each error message. */
  private readonly errorCountsByMessage = new Map<string, number>();
  /** The error the owner was told about at the threshold, set until the streak ends. */
  private reportedErrorMessage?: string;
  private isEmergencyShutdowns?: boolean;
  /**
   * Whether a poll has fetched schedules since the app started. The first one starts with empty
   * `lastScheduleHashes` and `isEmergencyShutdowns`, so it reports everything it sees, most of it
   * already processed before the restart.
   */
  private hasPolled = false;
  private pollTimer?: NodeJS.Timeout;
  private pollLoopCount = 0;
  /**
   * Id of the running poll loop, set from the moment it starts, also while its first poll is in flight.
   * A loop whose id is no longer this one stops after its current poll, so restarting polling while a poll
   * is in flight never leaves two loops running.
   */
  private activePollLoopId?: number;

  constructor(
    protected readonly powerScheduleOrchestrator: PowerScheduleOrchestratorService,
    protected readonly botService: BotService,
    protected readonly powerScheduleConfigService: PowerScheduleConfigService,
  ) {}

  getId(): string {
    return this.providerId;
  }

  abstract fetchSchedules(): Promise<IPowerScheduleFetchResult>;

  protected abstract shouldSkipSchedule(scheduleItemHours: IScheduleItemHours): boolean;

  protected hashSchedule(hours: IScheduleItemHours): string {
    return JSON.stringify(hours);
  }

  protected getDateIso(schedule: INormalizedSchedule): string {
    return normalizeScheduleDate(schedule.date).toISOString();
  }

  async getScheduleForDate(date: Date): Promise<INormalizedSchedule | null> {
    try {
      const { schedules } = await this.fetchSchedules();
      const targetIso = normalizeScheduleDate(date).toISOString();
      const match = schedules.find((s) => {
        return normalizeScheduleDate(s.date).toISOString() === targetIso;
      });
      return match ?? null;
    } catch (error) {
      this.handleError(error, `${this.providerId}: getScheduleForDate failed`);
      return null;
    }
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.pollIntervalMs) {
      this.logger.warn(`${this.providerId} polling disabled (interval is falsy)`);
      return;
    }
    this.powerScheduleConfigService.events.on('configUpdated', () => {
      this.applyScheduleProviderEnabled();
    });
    this.applyScheduleProviderEnabled();
  }

  onModuleDestroy(): void {
    this.stopPolling();
  }

  private applyScheduleProviderEnabled(): void {
    const enabled = this.powerScheduleConfigService.isProviderEnabled(this.providerId);
    if (enabled && this.activePollLoopId === undefined) {
      this.activePollLoopId = ++this.pollLoopCount;
      this.logger.debug(`${this.providerId} provider enabled, starting schedule polling (pollLoopId=${this.activePollLoopId})`);
      void this.schedulePollAndNotify(this.activePollLoopId);
    } else if (!enabled && this.activePollLoopId !== undefined) {
      this.logger.debug(`${this.providerId} provider disabled, stopping schedule polling (pollLoopId=${this.activePollLoopId})`);
      this.stopPolling();
    }
  }

  private stopPolling(): void {
    clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    this.activePollLoopId = undefined;
  }

  private async schedulePollAndNotify(pollLoopId: number): Promise<void> {
    if (pollLoopId !== this.activePollLoopId) {
      return;
    }
    if (!this.powerScheduleConfigService.isProviderEnabled(this.providerId)) {
      this.stopPolling();
      return;
    }
    await this.pollAndNotify(pollLoopId);
    if (pollLoopId !== this.activePollLoopId) {
      return;
    }
    this.pollTimer = setTimeout(() => this.schedulePollAndNotify(pollLoopId), this.pollIntervalMs);
  }

  private async pollAndNotify(pollLoopId: number): Promise<void> {
    try {
      const {
        schedules,
        isEmergencyShutdowns,
        emergencyShutdownsUpdatedAt,
        emergencyShutdownsGroupKey,
      } = await this.fetchSchedules();
      this.endErrorStreak();
      const isFirstPoll = !this.hasPolled;
      this.hasPolled = true;
      await this.handleEmergencyShutdowns(
        isEmergencyShutdowns,
        emergencyShutdownsUpdatedAt ?? new Date(),
        emergencyShutdownsGroupKey,
        isFirstPoll,
      );
      for (const schedule of schedules) {
        const dateIso = this.getDateIso(schedule);
        if (this.shouldSkipSchedule(schedule.hours)) {
          this.lastScheduleHashes.delete(dateIso);
          continue;
        }

        const hash = this.hashSchedule(schedule.hours);
        if (this.lastScheduleHashes.get(dateIso) === hash) {
          continue;
        }

        try {
          this.logger.debug(`Sending ${this.providerId} schedule for ${dateIso} (pollLoopId=${pollLoopId})`);
          await this.powerScheduleOrchestrator.onScheduleChange(
            this.providerId,
            schedule.date,
            schedule,
            isFirstPoll,
          );
          this.lastScheduleHashes.set(dateIso, hash);
        } catch (error) {
          this.handleError(
            error,
            `${this.providerId}: Failed to notify orchestrator for ${dateIso}`,
          );
        }
      }
    } catch (error) {
      this.recordPollError(error);
    }
  }

  /** Counts a failed poll, telling the owner only when the streak reaches the threshold. */
  private recordPollError(error: Error): void {
    const message = error.message ?? String(error);
    this.consecutiveErrorCount++;
    this.errorCountsByMessage.set(message, (this.errorCountsByMessage.get(message) ?? 0) + 1);

    const description = `${this.providerId}: Failed to fetch schedule (${this.consecutiveErrorCount} polls in a row)`;
    if (this.consecutiveErrorCount === CONSECUTIVE_ERROR_THRESHOLD) {
      this.reportedErrorMessage = message;
      this.handleError(error, description);
    } else {
      this.logger.error(`${description}: ${error.stack ?? message}`);
    }
  }

  /**
   * Ends the failure streak on a successful poll. If the owner was told about it, tells them it is
   * resolved, with the streak's other errors, each with the number of polls that failed with it.
   */
  private endErrorStreak(): void {
    if (this.reportedErrorMessage !== undefined) {
      const text = new BotMessageText(
        `${this.providerId}: Fetching schedule resolved after ${this.consecutiveErrorCount} failed polls`,
      );
      const otherErrors = [...this.errorCountsByMessage].filter(([message]) => message !== this.reportedErrorMessage);
      if (otherErrors.length) {
        text.newLine().addLine(`Other errors:`);
        otherErrors.forEach(([message, count]) => text.addLine(`- ${message} (${count} polls)`));
      }
      void this.botService.sendMessageToOwner(text);
    }
    this.consecutiveErrorCount = 0;
    this.errorCountsByMessage.clear();
    this.reportedErrorMessage = undefined;
  }

  /** Passes emergency shutdowns state changes to the orchestrator, which decides whether to send. */
  private async handleEmergencyShutdowns(
    isActive: boolean | null,
    updatedAt: Date,
    groupKey: string | undefined,
    isFirstPoll: boolean,
  ): Promise<void> {
    if (isActive === null || isActive === this.isEmergencyShutdowns) {
      return;
    }

    try {
      await this.powerScheduleOrchestrator.onEmergencyShutdownsChange(
        this.providerId,
        isActive,
        updatedAt,
        groupKey,
        isFirstPoll,
      );
      this.isEmergencyShutdowns = isActive;
    } catch (error) {
      this.handleError(error, `${this.providerId}: Failed to handle emergency shutdowns change`);
    }
  }

  private handleError(error: Error, description: string): void {
    const message = error.message ?? String(error);
    const stackOrMessage = error.stack ?? message;
    this.logger.error(`${description}: ${stackOrMessage}`);
    void this.botService.sendMessageToOwner(new BotMessageText(`${description}: ${message}`));
  }
}
