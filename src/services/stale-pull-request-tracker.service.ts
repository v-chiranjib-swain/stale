import * as core from '@actions/core';
import {context} from '@actions/github';
import {StalePullRequestCacheStorage} from '../classes/state/stale-pull-request-cache-storage.js';
import {StalePullRequestTracker} from '../classes/state/stale-pull-request-tracker.js';
import {IStalePullRequestTracker} from '../interfaces/state/stale-pull-request-tracker.js';

export const getStalePullRequestWorkflowIdentity = (
  env: NodeJS.ProcessEnv = process.env
): string => env.GITHUB_WORKFLOW_REF || env.GITHUB_WORKFLOW || 'local-workflow';

export const getStalePullRequestTracker = (
  debugOnly: boolean
): IStalePullRequestTracker | undefined => {
  if (debugOnly) {
    return undefined;
  }
  const repository = `${context.repo.owner}/${context.repo.repo}`;
  if (!process.env.GITHUB_WORKFLOW_REF) {
    core.warning(
      'GITHUB_WORKFLOW_REF is unavailable; stale PR head state is isolated by workflow name only, so workflows with matching names can share state'
    );
  }
  const workflow = getStalePullRequestWorkflowIdentity();
  const branch = process.env.GITHUB_REF || 'local-ref';
  return new StalePullRequestTracker(
    new StalePullRequestCacheStorage(
      `${repository}:${workflow}:${branch}`,
      branch
    ),
    repository,
    workflow,
    branch
  );
};
