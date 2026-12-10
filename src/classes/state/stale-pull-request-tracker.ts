import {createHash} from 'crypto';
import * as core from '@actions/core';
import {cleanLabel} from '../../functions/clean-label.js';
import {IStalePullRequestCacheStorage} from '../../interfaces/state/stale-pull-request-cache-storage.js';
import {IStalePullRequestSnapshot} from '../../interfaces/state/stale-pull-request-snapshot.js';
import {IStalePullRequestTracker} from '../../interfaces/state/stale-pull-request-tracker.js';
import {isValidHeadSha} from '../../functions/is-valid-head-sha.js';

const VERSION = 1;

const hash = (value: string): string =>
  createHash('sha256').update(value).digest('hex').slice(0, 20);

export class StalePullRequestTracker implements IStalePullRequestTracker {
  private readonly repository: string;
  private readonly workflow: string;
  private readonly prefix: string;
  private readonly observedPullRequests = new Map<string, boolean>();

  constructor(
    private readonly storage: IStalePullRequestCacheStorage,
    repository: string,
    workflow: string,
    branch = process.env.GITHUB_REF || 'local-ref'
  ) {
    this.repository = repository.toLowerCase();
    this.workflow = workflow;
    this.prefix = `stale-pr-heads-v${VERSION}-${hash(
      `${this.repository}:${workflow}:${branch}`
    )}`;
  }

  async get(
    pullNumber: number,
    staleLabel: string,
    staleLabelDate: string
  ): Promise<IStalePullRequestSnapshot | undefined> {
    let serialized: string | undefined;
    try {
      serialized = await this.storage.restore(
        this._episodeKey(pullNumber, staleLabel, staleLabelDate)
      );
    } catch (error) {
      core.warning(
        `Could not read stale PR head state for PR #${pullNumber}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return undefined;
    }
    if (serialized === undefined) {
      return undefined;
    }

    try {
      const value: unknown = JSON.parse(serialized);
      if (
        typeof value !== 'object' ||
        value === null ||
        !('version' in value) ||
        value.version !== VERSION ||
        !('headSha' in value) ||
        !isValidHeadSha(value.headSha) ||
        !('pullNumber' in value) ||
        value.pullNumber !== pullNumber ||
        !('repository' in value) ||
        value.repository !== this.repository ||
        !('staleLabel' in value) ||
        value.staleLabel !== cleanLabel(staleLabel) ||
        !('staleLabelDate' in value) ||
        value.staleLabelDate !== staleLabelDate ||
        !('workflow' in value) ||
        value.workflow !== this.workflow
      ) {
        core.warning(
          `Ignoring invalid stale PR head state for PR #${pullNumber}`
        );
        return undefined;
      }

      return {
        headSha: value.headSha,
        pullNumber: value.pullNumber,
        repository: value.repository,
        staleLabel: value.staleLabel,
        staleLabelDate: value.staleLabelDate,
        workflow: value.workflow
      };
    } catch (error) {
      core.warning(
        `Ignoring unreadable stale PR head state for PR #${pullNumber}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return undefined;
    }
  }

  async save(
    pullNumber: number,
    staleLabel: string,
    staleLabelDate: string,
    headSha: string
  ): Promise<boolean> {
    if (!isValidHeadSha(headSha) || Number.isNaN(Date.parse(staleLabelDate))) {
      core.warning(
        `Refusing to save invalid stale PR head state for PR #${pullNumber}`
      );
      return false;
    }
    const key = this._episodeKey(pullNumber, staleLabel, staleLabelDate);
    const serialized = JSON.stringify({
      version: VERSION,
      headSha,
      pullNumber,
      repository: this.repository,
      staleLabel: cleanLabel(staleLabel),
      staleLabelDate,
      workflow: this.workflow
    });
    let saved: boolean;
    try {
      saved = await this.storage.save(key, serialized);
    } catch (error) {
      core.warning(
        `Could not save stale PR head state for PR #${pullNumber}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return false;
    }
    if (!saved) {
      return false;
    }

    return true;
  }

  async remove(
    pullNumber: number,
    staleLabel: string,
    staleLabelDate: string
  ): Promise<void> {
    try {
      const deleted = await this.storage.delete(
        this._episodeKey(pullNumber, staleLabel, staleLabelDate)
      );
      if (!deleted) {
        core.warning(
          `Could not remove stale PR head state for PR #${pullNumber}`
        );
      }
    } catch (error) {
      core.warning(
        `Could not remove stale PR head state for PR #${pullNumber}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  observe(pullNumber: number, isStale: boolean, staleLabel: string): void {
    this.observedPullRequests.set(
      this._pullRequestLabelKey(pullNumber, staleLabel),
      isStale
    );
  }

  async prune(): Promise<void> {
    const keys = await this.storage.listKeys(this.prefix);
    if (!keys) {
      return;
    }

    const stalePullRequestCacheKey =
      /^stale-pr-heads-v1-[a-f0-9]{20}-pr-(\d+)-label-([a-f0-9]{20})-episode-[a-f0-9]{20}$/;

    for (const key of keys) {
      const match = key.match(stalePullRequestCacheKey);
      if (
        match &&
        this.observedPullRequests.get(`${match[1]}:${match[2]}`) !== true
      ) {
        try {
          const deleted = await this.storage.delete(key);
          if (deleted) {
            core.info(
              `Removed stale PR head state for PR #${match[1]} because the stale label is no longer present`
            );
          } else {
            core.warning(
              `Could not prune stale PR head cache entry for PR #${match[1]}`
            );
          }
        } catch (error) {
          core.warning(
            `Could not prune stale PR head cache entry: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
      }
    }
  }

  private _episodeKey(
    pullNumber: number,
    staleLabel: string,
    staleLabelDate: string
  ): string {
    return `${this._labelPrefix(pullNumber, staleLabel)}episode-${hash(
      staleLabelDate
    )}`;
  }

  private _labelPrefix(pullNumber: number, staleLabel: string): string {
    return `${this.prefix}-pr-${pullNumber}-label-${hash(
      cleanLabel(staleLabel)
    )}-`;
  }

  private _pullRequestLabelKey(pullNumber: number, staleLabel: string): string {
    return `${pullNumber}:${hash(cleanLabel(staleLabel))}`;
  }
}
