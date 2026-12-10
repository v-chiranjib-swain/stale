export interface IStalePullRequestSnapshot {
  headSha: string;
  pullNumber: number;
  repository: string;
  staleLabel: string;
  staleLabelDate: string;
  workflow: string;
}
