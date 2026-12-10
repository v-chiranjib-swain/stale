import {IStalePullRequestSnapshot} from './stale-pull-request-snapshot.js';

export interface IStalePullRequestTracker {
  get(
    pullNumber: number,
    staleLabel: string,
    staleLabelDate: string
  ): Promise<IStalePullRequestSnapshot | undefined>;
  save(
    pullNumber: number,
    staleLabel: string,
    staleLabelDate: string,
    headSha: string
  ): Promise<boolean>;
  remove(
    pullNumber: number,
    staleLabel: string,
    staleLabelDate: string
  ): Promise<void>;
  observe(pullNumber: number, isStale: boolean, staleLabel: string): void;
  prune(): Promise<void>;
}
