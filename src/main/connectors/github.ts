import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { win32 } from 'node:path';
import { z } from 'zod';

// Never search PATH, a project directory, user-installed shims, or a configured
// executable. Only an unreparsed, machine-installed GitHub CLI is eligible.
const GH_PATHS = ['C:\\Program Files\\GitHub CLI\\gh.exe', 'C:\\Program Files (x86)\\GitHub CLI\\gh.exe'];
const noArgs = z.strictObject({});
const repoArgs = z.strictObject({
  owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/),
  repo: z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/),
});
const githubUrl = z.string().startsWith('https://github.com/');
const viewer = z.object({
  login: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  id: z.string().regex(/^[A-Za-z0-9_+/=-]{1,128}$/),
  url: githubUrl,
});
const metadata = z.object({
  nameWithOwner: z.string(), url: githubUrl, description: z.string().nullable(),
  isPrivate: z.boolean(), isArchived: z.boolean(), updatedAt: z.string(),
  defaultBranchRef: z.object({ name: z.string() }).nullable(),
});
const issues = z.object({
  nameWithOwner: z.string(),
  issues: z.object({ nodes: z.array(z.object({
    number: z.number().int().positive(), title: z.string(), url: githubUrl,
    state: z.enum(['OPEN', 'CLOSED']), updatedAt: z.string(),
  })).max(30) }),
});
const response = z.object({
  errors: z.never().optional(),
  data: z.object({ viewer, repository: z.unknown().optional() }),
});

async function githubCli(): Promise<string> {
  if (process.platform === 'win32') {
    for (const candidate of GH_PATHS) {
      try {
        const actual = await realpath(candidate);
        if (actual.toLowerCase() === candidate.toLowerCase()) return actual;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') break;
      }
    }
  }
  throw new Error('GITHUB_CLI_UNAVAILABLE');
}

async function queryGithub(query: string, repo?: z.infer<typeof repoArgs>) {
  const file = await githubCli();
  const appData = process.env.APPDATA;
  if (!appData || !/^[A-Za-z]:\\/.test(appData)) throw new Error('GITHUB_CLI_UNAVAILABLE');
  const argv = ['api', 'graphql', '--hostname', 'github.com', '--raw-field', `query=${query}`];
  if (repo) argv.push('--raw-field', `owner=${repo.owner}`, '--raw-field', `repo=${repo.repo}`);
  // Let gh use its normal Windows login. Do not inherit tokens, host, debug,
  // proxy, Git, pager, aliases from the workspace, or config path overrides.
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let result: unknown;
  try {
    execFile(file, argv, {
      cwd: win32.dirname(file), shell: false, windowsHide: true, encoding: 'utf8',
      timeout: 12_000, maxBuffer: 512 * 1024,
      env: {
        APPDATA: appData, SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE,
        LOCALAPPDATA: process.env.LOCALAPPDATA, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1',
        GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat',
      },
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    result = JSON.parse(await promise);
  } catch {
    throw new Error('GITHUB_REQUEST_FAILED');
  }
  const parsed = response.safeParse(result);
  if (!parsed.success) throw new Error('GITHUB_RESPONSE_INVALID');
  return parsed.data.data;
}

const VIEWER = 'viewer { login id url }';
const USER_QUERY = `query { ${VIEWER} }`;
const REPOSITORY = 'url description isPrivate isArchived updatedAt defaultBranchRef { name }';
const ISSUES = 'issues(first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { number title url state updatedAt } }';

function accountOf(user: z.infer<typeof viewer>): string {
  return `${user.login}#${user.id}`;
}

export async function discoverGithub(): Promise<{
  account: string;
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown>; write: boolean }>;
}> {
  const user = await queryGithub(USER_QUERY);
  return {
    account: accountOf(user.viewer),
    tools: [
      { name: 'get_authenticated_user', description: 'Read the signed-in GitHub user.', inputSchema: z.toJSONSchema(noArgs), write: false },
      { name: 'get_repository', description: 'Read GitHub repository metadata.', inputSchema: z.toJSONSchema(repoArgs), write: false },
      { name: 'list_issues', description: 'Read the 30 most recently updated repository issues.', inputSchema: z.toJSONSchema(repoArgs), write: false },
    ],
  };
}

export async function callGithub(account: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'get_authenticated_user') {
    if (!noArgs.safeParse(args).success) throw new Error('GITHUB_ARGS_INVALID');
    const result = await queryGithub(USER_QUERY);
    if (accountOf(result.viewer) !== account) throw new Error('GITHUB_ACCOUNT_CHANGED');
    return result.viewer;
  }
  if (name !== 'get_repository' && name !== 'list_issues') throw new Error('GITHUB_TOOL_NOT_FOUND');
  const input = repoArgs.safeParse(args);
  if (!input.success) throw new Error('GITHUB_ARGS_INVALID');
  // Ask for viewer and repository in one fixed, read-only query. Separate gh
  // invocations could read the result under a different active account.
  const fields = name === 'get_repository' ? REPOSITORY : ISSUES;
  const result = await queryGithub(`query($owner: String!, $repo: String!) {
    ${VIEWER}
    repository(owner: $owner, name: $repo) { nameWithOwner ${fields} }
  }`, input.data);
  if (accountOf(result.viewer) !== account) throw new Error('GITHUB_ACCOUNT_CHANGED');
  const parsed = (name === 'get_repository' ? metadata : issues).safeParse(result.repository);
  if (!parsed.success) throw new Error('GITHUB_RESPONSE_INVALID');
  const requested = `${input.data.owner}/${input.data.repo}`;
  if (parsed.data.nameWithOwner.toLowerCase() !== requested.toLowerCase()) throw new Error('GITHUB_REPOSITORY_CHANGED');
  return 'issues' in parsed.data ? parsed.data.issues.nodes : parsed.data;
}
