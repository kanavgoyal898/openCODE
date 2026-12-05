'use client';

import {
  CheckIcon,
  CpuIcon,
  CommentIcon,
  IssueOpenedIcon,
  LogIcon,
  TelescopeIcon,
  UndoIcon,
} from '@primer/octicons-react';
import { useState } from 'react';
import { GhLabel } from './GhLabel';

type State = 'draft' | 'editing' | 'posted' | 'discarded';

const INITIAL_REPLY =
  "Thanks for the report! The config loader skips the defaults when a key is missing, so `port` ends up undefined. I'd fix this by merging the defaults before validation, with a test for an empty config. Happy to open a PR.";

/** Renders `code` spans in a plain string, the way GitHub renders inline code in a comment. */
function Inline({ text }: { text: string }) {
  return (
    <>
      {text
        .split(/(`[^`]+`)/)
        .map((part, i) =>
          part.startsWith('`') && part.endsWith('`') && part.length > 1 ? (
            <code key={i}>{part.slice(1, -1)}</code>
          ) : (
            part
          ),
        )}
    </>
  );
}

type AvatarColor = 'blue' | 'green';

/** A Primer avatar: round for people, square for apps and bots. Colours come from Primer's label palette. */
function Avatar({ initial, color }: { initial: string; color: AvatarColor }) {
  return (
    <span
      className="avatar"
      style={{
        background: `var(--label-${color}-bgColor-rest)`,
        color: `var(--label-${color}-fgColor-rest)`,
      }}
      aria-hidden
    >
      {initial}
    </span>
  );
}

function AppAvatar() {
  return (
    <span className="avatar avatar--app" aria-hidden>
      <CpuIcon size={24} />
    </span>
  );
}

/**
 * A GitHub issue page as openCODE sees it: the reporter's comment, openCODE's local triage,
 * and a draft reply that stays on your machine until you approve it. Every button works.
 */
export function IssueDemo() {
  const [state, setState] = useState<State>('draft');
  const [reply, setReply] = useState(INITIAL_REPLY);
  const [edit, setEdit] = useState(INITIAL_REPLY);
  const [edited, setEdited] = useState(false);

  const reset = () => {
    setState('draft');
    setReply(INITIAL_REPLY);
    setEdit(INITIAL_REPLY);
    setEdited(false);
  };

  return (
    <div className="issue" aria-label="Interactive example: an issue with an openCODE draft">
      <div className="issue__head">
        <h2 className="issue__title">
          Crash when config.json is empty <span className="issue__num">#123</span>
        </h2>
        <div className="issue__meta">
          <span className="state state--open">
            <IssueOpenedIcon size={16} /> Open
          </span>
          <span>
            <b>alice</b> opened this issue 2 hours ago in <b>acme/app</b>
          </span>
        </div>
      </div>

      <div className="issue__body">
        <div className="timeline-comment">
          <Avatar initial="a" color="blue" />
          <div className="comment">
            <div className="comment__head">
              <b>alice</b> commented 2 hours ago
            </div>
            <div className="comment__body">
              <p>
                <Inline text="Running `app start` with `{}` in `config.json` throws `TypeError: Cannot read properties of undefined (reading 'port')`." />
              </p>
              <p>I expected it to fall back to the default port.</p>
            </div>
          </div>
        </div>

        <div className="event">
          <span className="timeline-badge">
            <TelescopeIcon size={16} />
          </span>
          <span>
            <b>openCODE</b> triaged this on your machine: <span className="label">relevant</span>{' '}
            <span className="label">bug</span> <span className="label">easy</span>
          </span>
        </div>

        <div className="event">
          <span className="timeline-badge">
            <CommentIcon size={16} />
          </span>
          <span>
            <b>openCODE</b> wrote a plan with Claude Sonnet: merge <code>DEFAULTS</code> in{' '}
            <code>src/config.ts</code> before validating, then add a test for <code>{'{}'}</code>.
          </span>
        </div>

        {state === 'discarded' ? (
          <div className="event">
            <span className="timeline-badge">
              <UndoIcon size={16} />
            </span>
            <span>
              You discarded the draft. Nothing was posted.{' '}
              <button type="button" className="link" onClick={reset}>
                Restore the draft
              </button>
            </span>
          </div>
        ) : (
          <div className="timeline-comment">
            {state === 'posted' ? <Avatar initial="y" color="green" /> : <AppAvatar />}
            <div className={`comment ${state === 'posted' ? '' : 'comment--draft'}`}>
              <div className="comment__head">
                {state === 'posted' ? (
                  <span>
                    <b>you</b> commented just now
                  </span>
                ) : (
                  <span>
                    <b>openCODE</b> drafted a reply{edited ? ' (edited by you)' : ''}
                  </span>
                )}
                {state === 'posted' ? (
                  <span className="label label--success">Posted</span>
                ) : (
                  <span className="label label--attention">Draft, only on your machine</span>
                )}
              </div>
              {state === 'editing' ? (
                <div className="comment__body">
                  <label className="sr-only" htmlFor="draft-edit">
                    Edit the draft reply
                  </label>
                  <textarea
                    id="draft-edit"
                    className="textarea"
                    rows={5}
                    value={edit}
                    onChange={(e) => setEdit(e.target.value)}
                  />
                  <div className="comment__actions">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setEdit(reply);
                        setState('draft');
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={!edit.trim()}
                      onClick={() => {
                        const next = edit.trim();
                        setEdited(edited || next !== reply);
                        setReply(next);
                        setEdit(next);
                        setState('draft');
                      }}
                    >
                      Save draft
                    </button>
                  </div>
                </div>
              ) : (
                <div className="comment__body">
                  <p>
                    <Inline text={reply} />
                  </p>
                  {state === 'draft' && (
                    <div className="comment__actions">
                      <button type="button" className="btn btn--danger" onClick={() => setState('discarded')}>
                        Discard
                      </button>
                      <button type="button" className="btn" onClick={() => setState('editing')}>
                        Edit
                      </button>
                      <button type="button" className="btn btn--primary" onClick={() => setState('posted')}>
                        Approve and post
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {state === 'posted' && (
          <div className="event event--appear" role="status">
            <span className="timeline-badge timeline-badge--success">
              <CheckIcon size={16} />
            </span>
            <span>
              Posted your approved text exactly as written, and recorded it in the audit log.{' '}
              <button type="button" className="link" onClick={reset}>
                Reset the example
              </button>
            </span>
          </div>
        )}
      </div>

      <aside className="issue__side" aria-label="Issue details">
        <div className="side">
          <h3>Labels</h3>
          <div className="side__labels">
            <GhLabel name="bug" color="d73a4a" />
            <GhLabel name="good first issue" color="7057ff" />
          </div>
        </div>
        <div className="side">
          <h3>openCODE</h3>
          <p>Plan ready. Cost $0.08 with Sonnet; asking again costs $0 until the issue changes.</p>
        </div>
        <div className="side">
          <h3>Audit log</h3>
          <p className="side__log">
            <LogIcon size={16} /> {state === 'posted' ? '1 post, approved by you' : 'No posts yet'}
          </p>
        </div>
      </aside>
    </div>
  );
}
