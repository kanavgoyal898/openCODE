'use client';

import { GitPullRequestIcon, IssueOpenedIcon } from '@primer/octicons-react';
import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { GhLabel } from './GhLabel';

type Kind = 'issues' | 'prs';
type Status = { text: string; tone: 'accent' | 'attention' | 'done' | 'muted' };
type Row = {
  number: number;
  title: string;
  labels: [string, string][];
  meta: string;
  status: Status;
};

const ROWS: Record<Kind, Row[]> = {
  issues: [
    {
      number: 123,
      title: 'Crash when config.json is empty',
      labels: [
        ['bug', 'd73a4a'],
        ['good first issue', '7057ff'],
      ],
      meta: 'opened 2 hours ago by alice',
      status: { text: 'Plan ready', tone: 'accent' },
    },
    {
      number: 119,
      title: 'Support YAML config files',
      labels: [['enhancement', 'a2eeef']],
      meta: 'opened yesterday by chen',
      status: { text: 'Implementing', tone: 'done' },
    },
    {
      number: 98,
      title: 'Roadmap for v3',
      labels: [['question', 'd876e3']],
      meta: 'opened 3 days ago by bob',
      status: { text: 'Not relevant', tone: 'muted' },
    },
  ],
  prs: [
    {
      number: 130,
      title: 'Bump esbuild to 0.25',
      labels: [['dependencies', '0366d6']],
      meta: 'opened 15 minutes ago by dependabot',
      status: { text: 'New', tone: 'attention' },
    },
    {
      number: 126,
      title: 'Add a --dry-run flag to deploy',
      labels: [['enhancement', 'a2eeef']],
      meta: 'opened 4 hours ago by dana',
      status: { text: 'Review drafted', tone: 'accent' },
    },
  ],
};

const TABS: { kind: Kind; label: string; open: number; closed: number }[] = [
  { kind: 'issues', label: 'Issues', open: 41, closed: 212 },
  { kind: 'prs', label: 'Pull requests', open: 2, closed: 96 },
];

/** GitHub's Issues / Pull requests tabs, with openCODE's own status on the right of each row. */
export function ItemTabs() {
  const [kind, setKind] = useState<Kind>('issues');
  const tab = TABS.find((t) => t.kind === kind)!;
  const Icon = kind === 'issues' ? IssueOpenedIcon : GitPullRequestIcon;

  // ARIA tabs pattern: arrow keys (and Home/End) move between tabs; Tab goes on to the panel.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = TABS.findIndex((t) => t.kind === kind);
    const next =
      e.key === 'ArrowRight'
        ? (i + 1) % TABS.length
        : e.key === 'ArrowLeft'
          ? (i - 1 + TABS.length) % TABS.length
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? TABS.length - 1
              : -1;
    if (next < 0) return;
    e.preventDefault();
    const target = TABS[next]!.kind;
    setKind(target);
    document.getElementById(`tab-${target}`)?.focus();
  };
  return (
    <div>
      <div className="tabs" role="tablist" aria-label="Item kind" onKeyDown={onKeyDown}>
        {TABS.map((t) => (
          <button
            key={t.kind}
            type="button"
            role="tab"
            id={`tab-${t.kind}`}
            aria-selected={t.kind === kind}
            aria-controls="item-list"
            tabIndex={t.kind === kind ? 0 : -1}
            className="tabs__tab"
            onClick={() => setKind(t.kind)}
          >
            {t.kind === 'issues' ? <IssueOpenedIcon size={16} /> : <GitPullRequestIcon size={16} />}
            {t.label}
            <span className="counter">{t.open}</span>
          </button>
        ))}
      </div>
      <div className="box" id="item-list" role="tabpanel" aria-labelledby={`tab-${kind}`} tabIndex={0}>
        <div className="box__head">
          <span className="box__head-strong">
            <Icon size={16} /> {tab.open} Open
          </span>
          <span>{tab.closed} Closed</span>
          <span className="box__head-right">openCODE status</span>
        </div>
        <ul className="rows">
          {ROWS[kind].map((r) => (
            <li key={r.number} className={`row ${r.status.tone === 'muted' ? 'row--muted' : ''}`}>
              <span className="row__icon">
                <Icon size={16} />
              </span>
              <span className="row__main">
                <span className="row__title">
                  <a href="#install">{r.title}</a>
                  {r.labels.map(([name, color]) => (
                    <GhLabel key={name} name={name} color={color} />
                  ))}
                </span>
                <span className="row__meta">
                  #{r.number} {r.meta}
                </span>
              </span>
              <span className={`label label--${r.status.tone}`}>{r.status.text}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
