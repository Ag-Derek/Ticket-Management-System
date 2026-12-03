// Handles a `/spelling add <word> [<word> ...]` comment on a pull request:
// adds the words to `words` in cspell.json on the PR's branch, in one commit,
// then starts the CI workflow again so the spelling check re-runs on it.
// For names, products and terms that cspell flags but are spelled correctly,
// so nobody has to edit cspell.json locally.
//
// Run from .github/workflows/spelling-commands.yml via actions/github-script.
// It never checks out or runs the PR's code: it reads and writes cspell.json
// through the API. Only people with write access to the repo can use it, and
// only on PRs from a branch in this repo (a fork's branch can't be pushed to).

const COMMAND_RE = /^\/spelling\s+add\s+(.+)$/im;
// A single word: letters, with apostrophes, hyphens or dots inside (O'Brien,
// Orcaa.ai). Nothing that could be a pattern or break the JSON.
const WORD_RE = /^[\p{L}][\p{L}\p{N}'’.-]{0,48}[\p{L}\p{N}]$|^[\p{L}]$/u;
const MAX_WORDS = 20;
const CONFIG_PATH = 'cspell.json';

// The words after `/spelling add`, split on spaces or commas, with any
// backticks around them dropped. Returns { words }, { error }, or
// { none: true } when no line starts with the command (say, a comment
// quoting the instructions), which is ignored without a reply.
function parseCommand(body) {
  const m = (body || '').match(COMMAND_RE);
  if (!m) return { none: true };
  const words = [...new Set(m[1].split(/[\s,]+/).map((w) => w.replace(/^`+|`+$/g, '')).filter(Boolean))];
  if (!words.length) return { error: 'Name at least one word, for example `/spelling add Kofi`.' };
  if (words.length > MAX_WORDS) return { error: `Add at most ${MAX_WORDS} words at a time.` };
  const bad = words.filter((w) => !WORD_RE.test(w));
  if (bad.length) {
    return { error: `These aren't single words, so nothing was added: ${bad.map((w) => '`' + w + '`').join(', ')}.` };
  }
  return { words };
}

// Appends words to the `words` array of cspell.json's text, keeping the rest
// of the file's layout as it is. cspell matches `words` regardless of case,
// so a word already listed in any case is skipped.
// Returns { text, added, skipped }.
function addWords(text, words) {
  const config = JSON.parse(text);
  const known = new Set((config.words || []).map((w) => w.toLowerCase()));
  const added = [];
  const skipped = [];
  for (const w of words) {
    if (known.has(w.toLowerCase())) skipped.push(w);
    else { added.push(w); known.add(w.toLowerCase()); }
  }
  if (!added.length) return { text, added, skipped };

  const start = text.search(/"words"\s*:\s*\[/);
  if (start === -1) throw new Error('cspell.json has no "words" list.');
  const close = text.indexOf(']', start);
  const body = text.slice(text.indexOf('[', start) + 1, close);
  const indent = (body.match(/\n([ \t]+)\S/) || [null, '    '])[1];
  const trimmed = body.replace(/\s+$/, '');
  const entries = added.map((w) => `${indent}${JSON.stringify(w)}`).join(',\n');
  const closingIndent = (body.match(/\n([ \t]*)$/) || [null, '  '])[1];
  const newBody = (trimmed ? `${trimmed},\n` : '\n') + entries + '\n' + closingIndent;
  const out = text.slice(0, text.indexOf('[', start) + 1) + newBody + text.slice(close);

  JSON.parse(out); // never commit a broken file
  return { text: out, added, skipped };
}

async function reply(github, context, body) {
  const { owner, repo } = context.repo;
  await github.rest.issues.createComment({ owner, repo, issue_number: context.issue.number, body });
}

async function react(github, context, content) {
  const { owner, repo } = context.repo;
  await github.rest.reactions.createForIssueComment({ owner, repo, comment_id: context.payload.comment.id, content });
}

module.exports = async function run({ github, context, core }) {
  const { owner, repo } = context.repo;
  const commenter = context.payload.comment.user.login;
  const parsed = parseCommand(context.payload.comment.body);
  if (parsed.none) return;

  const { data: perm } = await github.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: commenter });
  if (!['admin', 'maintain', 'write'].includes(perm.permission)) {
    await react(github, context, '-1');
    await reply(github, context, `Only people with write access to this repository can add words to the spelling list.`);
    return;
  }

  if (parsed.error) {
    await react(github, context, 'confused');
    await reply(github, context, parsed.error);
    return;
  }

  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: context.issue.number });
  if (pr.state !== 'open') {
    await react(github, context, 'confused');
    await reply(github, context, 'This pull request is closed, so nothing was added. Add the word on an open pull request.');
    return;
  }
  if (!pr.head.repo || pr.head.repo.full_name !== `${owner}/${repo}`) {
    await react(github, context, 'confused');
    await reply(github, context, `This pull request comes from a fork, which this command can't push to. Add the words to \`words\` in \`${CONFIG_PATH}\` on the branch instead.`);
    return;
  }

  const branch = pr.head.ref;
  const { data: file } = await github.rest.repos.getContent({ owner, repo, path: CONFIG_PATH, ref: branch });
  const current = Buffer.from(file.content, 'base64').toString('utf8');
  const { text, added, skipped } = addWords(current, parsed.words);
  const list = (ws) => ws.map((w) => '`' + w + '`').join(', ');

  if (!added.length) {
    await react(github, context, '+1');
    await reply(github, context, `Already in the spelling list: ${list(skipped)}. Nothing to add.`);
    return;
  }

  // file.sha makes this fail rather than overwrite if the branch moved on.
  const { data: commit } = await github.rest.repos.createOrUpdateFileContents({
    owner, repo, path: CONFIG_PATH, branch, sha: file.sha,
    content: Buffer.from(text, 'utf8').toString('base64'),
    message: `Add ${added.join(', ')} to the spelling list\n\nRequested by @${commenter} on #${pr.number}.`
  });

  // A commit made with the workflow's own token doesn't start other
  // workflows, so start CI on the branch by hand. Its spelling job finds this
  // PR and updates the spelling comments.
  try {
    await github.rest.actions.createWorkflowDispatch({ owner, repo, workflow_id: 'ci.yml', ref: branch });
  } catch (err) {
    core.warning(`Couldn't start CI again: ${err.message}`);
  }

  await react(github, context, '+1');
  await reply(github, context, [
    `Added ${list(added)} to the spelling list in ${commit.commit.sha.slice(0, 7)}.` +
      (skipped.length ? ` Already listed: ${list(skipped)}.` : ''),
    '',
    'CI is running again on this branch. Pull before you push more changes, since the branch has a new commit.'
  ].join('\n'));
};

module.exports.parseCommand = parseCommand;
module.exports.addWords = addWords;
