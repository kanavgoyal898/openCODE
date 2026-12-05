import { CopyButton } from '@/components/CopyButton';
import { Logo } from '@/components/Logo';

const REPO = 'https://github.com/kanavgoyal898/openCODE';

const INSTALL = `git clone ${REPO}.git
cd openCODE
npm ci
npm run package                          # builds everything and the .vsix
npm install -g ./packages/cli            # puts \`opencode\` on your PATH
code --install-extension opencode-*.vsix # the VS Code extension
opencode add owner/name                  # watch your first repo`;

const STEPS = [
  {
    title: 'Poll',
    cost: 'free',
    body: 'ETag-based polling of the repos you pick. An unchanged repo costs no rate limit. Existing open items go to the backlog, not the bill.',
  },
  {
    title: 'Filter',
    cost: 'free',
    body: 'Rules drop bots, draft PRs, excluded labels and keywords before Claude ever sees them.',
  },
  {
    title: 'Triage',
    cost: 'Haiku',
    body: 'A short run decides whether the item is relevant and estimates its category and difficulty.',
  },
  {
    title: 'Plan',
    cost: 'Sonnet',
    body: 'Summary, root-cause hypothesis, affected files, steps, risks, test plan and a draft comment or review.',
  },
  {
    title: 'You decide',
    cost: 'your call',
    body: 'Edit and post the draft, refine the plan, implement it in an isolated worktree, open a PR, or ignore it.',
  },
];

const FEATURES = [
  {
    icon: '✎',
    title: 'Draft-only by default',
    body: 'Nothing is posted to GitHub and no code is written until you approve the exact text. Every post lands in an audit log.',
  },
  {
    icon: '$',
    title: 'Never pays twice',
    body: 'Analyses are cached by a hash of everything that went into them. Asking again costs $0, and a daily budget cap keeps spend in check.',
  },
  {
    icon: '⌘',
    title: 'VS Code and the terminal',
    body: 'A sidebar with Issues and Pull requests tabs, a live detail panel and editable plans, or the opencode CLI. Same daemon, same data.',
  },
  {
    icon: '⎇',
    title: 'Isolated implementation',
    body: 'Approved plans run in a dedicated git worktree on opencode/issue-n. Review the diff, throw it away, or open a PR when you are happy.',
  },
  {
    icon: '◇',
    title: 'Learns your repo once',
    body: 'A per-repo profile is built once and refreshed incrementally, so Claude does not re-explore the codebase on every item.',
  },
  {
    icon: '⛁',
    title: 'Your data, locally',
    body: 'Everything lives in SQLite under ~/.opencode with full create, read, update and delete, plus JSON export and import. Your edits always win.',
  },
];

const SAFETY = [
  ['Draft-only', 'No comment, review, fork or PR without an explicit approval action.'],
  ['Read-only analysis', 'Triage and plan runs get Read, Grep, Glob and git log/diff. Nothing else.'],
  ['Credit discipline', 'Cache first, cheapest adequate model, a hard daily budget.'],
  ['Your edits win', 'Plans, drafts and profiles you edit are never silently overwritten.'],
  ['No stored tokens', 'GitHub tokens come from gh at runtime and are never logged or persisted.'],
];

function Terminal() {
  return (
    <div className="window terminal" aria-label="Example output of opencode inbox">
      <div className="titlebar">
        <span className="dots" aria-hidden>
          <i />
          <i />
          <i />
        </span>
        <span>zsh: opencode inbox</span>
      </div>
      <pre>
        <span className="dim">$</span> opencode inbox{'\n'}
        <b>Issues (2)</b>
        {'\n'}
        <span className="dim">{'    ITEM          STATUS    LABELS                 UPDATED  TITLE'}</span>
        {'\n'}
        <span className="orange">●</span>
        <span className="yellow">★</span>
        {'  acme/app#123  '}
        <span className="blue">analyzed</span>
        {'  '}
        <span className="magenta">bug, good first issue</span>
        {'  2h       Crash on empty config\n'}
        {'    acme/app#98   '}
        <span className="blue">triaged </span>
        {'  '}
        <span className="magenta">question </span>
        {'  3d       Roadmap question\n\n'}
        <b>Pull requests (1)</b>
        {'\n'}
        <span className="dim">{'    ITEM          STATUS  LABELS        UPDATED  TITLE'}</span>
        {'\n'}
        <span className="orange">●</span>
        {'   acme/app#130  '}
        <span className="yellow">new </span>
        {'  '}
        <span className="magenta">dependencies</span>
        {'  15m      Bump esbuild to 0.25\n\n'}
        <span className="dim">2 issues · 1 pull request · 2 unseen</span>
      </pre>
    </div>
  );
}

function Sidebar() {
  return (
    <div className="window sidebar" aria-label="The openCODE sidebar in VS Code">
      <div className="titlebar">
        <span>OPENCODE: ISSUES &amp; PRS</span>
      </div>
      <ul>
        <li className="row repo">
          <span>▾ acme/app</span>
          <span className="desc">2 new · polled 2m</span>
        </li>
        <li className="row tab">
          <span>▾ Issues</span>
          <span className="desc">41 open · 2 new</span>
        </li>
        <li className="row item selected">
          <span>
            <span className="orange">◉</span> #123 Crash when the config is empty
          </span>
          <span className="desc">★ · bug · good first issue</span>
        </li>
        <li className="row item">
          <span>
            <span className="blue">◉</span> #98 Question about the roadmap
          </span>
          <span className="desc">question · 3d</span>
        </li>
        <li className="row group">
          <span>▸ Backlog</span>
          <span className="desc">38</span>
        </li>
        <li className="row tab">
          <span>▾ Pull requests</span>
          <span className="desc">1 open · 1 new</span>
        </li>
        <li className="row item">
          <span>
            <span className="orange">⇅</span> #130 Bump esbuild to 0.25
          </span>
          <span className="desc">dependencies · 15m</span>
        </li>
        <li className="row group">
          <span>▸ Done &amp; ignored</span>
          <span className="desc">4</span>
        </li>
      </ul>
    </div>
  );
}

export default function Home() {
  return (
    <>
      <header className="nav">
        <a href="#top" className="brand">
          <Logo size={28} decorative />
          <span>
            open<b>CODE</b>
          </span>
        </a>
        <nav>
          <a href="#how">How it works</a>
          <a href="#features">Features</a>
          <a href="#safety">Safety</a>
          <a href="#install">Install</a>
          <a href={REPO} className="pill">
            GitHub ↗
          </a>
        </nav>
      </header>

      <main id="top">
        <section className="hero">
          <div className="hero-copy">
            <p className="eyebrow">Open source · MIT · runs locally</p>
            <h1>
              Every new issue and PR, <span className="grad">triaged and planned</span> before you write a
              line of code.
            </h1>
            <p className="lede">
              openCODE watches the GitHub repos you care about. When something is opened or updated, Claude
              Code reads it against a local copy of the repo and hands you a summary, a plan and a draft
              comment. Nothing is posted to GitHub until you approve it.
            </p>
            <div className="ctas">
              <a href="#install" className="btn primary">
                Get started
              </a>
              <a href={REPO} className="btn">
                View on GitHub
              </a>
            </div>
          </div>
          <Terminal />
        </section>

        <section id="how" className="section">
          <h2>How it works</h2>
          <p className="sub">
            A small local daemon does the polling, analysis and bookkeeping. Cheap steps run first, so credits
            go only to items worth your time.
          </p>
          <ol className="steps">
            {STEPS.map((s, i) => (
              <li key={s.title}>
                <span className="num">{i + 1}</span>
                <h3>
                  {s.title} <span className="tag">{s.cost}</span>
                </h3>
                <p>{s.body}</p>
              </li>
            ))}
          </ol>
        </section>

        <section id="features" className="section">
          <h2>Built for contributors and maintainers</h2>
          <p className="sub">Spend your attention on the code, not on reading every notification.</p>
          <div className="grid">
            {FEATURES.map((f) => (
              <article key={f.title} className="card">
                <span className="icon" aria-hidden>
                  {f.icon}
                </span>
                <h3>{f.title}</h3>
                <p>{f.body}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="section split">
          <div>
            <h2>Issues and pull requests, like on GitHub</h2>
            <p className="sub">
              The VS Code sidebar mirrors GitHub&apos;s tabs, with your repo&apos;s own labels as tags.
              Colours mark what needs you: orange for new, blue for analysed, purple for in progress, green
              for done.
            </p>
            <ul className="ticks">
              <li>Click an item for a live panel with its triage, plan, drafts and run costs.</li>
              <li>
                Filter with <code>is:unseen</code>, <code>label:bug</code>, <code>difficulty:easy</code> and
                more.
              </li>
              <li>Plans and drafts open as normal editors. Saving makes your version authoritative.</li>
            </ul>
          </div>
          <Sidebar />
        </section>

        <section id="safety" className="section">
          <h2>Safe by design</h2>
          <p className="sub">These rules are enforced in code and tested. They are not settings.</p>
          <div className="safety">
            {SAFETY.map(([title, body]) => (
              <div key={title}>
                <h3>{title}</h3>
                <p>{body}</p>
              </div>
            ))}
          </div>
        </section>

        <section id="install" className="section">
          <h2>Install</h2>
          <p className="sub">
            You need Node.js 24+, git, the <a href="https://cli.github.com/">GitHub CLI</a> (logged in) and{' '}
            <a href="https://docs.claude.com/en/docs/claude-code">Claude Code</a> (logged in). VS Code is
            optional. Works on macOS and Linux.
          </p>
          <div className="window code">
            <div className="titlebar">
              <span>Install from a checkout</span>
              <CopyButton text={INSTALL} />
            </div>
            <pre>{INSTALL}</pre>
          </div>
          <p className="note">
            Claude spend is capped at $5 a day by default. Change it with{' '}
            <code>opencode config set budget.dailyUsd 2</code>. Full docs are in the{' '}
            <a href={`${REPO}#readme`}>README</a>.
          </p>
        </section>
      </main>

      <footer className="footer">
        <span className="brand small">
          <Logo size={20} decorative /> openCODE
        </span>
        <span>
          MIT licensed · <a href={REPO}>GitHub</a> · <a href={`${REPO}/releases`}>Releases</a> ·{' '}
          <a href={`${REPO}/blob/main/docs/ARCHITECTURE.md`}>Architecture</a>
        </span>
      </footer>
    </>
  );
}
