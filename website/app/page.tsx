import {
  BookIcon,
  ChecklistIcon,
  CommentIcon,
  CreditCardIcon,
  DeviceDesktopIcon,
  EyeIcon,
  FilterIcon,
  KeyIcon,
  MarkGithubIcon,
  PencilIcon,
  PersonIcon,
  StarIcon,
  SyncIcon,
  TelescopeIcon,
  TerminalIcon,
} from '@primer/octicons-react';
import type { Icon } from '@primer/octicons-react';
import { CodeButton } from '@/components/CodeButton';
import { CopyButton } from '@/components/CopyButton';
import { IssueDemo } from '@/components/IssueDemo';
import { ItemTabs } from '@/components/ItemTabs';

const REPO = 'https://github.com/kanavgoyal898/openCODE';

const INSTALL = `git clone ${REPO}.git
cd openCODE
npm ci
npm run package                          # builds everything and the .vsix
npm install -g ./packages/cli            # puts \`opencode\` on your PATH
code --install-extension opencode-*.vsix # the VS Code extension
opencode add owner/name                  # watch your first repo`;

const STEPS: { icon: Icon; title: string; cost: string; body: string }[] = [
  {
    icon: SyncIcon,
    title: 'Poll',
    cost: 'Free',
    body: 'Every five minutes openCODE asks GitHub what changed, using ETags, so a quiet repo uses no rate limit. Items that were already open when you added the repo go to the backlog instead of the queue.',
  },
  {
    icon: FilterIcon,
    title: 'Filter',
    cost: 'Free',
    body: 'Bots, draft pull requests, excluded labels and keywords are dropped before Claude sees anything.',
  },
  {
    icon: TelescopeIcon,
    title: 'Triage',
    cost: 'Claude Haiku',
    body: 'A short run decides whether the item is relevant to you and estimates its category and difficulty.',
  },
  {
    icon: ChecklistIcon,
    title: 'Plan',
    cost: 'Claude Sonnet',
    body: 'Claude reads the code in a fresh worktree and writes a plan and a draft reply or review. Results are cached by their inputs, so asking again costs nothing until the item changes.',
  },
  {
    icon: PersonIcon,
    title: 'You decide',
    cost: 'Your call',
    body: 'Edit and post the draft, refine the plan, have Claude implement it on its own branch, open a pull request, or ignore the item.',
  },
];

const RULES: { icon: Icon; title: string; body: string }[] = [
  {
    icon: CommentIcon,
    title: 'Draft-only',
    body: 'Nothing is posted to GitHub and no code is written until you approve the exact text. Every post is logged.',
  },
  {
    icon: EyeIcon,
    title: 'Read-only analysis',
    body: 'Triage and plan runs can read files and git history. They cannot edit, write or run commands.',
  },
  {
    icon: CreditCardIcon,
    title: 'A daily spending cap',
    body: 'Cached results first, the cheapest model that does the job, and a daily budget of $5 unless you change it.',
  },
  {
    icon: PencilIcon,
    title: 'Your edits win',
    body: 'Plans, drafts and repo profiles you edit are never overwritten by a later run.',
  },
  {
    icon: KeyIcon,
    title: 'No stored tokens',
    body: 'Your GitHub token comes from the gh CLI each time it is needed. It is never written to disk or to logs.',
  },
];

export default function Home() {
  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="header">
        <div className="container header__inner">
          <a href="#main" className="brand">
            openCODE
          </a>
          <nav className="header__nav" aria-label="Page sections">
            <a href="#how">How it works</a>
            <a href="#rules">Rules</a>
            <a href="#install">Install</a>
          </nav>
          <a className="btn btn--small" href={REPO}>
            <StarIcon size={16} /> Star on GitHub
          </a>
        </div>
      </header>

      <main id="main">
        <section className="container hero">
          <h1>Every new issue arrives with a plan.</h1>
          <p className="lede">
            openCODE watches the GitHub repos you choose. Claude Code reads each new issue and pull request
            against a local copy of the code, then drafts a plan and a reply. Nothing is posted until you
            approve it.
          </p>
          <div className="hero__actions">
            <a className="btn btn--primary btn--large" href="#install">
              Install openCODE
            </a>
            <a className="btn btn--large" href={REPO}>
              <MarkGithubIcon size={16} /> View the source
            </a>
          </div>
          <p className="hero__hint">Try the draft below: edit it, discard it, or approve it.</p>
          <IssueDemo />
        </section>

        <section className="container section" aria-labelledby="tabs-title">
          <div className="section__intro">
            <h2 id="tabs-title">Issues and pull requests, kept apart</h2>
            <p>
              The VS Code sidebar and the <code>opencode</code> CLI split each repo the way GitHub does, and
              tag items with the repo&apos;s own labels. The status on the right is openCODE&apos;s: what it
              has done, and what is waiting for you.
            </p>
          </div>
          <ItemTabs />
          <div className="clients">
            <div className="clients__item">
              <DeviceDesktopIcon size={24} />
              <div>
                <h3>In VS Code</h3>
                <p>
                  A sidebar, a live panel for each item, and plans and drafts that open as editable documents.
                </p>
              </div>
            </div>
            <div className="clients__item">
              <TerminalIcon size={24} />
              <div>
                <h3>In the terminal</h3>
                <p>
                  <code>opencode inbox</code>, <code>show</code>, <code>plan</code>, <code>draft post</code>:
                  the same data, the same approvals.
                </p>
              </div>
            </div>
          </div>
        </section>

        <section id="how" className="container section" aria-labelledby="how-title">
          <div className="section__intro">
            <h2 id="how-title">What happens to each new item</h2>
            <p>
              A small daemon on your machine does the work. The free steps run first, so Claude only sees
              items worth your time.
            </p>
          </div>
          <ol className="timeline">
            {STEPS.map(({ icon: StepIcon, title, cost, body }) => (
              <li key={title} className="timeline__item">
                <span className="timeline-badge">
                  <StepIcon size={16} />
                </span>
                <div>
                  <h3>
                    {title} <span className="label">{cost}</span>
                  </h3>
                  <p>{body}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>

        <section id="rules" className="container section" aria-labelledby="rules-title">
          <div className="section__intro">
            <h2 id="rules-title">Rules it won&apos;t break</h2>
            <p>These are enforced in code and covered by tests. They aren&apos;t settings you can forget.</p>
          </div>
          <ul className="box rules">
            {RULES.map(({ icon: RuleIcon, title, body }) => (
              <li key={title} className="rules__row">
                <RuleIcon size={16} />
                <div>
                  <h3>{title}</h3>
                  <p>{body}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section id="install" className="container section" aria-labelledby="install-title">
          <div className="section__intro section__intro--row">
            <div>
              <h2 id="install-title">Install</h2>
              <p>From a checkout, on macOS or Linux. It takes about two minutes.</p>
            </div>
            <CodeButton cloneUrl={`${REPO}.git`} />
          </div>
          <article className="box readme">
            <div className="box__head">
              <BookIcon size={16} /> <b>README.md</b>
            </div>
            <div className="markdown">
              <h3>Requirements</h3>
              <table>
                <thead>
                  <tr>
                    <th>Tool</th>
                    <th>Why</th>
                    <th>Check</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Node.js 24+</td>
                    <td>Runs the daemon and the CLI</td>
                    <td>
                      <code>node -v</code>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <a href="https://cli.github.com/">GitHub CLI</a>, logged in
                    </td>
                    <td>Gives openCODE your GitHub token at runtime</td>
                    <td>
                      <code>gh auth status</code>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <a href="https://docs.claude.com/en/docs/claude-code">Claude Code</a>, logged in
                    </td>
                    <td>Does the analysis</td>
                    <td>
                      <code>claude --version</code>
                    </td>
                  </tr>
                  <tr>
                    <td>git 2.40+</td>
                    <td>Local copies and worktrees</td>
                    <td>
                      <code>git --version</code>
                    </td>
                  </tr>
                  <tr>
                    <td>VS Code 1.95+</td>
                    <td>Optional, for the extension</td>
                    <td>
                      <code>code --version</code>
                    </td>
                  </tr>
                </tbody>
              </table>
              <h3>Install</h3>
              <div className="snippet">
                <pre>
                  <code>{INSTALL}</code>
                </pre>
                <div className="snippet__copy">
                  <CopyButton text={INSTALL} label="Copy the install commands" />
                </div>
              </div>
              <p>
                Then add more repos with <code>opencode add owner/name</code> or the <b>+</b> button in the
                sidebar. Claude spend is capped at $5 a day; lower it with{' '}
                <code>opencode config set budget.dailyUsd 2</code>. The full guide is in the{' '}
                <a href={`${REPO}#readme`}>README on GitHub</a>.
              </p>
            </div>
          </article>
        </section>
      </main>

      <footer className="footer">
        <div className="container footer__inner">
          <span className="brand brand--small">openCODE</span>
          <nav aria-label="Project links">
            <a href={REPO}>Source</a>
            <a href={`${REPO}/releases`}>Releases</a>
            <a href={`${REPO}/blob/main/docs/ARCHITECTURE.md`}>Architecture</a>
            <a href={`${REPO}/blob/main/LICENSE`}>MIT License</a>
          </nav>
          <p className="footer__note">An independent open-source project. Not affiliated with GitHub.</p>
        </div>
      </footer>
    </>
  );
}
