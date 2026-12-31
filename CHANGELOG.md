# Changelog

## Unreleased

- The extension works with versions **0.7.0 to 0.9.0** of `lreview`,
  `gerrit-cli` and `gerrit-dashboard`. **AI Settings → Utilities** tells when
  an installed one is too old or too new, and what to install.

**Reviews**

- Expand a running review to see the main reviewer and individual lenses.
  The timer includes time spent waiting for lenses. Usage counts include
  interrupted attempts and show a lower bound when billing is incomplete.
- Turn lenses off before starting a review, or choose the number of lens
  reviewers in **AI Settings → Agent**. The choice needs lreview 0.7.1 or
  later; 0.7.0 always runs five.
- Open each completed report as soon as it is ready. Completed reviews stay
  available if another commit in the batch fails or runs out of tokens.
- A review takes exactly the patchsets you ticked. If a newer one was uploaded
  meanwhile, the panel says so instead of reviewing it.
- Backport reports identify inherited findings and say whose problems they are.
- When lreview hands a review over to its fallback agent, the card, the report
  and the signature name the agent that really wrote it.
- Closing the window also stops a review that is still being prepared.

**Gerrit lists**

- Waiting Review and In progress are shown in **Groups** by default. A view
  you chose before stays.
- In progress has new groups: **Ready for landing**, **Merge conflicts**,
  **Rebased, comments open** and **Updated, my +1 kept**. A backport is ready
  with one positive vote, other changes with two.
- **Actions → Send Build** starts the builds of the ticked changes again with
  the comment `BUILD`, only where the build failed or never started.
- Filter the lists by author and see the state of each author's changes.
- Check conflicts on Gerrit patches and matching local commits. An optional
  conflicts report uses a separate Claude Code session.
- Changes you both review and carry are no longer left out of the lists.
- A refresh sends Gerrit fewer requests.

**Publishing**

- **Publish Gerrit reviews when finished (no vote)** is optional and off by
  default. When enabled at batch completion, it sends finished Gerrit reviews
  for their reviewed patchsets. Turning it off cancels pending sends. These
  reviews are always signed with the model, reasoning, lenses and lreview
  version.
- A review is not sent twice. Windows in the same profile share a record, and
  when Gerrit's answer is lost, the patchset is held until you say in the
  panel whether the review is there.
- Customize the review signature in **AI Settings → Agent**.
- `gerrit-cli` is not used when it is configured for a server other than
  `review.whamcloud.com`; a message says what to change.

**Accounts and limits**

- Select a Claude Code account for reviews.
- **AI Settings → Accounts** shows what is left of the limits of every
  connected Codex and Claude Code account.
- On Claude accounts billed for usage, such as Team and Enterprise, the
  **Review** tab shows **Monthly spend**: what is left of your personal limit,
  what you have spent and when it resets.
- When Claude cannot read the account limits, the last known ones stay on the
  **Review** tab, marked as such. API keys and cloud providers, which have no
  account limits, now say so.
- See cost estimates for additional Codex models.

**History**

- History automatically removes reports for landed or abandoned work. The
  report of a backport stays until the change lands on its own branch, and a
  cached abandonment alone cannot trigger deletion.
- Batches with very many findings open again after a restart.
- Usage statistics include Gerrit reviews of other workspaces.

**MCP**

- Keys, sign-in data and e-mail addresses are taken out of the errors and logs
  that agents read.
- `find_reviews` puts the reviews of the commit itself first and leaves out
  those known to be for another branch.
- `get_gerrit_queue` answers before the agent's time runs out, with the last
  known lists while the refresh goes on.
- Connecting Claude Code again also enables a disabled entry in its
  configuration.

## 0.1.1

- Support Auggie 1.2 sign-in, model selection and usage reporting with
  the updated `lreview` adapter. Reviews show token usage and billed USD or
  credits directly from the worker log. Auggie 0.x retains its account and
  session integration with the matching older adapter.
- On the **Review** tab, select **Use five review lenses for this run** for
  a Full review with Claude. The checkbox resets after launch. MCP clients
  can enable the same checks with `lenses: true` on `start_review`.
- From a Gerrit report, choose **Check current patchset for conflicts** to
  check both landing orders, spot duplicate test numbers or `fail_loc` values,
  and see which functions both patches edit. **Show conflict hunks** opens
  the conflicting lines for the selected pair of patches.
- Choose **Open Gerrit discussion** in a diff thread to read the latest
  replies, see whether the thread is resolved, and follow its link to Gerrit.
- **Start review** keeps Gerrit publication manual even when the `lreview`
  configuration sets `post = true`.
- In Gerrit CLI draft mode, **Save drafts in Gerrit** records the review as
  **Drafts saved** across restarts and prevents duplicate submissions. Open
  the change in Gerrit to publish the drafts.
- **Ready for landing** follows the Gerrit dashboard's vote threshold, CI
  status and blockers. Eligible backports can qualify with one positive vote.
- Review history and MCP count only unresolved findings. Informational
  `UPSTREAM` notes appear as resolved in the diff and are available as
  `notes` in MCP review lookups.
- Add Gerrit changes and look up reviews through MCP using project links
  that omit `/c/`. Adding a link to a specific patchset selects that patchset.
- History and MCP now mark a review as complete after saving its results.
  Clients can start the next review as soon as they see that status.

## 0.1.0

The first release: AI review of Lustre patches in the VS Code sidebar, through
[`lreview`](https://github.com/lustre-tools/llm_code_and_review_tools).

- **Review local commits and Gerrit changes together.** Tick commits of your
  branch and Gerrit patchsets, and they are reviewed in parallel, each in its
  own Git worktree pinned to its exact SHA. Your checkout and uncommitted edits
  are never touched.
- **The Lustre protocol**: the `review-core` deep dive of
  [review-prompts](https://github.com/verygreen/review-prompts), or a cheap
  single-pass **Light** review.
- **Your agent, your model**: Codex, Claude Code or Augment (Auggie CLI), with
  the models and reasoning levels the installed client reports.
- **Live progress**: each review's state, elapsed time, tokens, cost and, for
  Codex and Claude Code, the account limits left. **Cancel** keeps what is
  done.
- **Reports & History**: every review per repository, in Local and Gerrit
  tabs, with search, quick filters, hover cards and the general information of
  a review: its change on Gerrit with CI and votes, findings by kind and the
  files with findings.
- **Findings in the diff**: the reviewed commit in VS Code's multi-file diff,
  every finding a comment thread under its line, next to the unresolved Gerrit
  discussions of the patchset; the Comments panel jumps to any of them.
- **Local commits** show their state on Gerrit: the same commit, another
  version of it, merged, or a merge conflict.
- **Gerrit patches**: add a change by URL, or pick from **Waiting Review** and
  **In progress**, with CI, votes, owner replies and other people's AI reviews,
  as a list, cards or groups.
- **Checks before you publish**: someone else's AI review of the patchset, a
  newer patchset (and whether it touches files with findings), a merge
  conflict, and one AI review per patchset across all your VS Code windows.
- **Publish to Gerrit** on purpose: unlock, then publish the assessment and the
  inline comments to exactly the reviewed patchset, signed with your bot name,
  without a vote.
- **Self-review over MCP**: Codex, Claude Code or Auggie CLI can start a
  review of their own commit, read the findings, fix them and review only what
  changed.
- **AI Settings**: sign-in for each agent, the agent and model, the installed
  tools and the Gerrit connection, MCP connections, and housekeeping.
- **Six languages**: English, Deutsch, Español, 日本語, 简体中文 and Русский,
  following VS Code by default.
- The version in the panel's title opens this changelog.
