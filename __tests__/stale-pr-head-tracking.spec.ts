import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test
} from '@jest/globals';
import {Issue} from '../src/classes/issue.js';
import {IssuesProcessorMock} from './classes/issues-processor-mock.js';
import {DefaultProcessorOptions} from './constants/default-processor-options.js';
import {generateIssue} from './functions/generate-issue.js';
import {IIssueEvent} from '../src/interfaces/issue-event.js';
import {IStalePullRequestSnapshot} from '../src/interfaces/state/stale-pull-request-snapshot.js';
import {IStalePullRequestTracker} from '../src/interfaces/state/stale-pull-request-tracker.js';
import {IState} from '../src/interfaces/state/state.js';
import {alwaysFalseStateMock, StateMock} from './classes/state-mock.js';

const staleLabelDate = '2025-01-01T00:00:00Z';
const updatedAt = '2025-01-01T00:01:00Z';
const originalHead = 'a'.repeat(40);
const pushedHead = 'b'.repeat(40);
const activeOptions = {
  ...DefaultProcessorOptions,
  debugOnly: false,
  removePrStaleWhenUpdated: true,
  daysBeforeClose: -1
};

class MemoryTracker implements IStalePullRequestTracker {
  readonly snapshots = new Map<string, IStalePullRequestSnapshot>();
  readonly save =
    jest.fn<
      (
        pullNumber: number,
        staleLabel: string,
        date: string,
        headSha: string
      ) => Promise<boolean>
    >();
  readonly remove =
    jest.fn<
      (pullNumber: number, staleLabel: string, date: string) => Promise<void>
    >();
  readonly prune = jest.fn<() => Promise<void>>();
  readonly observe =
    jest.fn<
      (pullNumber: number, isStale: boolean, staleLabel: string) => void
    >();

  constructor() {
    this.save.mockImplementation(
      async (pullNumber, staleLabel, date, headSha): Promise<boolean> => {
        this.snapshots.set(this._key(pullNumber, staleLabel, date), {
          headSha,
          pullNumber,
          repository: 'owner/repo',
          staleLabel,
          staleLabelDate: date,
          workflow: 'test'
        });
        return true;
      }
    );
    this.remove.mockImplementation(
      async (pullNumber, staleLabel, date): Promise<void> => {
        this.snapshots.delete(this._key(pullNumber, staleLabel, date));
      }
    );
    this.prune.mockResolvedValue(undefined);
  }

  async get(
    pullNumber: number,
    staleLabel: string,
    date: string
  ): Promise<IStalePullRequestSnapshot | undefined> {
    return this.snapshots.get(this._key(pullNumber, staleLabel, date));
  }

  seed(headSha: string): void {
    this.snapshots.set(this._key(1, 'Stale', staleLabelDate), {
      headSha,
      pullNumber: 1,
      repository: 'owner/repo',
      staleLabel: 'Stale',
      staleLabelDate,
      workflow: 'test'
    });
  }

  private _key(pullNumber: number, staleLabel: string, date: string): string {
    return `${pullNumber}:${staleLabel}:${date}`;
  }
}

describe('stale PR head tracking', (): void => {
  let originalRepository: string | undefined;

  beforeEach((): void => {
    originalRepository = process.env.GITHUB_REPOSITORY;
    process.env.GITHUB_REPOSITORY = 'owner/repo';
  });

  afterEach((): void => {
    if (originalRepository === undefined) {
      delete process.env.GITHUB_REPOSITORY;
    } else {
      process.env.GITHUB_REPOSITORY = originalRepository;
    }
  });

  const buildIssue = (isStale = true, issueUpdatedAt = updatedAt): Issue => {
    return generateIssue(
      activeOptions,
      1,
      'PR activity test',
      issueUpdatedAt,
      staleLabelDate,
      false,
      true,
      isStale ? ['Stale'] : []
    );
  };

  const staleEvents = (event: string = 'labeled'): IIssueEvent[] => [
    {event, created_at: staleLabelDate, label: {name: 'Stale'}}
  ];

  const buildProcessor = (
    issue: Issue,
    tracker: MemoryTracker,
    headSha: string | undefined,
    events: IIssueEvent[] = staleEvents(),
    options = activeOptions,
    useRealPullRequestMethod = false,
    state: IState = alwaysFalseStateMock
  ): IssuesProcessorMock =>
    new IssuesProcessorMock(
      options,
      state,
      async page => (page === 1 ? [issue] : []),
      async () => [],
      async () => ({creationDate: staleLabelDate, events}),
      undefined,
      useRealPullRequestMethod
        ? undefined
        : async () =>
            headSha
              ? {
                  number: issue.number,
                  head: {sha: headSha, ref: 'branch', repo: null}
                }
              : undefined,
      tracker
    );

  test('removes stale label when an ambiguous update has a changed PR head', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead);
    const processor = buildProcessor(issue, tracker, pushedHead);
    jest
      .spyOn(processor.client.rest.issues, 'removeLabel')
      .mockResolvedValue({data: {}} as never);

    await processor.processIssues();

    expect(processor.removedLabelIssues).toHaveLength(1);
    expect(tracker.remove).toHaveBeenCalledWith(
      issue.number,
      'Stale',
      staleLabelDate
    );
  });

  test('preserves stale label when the PR head is unchanged', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead);
    const processor = buildProcessor(issue, tracker, originalHead);

    await processor.processIssues();

    expect(processor.removedLabelIssues).toHaveLength(0);
    expect(tracker.remove).not.toHaveBeenCalled();
  });

  test('compares valid hexadecimal head SHAs case-insensitively', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead.toUpperCase());
    const processor = buildProcessor(issue, tracker, originalHead);
    const remove = jest.spyOn(processor.client.rest.issues, 'removeLabel');

    await processor.processIssues();

    expect(remove).not.toHaveBeenCalled();
  });

  test('records a missing baseline and keeps stale label on the first ambiguous check', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    const processor = buildProcessor(issue, tracker, pushedHead);

    await processor.processIssues();

    expect(processor.removedLabelIssues).toHaveLength(0);
    expect(tracker.save).toHaveBeenCalledWith(
      issue.number,
      'Stale',
      staleLabelDate,
      pushedHead
    );
  });

  test('detects a later push after recording a missing baseline', async (): Promise<void> => {
    const tracker = new MemoryTracker();
    const first = buildProcessor(buildIssue(), tracker, pushedHead);
    await first.processIssues();

    const later = buildProcessor(buildIssue(), tracker, 'c'.repeat(40));
    const remove = jest
      .spyOn(later.client.rest.issues, 'removeLabel')
      .mockResolvedValue({data: {}} as never);
    await later.processIssues();

    expect(first.removedLabelIssues).toHaveLength(0);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  test.each([
    'missing baseline',
    'failed baseline save',
    'failed PR read',
    'invalid PR head'
  ])(
    'does not close when verification is unavailable: %s',
    async (scenario): Promise<void> => {
      const options = {
        ...activeOptions,
        daysBeforeClose: 1,
        closePrMessage: ''
      };
      const issue = buildIssue();
      const tracker = new MemoryTracker();
      if (scenario === 'failed PR read' || scenario === 'invalid PR head') {
        tracker.seed(originalHead);
      }
      if (scenario === 'failed baseline save') {
        tracker.save.mockResolvedValue(false);
      }
      const processor = buildProcessor(
        issue,
        tracker,
        scenario === 'failed PR read'
          ? undefined
          : scenario === 'invalid PR head'
            ? 'not-a-sha'
            : pushedHead,
        staleEvents(),
        options
      );
      const close = jest.spyOn(processor.client.rest.issues, 'update');
      const remove = jest.spyOn(processor.client.rest.issues, 'removeLabel');

      await processor.processIssues();

      expect(close).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(processor.closedIssues).toHaveLength(0);
      if (
        scenario === 'missing baseline' ||
        scenario === 'failed baseline save'
      ) {
        expect(tracker.save).toHaveBeenCalledWith(
          issue.number,
          'Stale',
          staleLabelDate,
          pushedHead
        );
      }
    }
  );

  test('does not close when non-debug PR head tracking is unavailable', async (): Promise<void> => {
    const options = {...activeOptions, daysBeforeClose: 1, closePrMessage: ''};
    const issue = buildIssue();
    const processor = new IssuesProcessorMock(
      options,
      alwaysFalseStateMock,
      async page => (page === 1 ? [issue] : []),
      async () => [],
      async () => ({creationDate: staleLabelDate, events: staleEvents()})
    );
    const close = jest.spyOn(processor.client.rest.issues, 'update');
    const read = jest.spyOn(processor, 'getPullRequest');

    await processor.processIssues();

    expect(close).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(processor.closedIssues).toHaveLength(0);
  });

  test('keeps stale label and tracking when the PR head read fails', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead);
    const processor = buildProcessor(issue, tracker, undefined);

    await processor.processIssues();

    expect(processor.removedLabelIssues).toHaveLength(0);
    expect(tracker.remove).not.toHaveBeenCalled();
    expect(
      await tracker.get(issue.number, 'Stale', staleLabelDate)
    ).toMatchObject({headSha: originalHead});
  });

  test('does not make the head request when the operation budget cannot cover the comparison and removal', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead);
    const options = {
      ...activeOptions,
      daysBeforeClose: 1,
      closePrMessage: '',
      operationsPerRun: 1
    };
    const processor = buildProcessor(
      issue,
      tracker,
      pushedHead,
      staleEvents(),
      options
    );
    processor.operations.consumeOperation();
    const getPullRequest = jest.spyOn(processor, 'getPullRequest');
    const close = jest.spyOn(processor.client.rest.issues, 'update');

    await processor.processIssue(issue, [], [], []);

    expect(getPullRequest).not.toHaveBeenCalled();
    expect(processor.removedLabelIssues).toHaveLength(0);
    expect(close).not.toHaveBeenCalled();
    expect(processor.closedIssues).toHaveLength(0);
  });

  test('does not persist a deferred PR in pagination state after the comparison exhausts the limit', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead);
    const state = new StateMock();
    const addProcessed = jest.spyOn(state, 'addIssueToProcessed');
    const options = {...activeOptions, operationsPerRun: 1};
    const processor = buildProcessor(
      issue,
      tracker,
      pushedHead,
      staleEvents(),
      options,
      true,
      state
    );
    jest.spyOn(processor.client.rest.pulls, 'get').mockResolvedValue({
      data: {
        number: issue.number,
        head: {sha: pushedHead, ref: 'branch', repo: null}
      }
    } as never);

    await processor.processIssues();

    expect(processor.operations.getConsumedOperationsCount()).toBe(1);
    expect(addProcessed).not.toHaveBeenCalled();
    expect(processor.closedIssues).toHaveLength(0);
    expect(processor.removedLabelIssues).toHaveLength(0);
  });

  test('guards every fresh PR read, including forced baseline reads, at the budget boundary', async (): Promise<void> => {
    const issue = buildIssue();
    const processor = buildProcessor(
      issue,
      new MemoryTracker(),
      originalHead,
      staleEvents(),
      {...activeOptions, operationsPerRun: 1},
      true
    );
    processor.operations.consumeOperation();
    const read = jest.spyOn(processor.client.rest.pulls, 'get');

    await expect(
      processor.getPullRequest(issue, true)
    ).resolves.toBeUndefined();

    expect(read).not.toHaveBeenCalled();
    expect(processor.operations.getConsumedOperationsCount()).toBe(1);
  });

  test('charges the comparison read and defers removal if its operation exhausts the budget', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead);
    const options = {
      ...activeOptions,
      daysBeforeClose: 1,
      closePrMessage: '',
      operationsPerRun: 1
    };
    const processor = buildProcessor(
      issue,
      tracker,
      pushedHead,
      staleEvents(),
      options,
      true
    );
    const read = jest
      .spyOn(processor.client.rest.pulls, 'get')
      .mockResolvedValue({
        data: {
          number: issue.number,
          head: {sha: pushedHead, ref: 'branch', repo: null}
        }
      } as never);
    const remove = jest.spyOn(processor.client.rest.issues, 'removeLabel');
    const close = jest.spyOn(processor.client.rest.issues, 'update');

    await processor.processIssue(issue, [], [], []);

    expect(read).toHaveBeenCalledTimes(1);
    expect(processor.operations.getConsumedOperationsCount()).toBe(1);
    expect(issue.operations.getConsumedOperationsCount()).toBe(1);
    expect(remove).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  test('does not close when an unchanged-head read exhausts the operation budget', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead);
    const options = {
      ...activeOptions,
      daysBeforeClose: 1,
      closePrMessage: '',
      operationsPerRun: 1
    };
    const processor = buildProcessor(
      issue,
      tracker,
      originalHead,
      staleEvents(),
      options,
      true
    );
    const read = jest
      .spyOn(processor.client.rest.pulls, 'get')
      .mockResolvedValue({
        data: {number: 1, head: {sha: originalHead, ref: 'branch', repo: null}}
      } as never);
    const close = jest.spyOn(processor.client.rest.issues, 'update');

    await processor.processIssue(issue, [], [], []);

    expect(read).toHaveBeenCalledTimes(1);
    expect(processor.operations.getConsumedOperationsCount()).toBe(1);
    expect(close).not.toHaveBeenCalled();
  });

  test('a failed PR API request consumes one operation and cannot close the PR', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead);
    const options = {...activeOptions, daysBeforeClose: 1, closePrMessage: ''};
    const processor = buildProcessor(
      issue,
      tracker,
      undefined,
      staleEvents(),
      options,
      true
    );
    const read = jest
      .spyOn(processor.client.rest.pulls, 'get')
      .mockRejectedValue(new Error('PR read failed'));
    const close = jest.spyOn(processor.client.rest.issues, 'update');

    await processor.processIssue(issue, [], [], []);

    expect(read).toHaveBeenCalledTimes(1);
    expect(processor.operations.getConsumedOperationsCount()).toBe(1);
    expect(issue.operations.getConsumedOperationsCount()).toBe(1);
    expect(close).not.toHaveBeenCalled();
    expect(tracker.remove).not.toHaveBeenCalled();
  });

  test('does not fetch PR details when an event already establishes activity', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    const processor = buildProcessor(
      issue,
      tracker,
      pushedHead,
      staleEvents('renamed')
    );
    const getPullRequest = jest.spyOn(processor, 'getPullRequest');
    jest
      .spyOn(processor.client.rest.issues, 'removeLabel')
      .mockResolvedValue({data: {}} as never);

    await processor.processIssues();

    expect(getPullRequest).not.toHaveBeenCalled();
    expect(processor.removedLabelIssues).toHaveLength(1);
  });

  test('captures a baseline only after successfully adding the stale label to a PR', async (): Promise<void> => {
    const options = {
      ...activeOptions,
      daysBeforePrStale: 0,
      stalePrMessage: ''
    };
    const issue = generateIssue(
      options,
      1,
      'New stale PR',
      '2024-12-01T00:00:00Z',
      '2024-12-01T00:00:00Z',
      false,
      true,
      []
    );
    const tracker = new MemoryTracker();
    const processor = buildProcessor(
      issue,
      tracker,
      originalHead,
      staleEvents(),
      options
    );
    const addLabels = jest
      .spyOn(processor.client.rest.issues, 'addLabels')
      .mockResolvedValue({data: []} as never);

    await processor.processIssues();

    expect(addLabels).toHaveBeenCalledTimes(1);
    expect(tracker.save).toHaveBeenCalledWith(
      issue.number,
      'Stale',
      staleLabelDate,
      originalHead
    );
    expect(tracker.observe).toHaveBeenLastCalledWith(
      issue.number,
      true,
      'Stale'
    );
    expect(processor.removedLabelIssues).toHaveLength(0);
  });

  test('detects a push on a later scheduled scan using the baseline captured when labeling', async (): Promise<void> => {
    const options = {
      ...activeOptions,
      daysBeforePrStale: 0,
      stalePrMessage: ''
    };
    const initialIssue = generateIssue(
      options,
      1,
      'PR',
      '2024-12-01T00:00:00Z',
      '2024-12-01T00:00:00Z',
      false,
      true,
      []
    );
    const tracker = new MemoryTracker();
    const initial = buildProcessor(
      initialIssue,
      tracker,
      originalHead,
      staleEvents(),
      options,
      true
    );
    jest
      .spyOn(initial.client.rest.issues, 'addLabels')
      .mockResolvedValue({data: []} as never);
    const initialRead = jest
      .spyOn(initial.client.rest.pulls, 'get')
      .mockResolvedValue({
        data: {number: 1, head: {sha: originalHead, ref: 'branch', repo: null}}
      } as never);
    await initial.processIssues();

    const laterIssue = buildIssue();
    const later = buildProcessor(
      laterIssue,
      tracker,
      pushedHead,
      staleEvents(),
      activeOptions,
      true
    );
    const laterRead = jest
      .spyOn(later.client.rest.pulls, 'get')
      .mockResolvedValue({
        data: {number: 1, head: {sha: pushedHead, ref: 'branch', repo: null}}
      } as never);
    if (!later.statistics) {
      throw new Error('Expected statistics to be enabled');
    }
    const fetchedPullRequests = jest.spyOn(
      later.statistics,
      'incrementFetchedPullRequestsCount'
    );
    const remove = jest
      .spyOn(later.client.rest.issues, 'removeLabel')
      .mockResolvedValue({data: {}} as never);
    await later.processIssues();

    expect(initialRead).toHaveBeenCalledTimes(1);
    expect(laterRead).toHaveBeenCalledTimes(1);
    expect(initial.operations.getConsumedOperationsCount()).toBe(2);
    expect(later.operations.getConsumedOperationsCount()).toBe(2);
    expect(fetchedPullRequests).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  test('a push between labeling and the initial read becomes the baseline and may be missed', async (): Promise<void> => {
    const options = {
      ...activeOptions,
      daysBeforePrStale: 0,
      stalePrMessage: ''
    };
    const issue = generateIssue(
      options,
      1,
      'PR',
      '2024-12-01T00:00:00Z',
      '2024-12-01T00:00:00Z',
      false,
      true,
      []
    );
    const tracker = new MemoryTracker();
    const initial = buildProcessor(
      issue,
      tracker,
      undefined,
      staleEvents(),
      options
    );
    let head = originalHead;
    const add = jest
      .spyOn(initial.client.rest.issues, 'addLabels')
      .mockImplementation(async () => {
        head = pushedHead;
        return {data: []} as never;
      });
    const read = jest
      .spyOn(initial, 'getPullRequest')
      .mockImplementation(async () => ({
        number: 1,
        head: {sha: head, ref: 'branch', repo: null}
      }));
    await initial.processIssues();
    expect(add.mock.invocationCallOrder[0]).toBeLessThan(
      read.mock.invocationCallOrder[0]
    );
    expect(tracker.save).toHaveBeenCalledWith(
      1,
      'Stale',
      staleLabelDate,
      pushedHead
    );

    const later = buildProcessor(buildIssue(), tracker, pushedHead);
    const remove = jest.spyOn(later.client.rest.issues, 'removeLabel');
    await later.processIssues();
    expect(remove).not.toHaveBeenCalled();
  });

  test('initial capture reads a fresh head instead of using a pre-label PR response', async (): Promise<void> => {
    const options = {
      ...activeOptions,
      daysBeforePrStale: 0,
      stalePrMessage: ''
    };
    const issue = generateIssue(
      options,
      1,
      'PR',
      '2024-12-01T00:00:00Z',
      '2024-12-01T00:00:00Z',
      false,
      true,
      []
    );
    const tracker = new MemoryTracker();
    const processor = buildProcessor(
      issue,
      tracker,
      originalHead,
      staleEvents(),
      options,
      true
    );
    const read = jest
      .spyOn(processor.client.rest.pulls, 'get')
      .mockResolvedValueOnce({
        data: {number: 1, head: {sha: originalHead, ref: 'branch', repo: null}}
      } as never)
      .mockResolvedValueOnce({
        data: {number: 1, head: {sha: pushedHead, ref: 'branch', repo: null}}
      } as never);
    jest
      .spyOn(processor.client.rest.issues, 'addLabels')
      .mockResolvedValue({data: []} as never);

    await processor.getPullRequest(issue);
    await processor.processIssue(issue, [], [], []);

    expect(read).toHaveBeenCalledTimes(2);
    expect(tracker.save).toHaveBeenCalledWith(
      1,
      'Stale',
      staleLabelDate,
      pushedHead
    );
  });

  test.each([
    ['2025-01-01T00:00:14Z', false],
    ['2025-01-01T00:00:15Z', false],
    ['2025-01-01T00:00:16Z', true]
  ])(
    'preserves the 15-second boundary for update %s',
    async (timestamp, shouldCompare): Promise<void> => {
      const issue = buildIssue(true, timestamp);
      const tracker = new MemoryTracker();
      tracker.seed(originalHead);
      const processor = buildProcessor(issue, tracker, pushedHead);
      const read = jest.spyOn(processor, 'getPullRequest');
      const remove = jest
        .spyOn(processor.client.rest.issues, 'removeLabel')
        .mockResolvedValue({data: {}} as never);
      await processor.processIssues();
      expect(read).toHaveBeenCalledTimes(shouldCompare ? 1 : 0);
      expect(remove).toHaveBeenCalledTimes(shouldCompare ? 1 : 0);
    }
  );

  test('user comments remove the stale label without a head read', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    const processor = buildProcessor(issue, tracker, undefined);
    jest
      .spyOn(processor, 'listIssueComments')
      .mockResolvedValue([
        {user: {type: 'User'}, body: 'A new comment'}
      ] as never);
    const read = jest.spyOn(processor, 'getPullRequest');
    const remove = jest
      .spyOn(processor.client.rest.issues, 'removeLabel')
      .mockResolvedValue({data: {}} as never);
    await processor.processIssues();
    expect(read).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  test('an unchanged head can still be closed when it is old enough', async (): Promise<void> => {
    const options = {...activeOptions, daysBeforeClose: 1, closePrMessage: ''};
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead);
    const processor = buildProcessor(
      issue,
      tracker,
      originalHead,
      staleEvents(),
      options
    );
    const close = jest
      .spyOn(processor.client.rest.issues, 'update')
      .mockResolvedValue({data: {}} as never);

    await processor.processIssues();

    expect(close).toHaveBeenCalledTimes(1);
    expect(processor.closedIssues).toHaveLength(1);
  });

  test('does not prune when a scan stops at the operations limit', async (): Promise<void> => {
    const options = {...activeOptions, operationsPerRun: 1};
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    const processor = buildProcessor(
      issue,
      tracker,
      pushedHead,
      staleEvents(),
      options
    );
    processor.operations.consumeOperation();

    await processor.processIssues();

    expect(tracker.prune).not.toHaveBeenCalled();
  });

  test('prunes after a completed scan', async (): Promise<void> => {
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead);
    const processor = buildProcessor(issue, tracker, originalHead);

    await processor.processIssues();

    expect(tracker.prune).toHaveBeenCalledTimes(1);
  });

  test('a previously processed stale PR remains observed when a paginated scan completes', async (): Promise<void> => {
    const issue = buildIssue();
    const secondIssue = generateIssue(
      activeOptions,
      2,
      'Second PR',
      updatedAt,
      staleLabelDate,
      false,
      true,
      ['Stale']
    );
    const tracker = new MemoryTracker();
    const state = new StateMock();
    jest.spyOn(state, 'isIssueProcessed').mockReturnValue(true);
    const reset = jest.spyOn(state, 'reset');
    const processor = new IssuesProcessorMock(
      activeOptions,
      state,
      async page => (page === 1 ? [issue] : page === 2 ? [secondIssue] : []),
      undefined,
      undefined,
      undefined,
      undefined,
      tracker
    );
    const read = jest.spyOn(processor, 'getPullRequest');

    await processor.processIssues();

    expect(tracker.observe).toHaveBeenCalledWith(1, true, 'Stale');
    expect(tracker.observe).toHaveBeenCalledWith(2, true, 'Stale');
    expect(tracker.prune).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });

  test('does not request PR heads or touch PR baselines for an issue', async (): Promise<void> => {
    const issue = generateIssue(
      {...activeOptions, removeIssueStaleWhenUpdated: true},
      1,
      'Issue',
      updatedAt,
      staleLabelDate,
      false,
      false,
      ['Stale']
    );
    const tracker = new MemoryTracker();
    const options = {...activeOptions, removeIssueStaleWhenUpdated: true};
    const processor = buildProcessor(
      issue,
      tracker,
      pushedHead,
      staleEvents(),
      options
    );
    const read = jest.spyOn(processor, 'getPullRequest');

    await processor.processIssues();

    expect(read).not.toHaveBeenCalled();
    expect(tracker.save).not.toHaveBeenCalled();
    expect(tracker.remove).not.toHaveBeenCalled();
    expect(processor.removedLabelIssues).toHaveLength(0);
  });

  test('does not request an initial baseline when the operation budget is exhausted', async (): Promise<void> => {
    const options = {
      ...activeOptions,
      daysBeforePrStale: 0,
      stalePrMessage: '',
      operationsPerRun: 1,
      daysBeforeClose: 0,
      closePrMessage: ''
    };
    const issue = generateIssue(
      options,
      1,
      'New stale PR',
      '2024-12-01T00:00:00Z',
      '2024-12-01T00:00:00Z',
      false,
      true,
      []
    );
    const tracker = new MemoryTracker();
    const processor = buildProcessor(
      issue,
      tracker,
      originalHead,
      staleEvents(),
      options
    );
    const getPullRequest = jest.spyOn(processor, 'getPullRequest');
    jest
      .spyOn(processor.client.rest.issues, 'addLabels')
      .mockResolvedValue({data: []} as never);
    const close = jest.spyOn(processor.client.rest.issues, 'update');
    const remove = jest.spyOn(processor.client.rest.issues, 'removeLabel');

    await processor.processIssue(issue, [], [], ['needs-triage']);

    expect(getPullRequest).not.toHaveBeenCalled();
    expect(tracker.save).not.toHaveBeenCalled();
    expect(processor.operations.getConsumedOperationsCount()).toBe(1);
    expect(close).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  test('does not close a newly labeled PR when initial baseline saving fails', async (): Promise<void> => {
    jest.useFakeTimers().setSystemTime(new Date('2025-01-02T00:00:00Z'));
    try {
      const options = {
        ...activeOptions,
        daysBeforePrStale: 0,
        daysBeforeClose: 0,
        stalePrMessage: '',
        closePrMessage: ''
      };
      const issue = generateIssue(
        options,
        1,
        'New stale PR',
        '2024-12-01T00:00:00Z',
        '2024-12-01T00:00:00Z',
        false,
        true,
        []
      );
      const tracker = new MemoryTracker();
      tracker.save.mockResolvedValue(false);
      const processor = buildProcessor(
        issue,
        tracker,
        originalHead,
        staleEvents(),
        options
      );
      jest
        .spyOn(processor.client.rest.issues, 'addLabels')
        .mockResolvedValue({data: []} as never);
      jest.spyOn(processor, 'getPullRequest').mockImplementation(async () => {
        jest.advanceTimersByTime(2000);
        return {
          number: 1,
          head: {sha: originalHead, ref: 'branch', repo: null}
        };
      });
      const close = jest.spyOn(processor.client.rest.issues, 'update');

      await processor.processIssue(issue, [], [], []);

      expect(tracker.save).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      expect(processor.closedIssues).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('applies configured stale-label transitions before a failed initial capture', async (): Promise<void> => {
    const options = {
      ...activeOptions,
      daysBeforePrStale: 0,
      stalePrMessage: ''
    };
    const issue = generateIssue(
      options,
      1,
      'PR',
      '2024-12-01T00:00:00Z',
      '2024-12-01T00:00:00Z',
      false,
      true,
      ['needs-triage']
    );
    const tracker = new MemoryTracker();
    tracker.save.mockResolvedValue(false);
    const processor = buildProcessor(
      issue,
      tracker,
      originalHead,
      staleEvents(),
      options
    );
    jest
      .spyOn(processor.client.rest.issues, 'addLabels')
      .mockResolvedValue({data: []} as never);
    const remove = jest
      .spyOn(processor.client.rest.issues, 'removeLabel')
      .mockResolvedValue({data: {}} as never);

    await processor.processIssue(issue, [], [], ['needs-triage']);

    expect(remove).toHaveBeenCalledWith(
      expect.objectContaining({issue_number: 1, name: 'needs-triage'})
    );
    expect(tracker.save).toHaveBeenCalledTimes(1);
  });

  test('does not close when capturing the initial head exhausts the operation budget', async (): Promise<void> => {
    jest.useFakeTimers().setSystemTime(new Date('2025-01-02T00:00:00Z'));
    try {
      const options = {
        ...activeOptions,
        daysBeforePrStale: 0,
        daysBeforeClose: 0,
        stalePrMessage: '',
        closePrMessage: '',
        operationsPerRun: 2
      };
      const issue = generateIssue(
        options,
        1,
        'New stale PR',
        '2024-12-01T00:00:00Z',
        '2024-12-01T00:00:00Z',
        false,
        true,
        []
      );
      const tracker = new MemoryTracker();
      const processor = buildProcessor(
        issue,
        tracker,
        originalHead,
        staleEvents(),
        options,
        true
      );
      jest
        .spyOn(processor.client.rest.issues, 'addLabels')
        .mockResolvedValue({data: []} as never);
      const read = jest
        .spyOn(processor.client.rest.pulls, 'get')
        .mockImplementation(async () => {
          jest.advanceTimersByTime(2000);
          return {
            data: {
              number: 1,
              head: {sha: originalHead, ref: 'branch', repo: null}
            }
          } as never;
        });
      const close = jest.spyOn(processor.client.rest.issues, 'update');
      const remove = jest.spyOn(processor.client.rest.issues, 'removeLabel');

      await processor.processIssue(issue, [], [], []);

      expect(read).toHaveBeenCalledTimes(1);
      expect(tracker.save).toHaveBeenCalledTimes(1);
      expect(processor.operations.getConsumedOperationsCount()).toBe(2);
      expect(close).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('does not close when the newly added stale-label event is unavailable', async (): Promise<void> => {
    jest.useFakeTimers().setSystemTime(new Date('2025-01-02T00:00:00Z'));
    try {
      const options = {
        ...activeOptions,
        daysBeforePrStale: 0,
        daysBeforeClose: 0,
        stalePrMessage: '',
        closePrMessage: ''
      };
      const issue = generateIssue(
        options,
        1,
        'New stale PR',
        '2024-12-01T00:00:00Z',
        '2024-12-01T00:00:00Z',
        false,
        true,
        []
      );
      const tracker = new MemoryTracker();
      const processor = buildProcessor(
        issue,
        tracker,
        originalHead,
        staleEvents(),
        options
      );
      jest
        .spyOn(processor.client.rest.issues, 'addLabels')
        .mockResolvedValue({data: []} as never);
      jest
        .spyOn(processor, 'getLabelCreationDate')
        .mockImplementation(async () => {
          jest.advanceTimersByTime(2000);
          return {creationDate: undefined, events: []};
        });
      const read = jest.spyOn(processor, 'getPullRequest');
      const close = jest.spyOn(processor.client.rest.issues, 'update');

      await processor.processIssue(issue, [], [], []);

      expect(read).not.toHaveBeenCalled();
      expect(tracker.save).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('does not track PR heads when remove-pr-stale-when-updated is disabled', async (): Promise<void> => {
    const options = {
      ...activeOptions,
      removePrStaleWhenUpdated: false
    };
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    const processor = buildProcessor(
      issue,
      tracker,
      pushedHead,
      staleEvents(),
      options
    );
    const getPullRequest = jest.spyOn(processor, 'getPullRequest');

    await processor.processIssues();

    expect(getPullRequest).not.toHaveBeenCalled();
    expect(tracker.save).not.toHaveBeenCalled();
    expect(tracker.observe).not.toHaveBeenCalled();
    expect(tracker.prune).not.toHaveBeenCalled();
  });

  test('does not capture a baseline for newly stale PRs when the PR override is disabled', async (): Promise<void> => {
    const options = {
      ...activeOptions,
      removeStaleWhenUpdated: true,
      removePrStaleWhenUpdated: false,
      daysBeforePrStale: 0,
      stalePrMessage: ''
    };
    const issue = generateIssue(
      options,
      1,
      'PR',
      '2024-12-01T00:00:00Z',
      '2024-12-01T00:00:00Z',
      false,
      true,
      []
    );
    const tracker = new MemoryTracker();
    const processor = buildProcessor(
      issue,
      tracker,
      originalHead,
      staleEvents(),
      options
    );
    jest
      .spyOn(processor.client.rest.issues, 'addLabels')
      .mockResolvedValue({data: []} as never);
    const read = jest.spyOn(processor, 'getPullRequest');

    await processor.processIssues();

    expect(read).not.toHaveBeenCalled();
    expect(tracker.save).not.toHaveBeenCalled();
  });

  test('retains the head baseline when removing the stale label fails', async (): Promise<void> => {
    const options = {...activeOptions};
    const issue = buildIssue();
    const tracker = new MemoryTracker();
    tracker.seed(originalHead);
    const processor = buildProcessor(
      issue,
      tracker,
      pushedHead,
      staleEvents(),
      options
    );
    jest
      .spyOn(processor.client.rest.issues, 'removeLabel')
      .mockRejectedValue(new Error('label removal failed'));

    await processor.processIssues();

    expect(processor.removedLabelIssues).toHaveLength(1);
    expect(tracker.remove).not.toHaveBeenCalled();
    expect(
      await tracker.get(issue.number, 'Stale', staleLabelDate)
    ).toMatchObject({headSha: originalHead});
  });
});
