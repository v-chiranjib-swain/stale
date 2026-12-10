import {describe, expect, test} from '@jest/globals';
import {getStalePullRequestWorkflowIdentity} from '../src/services/stale-pull-request-tracker.service.js';

describe('getStalePullRequestWorkflowIdentity', (): void => {
  test('distinguishes workflow files even when their display names match', (): void => {
    expect(
      getStalePullRequestWorkflowIdentity({
        GITHUB_WORKFLOW: 'Scheduled stale action',
        GITHUB_WORKFLOW_REF:
          'owner/repo/.github/workflows/stale.yml@refs/heads/main'
      })
    ).not.toBe(
      getStalePullRequestWorkflowIdentity({
        GITHUB_WORKFLOW: 'Scheduled stale action',
        GITHUB_WORKFLOW_REF:
          'owner/repo/.github/workflows/cleanup.yml@refs/heads/main'
      })
    );
  });

  test('falls back to the workflow name when the runner does not expose a workflow ref', (): void => {
    expect(
      getStalePullRequestWorkflowIdentity({
        GITHUB_WORKFLOW: 'Scheduled stale action'
      })
    ).toBe('Scheduled stale action');
  });
});
