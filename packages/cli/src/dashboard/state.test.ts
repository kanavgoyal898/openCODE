import { describe, expect, it } from 'vitest';
import { busyLine, busyPhase, initialState, reducer, type UiState } from './state.js';

const run = (s: UiState, ...actions: Parameters<typeof reducer>[1][]) => actions.reduce(reducer, s);

describe('dashboard state', () => {
  it('moves within the focused list and clamps at the ends', () => {
    let s = run(initialState, { type: 'move', delta: 1, max: 3 }, { type: 'move', delta: 5, max: 3 });
    expect(s.rowIndex).toBe(2);
    s = run(s, { type: 'move', delta: -10, max: 3 });
    expect(s.rowIndex).toBe(0);
    s = run(s, { type: 'moveTo', index: 99, max: 4 });
    expect(s.rowIndex).toBe(3);
  });

  it("folds and unfolds an owner's repositories, ignoring case", () => {
    const folded = reducer(initialState, { type: 'toggleOwner', owner: 'Acme' });
    expect(folded.collapsedOwners).toEqual(['acme']);
    expect(reducer(folded, { type: 'toggleOwner', owner: 'acme' }).collapsedOwners).toEqual([]);
  });

  it('starts a different repo at the top of its list', () => {
    const s = run(
      initialState,
      { type: 'move', delta: 2, max: 5 },
      { type: 'focus', pane: 'repos' },
      { type: 'move', delta: 1, max: 2 },
    );
    expect(s).toMatchObject({ repoIndex: 1, rowIndex: 0, pane: 'repos' });
  });

  it('scrolls the detail pane instead of moving the selection', () => {
    const s = run(
      initialState,
      { type: 'move', delta: 1, max: 3 },
      { type: 'focus', pane: 'detail' },
      {
        type: 'move',
        delta: 4,
        max: 10,
      },
    );
    expect(s).toMatchObject({ rowIndex: 1, scroll: 4 });
    expect(run(s, { type: 'move', delta: 50, max: 10 }).scroll).toBe(10);
  });

  it('cycles panes and switches between Issues and Pull requests', () => {
    let s = run(initialState, { type: 'cyclePane', delta: 1 });
    expect(s.pane).toBe('detail');
    s = run(s, { type: 'cyclePane', delta: 1 });
    expect(s.pane).toBe('repos');
    s = run(s, { type: 'move', delta: 0, max: 1 }, { type: 'toggleKind' });
    expect(s.kind).toBe('pr');
    expect(run(s, { type: 'setKind', kind: 'pr' })).toBe(s); // no-op keeps identity
  });

  it('expands groups per tab', () => {
    let s = run(initialState, { type: 'toggleGroup', group: 'backlog' });
    expect(s.open).toEqual({ issue: ['backlog'], pr: [] });
    s = run(s, { type: 'toggleKind' }, { type: 'toggleGroup', group: 'closed' }, { type: 'toggleKind' });
    expect(s.open).toEqual({ issue: ['backlog'], pr: ['closed'] });
    expect(run(s, { type: 'toggleGroup', group: 'backlog' }).open.issue).toEqual([]);
  });

  it('applies a filter from the prompt and returns to normal mode', () => {
    let s = run(initialState, { type: 'mode', mode: { type: 'prompt', prompt: 'filter', value: '' } });
    s = run(s, { type: 'promptInput', value: ' is:unseen ' }, { type: 'move', delta: 0, max: 0 });
    expect(s.mode).toEqual({ type: 'prompt', prompt: 'filter', value: ' is:unseen ' });
    s = run(s, { type: 'setFilter', filter: ' is:unseen ' });
    expect(s).toMatchObject({ filter: 'is:unseen', mode: { type: 'normal' }, rowIndex: 0 });
    // Typing outside a prompt does nothing.
    expect(run(s, { type: 'promptInput', value: 'x' })).toBe(s);
  });

  it('keeps the cursor inside lists that shrank', () => {
    const s = run(initialState, { type: 'move', delta: 5, max: 9 }, { type: 'clamp', repos: 1, rows: 2 });
    expect(s.rowIndex).toBe(1);
    expect(run(s, { type: 'clamp', repos: 1, rows: 2 })).toBe(s);
    expect(run(s, { type: 'clamp', repos: 0, rows: 0 }).rowIndex).toBe(0);
  });

  it('shows and clears toasts', () => {
    const s = run(initialState, { type: 'toast', text: 'Saved' });
    expect(s.toast).toEqual({ text: 'Saved', tone: 'info' });
    expect(run(s, { type: 'clearToast' }).toast).toBeNull();
  });

  it('keeps the detail scroll when a dialog opens and closes', () => {
    let s = run(initialState, { type: 'focus', pane: 'detail' }, { type: 'move', delta: 40, max: 100 });
    expect(s.scroll).toBe(40);
    s = run(s, { type: 'mode', mode: { type: 'help' } }, { type: 'move', delta: 3, max: 5 });
    expect(s).toMatchObject({ scroll: 40, dialogScroll: 3 });
    s = run(s, { type: 'mode', mode: { type: 'normal' } });
    expect(s).toMatchObject({ scroll: 40, dialogScroll: 0 });
    // Home and End jump.
    expect(run(s, { type: 'scroll', to: 0, max: 100 }).scroll).toBe(0);
    expect(run(s, { type: 'scroll', to: 100, max: 60 }).scroll).toBe(60);
  });

  it('re-selects a repo by position without resetting the list', () => {
    const s = run(initialState, { type: 'move', delta: 2, max: 5 }, { type: 'selectRepo', index: 3, max: 4 });
    expect(s).toMatchObject({ repoIndex: 3, rowIndex: 2 });
    expect(run(s, { type: 'selectRepo', index: 3, max: 4 })).toBe(s);
  });
});

describe('toasts', () => {
  it("an action's failures stick, in order, whatever comes later, and only a key dismisses one", () => {
    let s = reducer(initialState, { type: 'toast', text: 'Checks failed', tone: 'error', outcome: true });
    s = reducer(s, { type: 'toast', text: 'Checks failed', tone: 'error', outcome: true }); // same text
    s = reducer(s, { type: 'toast', text: 'octo/repo#3: docs', tone: 'success', outcome: true });
    s = reducer(s, { type: 'toast', text: 'Still working on octo/repo#1.', tone: 'error' });
    s = reducer(s, { type: 'clearToast' }); // the toast fades; the failures don't
    expect(s.toast).toBeNull();
    expect(s.failures).toEqual([
      { id: 1, text: 'Checks failed' },
      { id: 2, text: 'Checks failed' },
    ]);
    // A key with the oldest on screen dismisses it, by id; the next one shows.
    s = reducer(s, { type: 'dismissFailure', id: 1 });
    expect(s.failures).toEqual([{ id: 2, text: 'Checks failed' }]);
    // A key judged against an older screen (the one just dismissed) dismisses nothing, even
    // though the next failure has the same text.
    expect(reducer(s, { type: 'dismissFailure', id: 1 })).toBe(s);
    s = reducer(s, { type: 'dismissFailure', id: 2 });
    expect(s.failures).toEqual([]);
    // Ids keep counting, so an old one never matches a new failure.
    s = reducer(s, { type: 'toast', text: 'Posting failed', tone: 'error', outcome: true });
    expect(s.failures).toEqual([{ id: 3, text: 'Posting failed' }]);
  });
  it('anything but a failed action is a toast: a newer one replaces it', () => {
    let s = reducer(initialState, { type: 'toast', text: 'Still working on octo/repo#1.', tone: 'error' });
    s = reducer(s, { type: 'toast', text: 'Plan ready ($0.12).', tone: 'success', outcome: true });
    expect(s.toast).toEqual({ text: 'Plan ready ($0.12).', tone: 'success' });
    s = reducer(s, { type: 'toast', text: 'Gone wrong', tone: 'error' });
    expect(s.toast).toEqual({ text: 'Gone wrong', tone: 'error' });
    expect(s.failures).toEqual([]);
  });
});

describe('busy line', () => {
  it('names the action and how long it has run, and the start is kept until it ends', () => {
    let s = reducer(initialState, { type: 'busy', slot: '', text: 'Planning octo/repo#1', at: 1_000 });
    expect(busyLine(s, 1_000)).toBe('⋯ Planning octo/repo#1 · 0s…');
    expect(busyLine(s, 73_000)).toBe('⋯ Planning octo/repo#1 · 1m 12s…');
    s = reducer(s, { type: 'busy', slot: '', text: null });
    expect(busyLine(s, 73_000)).toBeNull();
  });

  it('keeps one action per slot: the newest shows, with how many others run', () => {
    let s = reducer(initialState, {
      type: 'busy',
      slot: 'octo/repo#1',
      text: 'Planning octo/repo#1',
      at: 1_000,
    });
    s = reducer(s, { type: 'busy', slot: 'octo/repo#2', text: 'Triaging octo/repo#2', at: 5_000 });
    s = reducer(s, { type: 'busy', slot: '', text: 'Saving the note', at: 6_000 });
    expect(busyLine(s, 7_000)).toBe('⋯ Saving the note · 1s… (+2 more running)');
    s = reducer(s, { type: 'busy', slot: '', text: null });
    expect(busyLine(s, 7_000)).toBe('⋯ Triaging octo/repo#2 · 2s… (+1 more running)');
    expect(s.busy['octo/repo#1']).toEqual({ text: 'Planning octo/repo#1', since: 1_000 });
    s = reducer(s, { type: 'busy', slot: 'octo/repo#2', text: null });
    expect(busyLine(s, 7_000)).toBe('⋯ Planning octo/repo#1 · 6s…');
    expect(reducer(s, { type: 'busy', slot: 'nope', text: null })).toBe(s);
  });

  it("shows the user's job phase, and that it waits for its turn only when the daemon says so", () => {
    let s = reducer(initialState, {
      type: 'busy',
      slot: 'octo/repo#1',
      text: 'Planning octo/repo#1 (this can take a few minutes)',
      at: 1_000,
      stoppable: true,
      itemId: 7,
    });
    // Nothing known about the queue yet (just connected, or an older daemon): nothing is claimed.
    expect(busyLine(s, 3_000)).toBe('⋯ Planning octo/repo#1 (this can take a few minutes) · 2s…');
    // A background job runs on the item: its phases are not this action's, and the user's job
    // isn't running, so it waits.
    s = reducer(s, { type: 'phase', itemId: 7, phase: 'Claude is working', user: false });
    s = reducer(s, { type: 'queue', userItems: [9] });
    expect(busyLine(s, 3_000)).toBe(
      '⋯ Planning octo/repo#1 (this can take a few minutes) · waiting for its turn · 2s…',
    );
    // The user's job runs, but no phase is known yet (as after a reconnect): nothing is claimed.
    s = reducer(s, { type: 'queue', userItems: [7, 9] });
    expect(busyPhase(s.busy['octo/repo#1']!, s)).toBeUndefined();
    s = reducer(s, { type: 'phase', itemId: 7, phase: 'Claude is working', user: true });
    expect(busyLine(s, 3_000, true)).toBe('⋯ Planning octo/repo#1 · Claude is working · 2s…');
    // Its end clears it.
    s = reducer(s, { type: 'phase', itemId: 7, phase: 'done', user: true });
    s = reducer(s, { type: 'queue', userItems: [] });
    expect(busyPhase(s.busy['octo/repo#1']!, s)).toBe('waiting for its turn');
    // A daemon that doesn't say whose job it is (before this change): its phases still show.
    s = reducer(s, { type: 'phase', itemId: 7, phase: 'starting' });
    expect(busyPhase(s.busy['octo/repo#1']!, s)).toBe('starting');
    // An action that isn't a daemon job never waits.
    s = reducer(s, { type: 'busy', slot: 'octo/repo#2', text: 'Posting', at: 2_000 });
    expect(busyLine(s, 3_000)).toBe('⋯ Posting · 1s… (+1 more running)');
  });

  it('forgets phases and the queue when the daemon connection closes', () => {
    let s = reducer(initialState, { type: 'phase', itemId: 1, phase: 'Claude is working', user: true });
    s = reducer(s, { type: 'queue', userItems: [1] });
    s = reducer(s, { type: 'disconnected' });
    expect(s.phases).toEqual({});
    expect(s.activeItems).toBeNull(); // a restarted daemon sends no end phase; it may be older
  });

  it('shows a phase with its escapes made visible, on one line', () => {
    let s = reducer(initialState, {
      type: 'busy',
      slot: 'a',
      text: 'Planning',
      at: 0,
      stoppable: true,
      itemId: 1,
    });
    s = reducer(s, { type: 'phase', itemId: 1, phase: 'evil\u001b[2J\r\nphase' });
    expect(busyLine(s, 0)).toBe('⋯ Planning · evil\\u{1b}[2J phase · 0s…');
  });

  it('has a short form to share the line with a toast', () => {
    let s = reducer(initialState, {
      type: 'busy',
      slot: 'octo/repo#1',
      text: 'Planning octo/repo#1 (this can take a few minutes)',
      at: 1_000,
    });
    expect(busyLine(s, 6_000, true)).toBe('⋯ Planning octo/repo#1 · 5s…');
    s = reducer(s, { type: 'busy', slot: 'octo/repo#2', text: 'Triaging octo/repo#2', at: 2_000 });
    expect(busyLine(s, 6_000, true)).toBe('⋯ Triaging octo/repo#2 · 4s… (+1)');
  });

  it('stages instructions per item, and a finished run clears only the text it used', () => {
    let s = reducer(initialState, { type: 'stage', itemId: 1, text: 'Keep it small' });
    s = reducer(s, { type: 'stage', itemId: 2, text: 'Is it a regression?' });
    expect(s.staged).toEqual({ 1: 'Keep it small', 2: 'Is it a regression?' });
    // The user staged new text while the run was going: it stays.
    const newer = reducer(s, { type: 'stage', itemId: 1, text: 'No new deps' });
    expect(reducer(newer, { type: 'stage', itemId: 1, text: null, ifText: 'Keep it small' })).toBe(newer);
    s = reducer(s, { type: 'stage', itemId: 1, text: null, ifText: 'Keep it small' });
    expect(s.staged).toEqual({ 2: 'Is it a regression?' });
    expect(reducer(s, { type: 'stage', itemId: 2, text: null }).staged).toEqual({});
  });
});
