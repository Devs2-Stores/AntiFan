/**
 * Remote theme commands run by a Leader's worker.
 *
 * A worker is an OMP session the Leader started in another terminal; it runs
 * unattended, so the only thing that keeps it off a live storefront is code, not
 * its prompt. The rule the user set (03/11/2026): a worker may push to the theme id its `hrv`
 * workspace is bound to (`.haravan-cli_local.json`), live or copy alike, as long as `hrv theme info`
 * there succeeds and reports that same id, and the push carries `--nodelete` (a bare push deletes every
 * remote file the folder does not hold); it may push scoped files to one verified unpublished
 * Shopify theme; everything else that changes a theme on the shop waits for the user.
 *
 * Pure decision logic over the shell command text, kept free of fs/env/spawn so
 * it is testable as a table. `edit-guard.ts` decides whether the caller is a
 * worker and runs the one network check a verdict asks for (`hrv theme info -j`).
 */

import * as path from "node:path";

export const THEME_PUSH_CODES = {
  /** publish / delete / rename / duplicate / share, any Shopify write, or an unknown action. */
  REMOTE_OP: "REFUSED_THEME_REMOTE_OP",
  /** `--force` or `--prune`, or a Shopify push that is not scoped to named files. */
  PUSH_SCOPE: "REFUSED_THEME_PUSH_SCOPE",
  /** `hrv theme push` without `--nodelete`: the CLI would delete every remote file this folder does not hold. Fix: add `--nodelete`. */
  PUSH_NODELETE: "REFUSED_THEME_PUSH_NODELETE",
  /** `hrv theme push` that would send `config/settings_data.json` without naming it: add `--ignore config/settings_data.json` or name the files with `--only`. */
  PUSH_SETTINGS_DATA: "REFUSED_THEME_PUSH_SETTINGS_DATA",
  /** The command names a theme id other than the bound `.haravan-cli_local.json` one. */
  PUSH_FOREIGN_THEME: "REFUSED_THEME_PUSH_FOREIGN_THEME",
  /** `hrv theme dev` (a watcher that keeps writing) on the shop's live (`main`) theme, or a Shopify push with a live flag. */
  PUSH_LIVE: "REFUSED_THEME_PUSH_LIVE",
  /** No binding, or `hrv theme info` could not prove it reports the bound theme id. */
  PUSH_UNVERIFIED: "REFUSED_THEME_PUSH_UNVERIFIED",
  /** An `eval` cell names the theme CLI: a subprocess there escapes the shell-line checks. */
  VIA_EVAL: "REFUSED_THEME_VIA_EVAL",
  /** The line names the theme CLI in a shape the rules cannot read: wrapper, subshell, quoted, line-continued. */
  COMPLEX: "REFUSED_THEME_COMPLEX",
  /** Solo Dev belt 3: `theme delete|rm`, `--force`, `--prune`, `hrv|sapo logout`. */
  DESTRUCTIVE: "REFUSED_THEME_DESTRUCTIVE",
} as const;

export interface ThemeCommand {
  cli: "hrv" | "shopify" | "sapo" | "bizweb";
  /** First known action word after `theme`, or the first positional when none is known. */
  action: string;
  /** Numeric positional after the action (the `[value]` theme id), if any. */
  themeId: string | null;
  flags: string[];
  /** A `cd` / `pushd` / `Set-Location` ran earlier in the same command line. */
  dirChanged: boolean;
  /** The shell line holds more than one command (`;`, `&&`, `||`, `|`, `&`, line break), so this one is not alone on its line. */
  chained: boolean;
  /** The command text from the CLI word on, for refusals and the audit row. */
  text: string;
  /** Set on `hrv login|logout|select|whoiam|refresh-all` (Haravan sign-in): judged by `planHrvAuthCommand`, not as a theme action. */
  auth?: true;
}

const HRV_READ_ACTIONS: Record<string, true> = {
  list: true,
  info: true,
  fetch: true,
  pull: true,
  export: true,
  lint: true,
  console: true,
  help: true,
};
const HRV_SYNC_ACTIONS: Record<string, true> = { push: true, dev: true };
const SHOPIFY_READ_ACTIONS: Record<string, true> = {
  list: true,
  info: true,
  pull: true,
  check: true,
  package: true,
  open: true,
  init: true,
  console: true,
  profile: true,
  "language-server": true,
  help: true,
};
const KNOWN_ACTIONS: Record<string, true> = {
  ...HRV_READ_ACTIONS,
  ...HRV_SYNC_ACTIONS,
  ...SHOPIFY_READ_ACTIONS,
  publish: true,
  delete: true,
  rename: true,
  duplicate: true,
  share: true,
  upload: true,
};

/** First words that move the shell, so a later theme command no longer runs in the checked folder. */
const DIR_CHANGE_WORDS: Record<string, true> = {
  cd: true,
  pushd: true,
  popd: true,
  chdir: true,
  "set-location": true,
  "push-location": true,
  "pop-location": true,
  sl: true,
};

/** `cd`, `cd..`, `cd\`, `cd/d`, and a bare drive switch such as `D:` all move the shell. */
function isDirChangeToken(token: string): boolean {
  const lower = token.toLowerCase();
  return DIR_CHANGE_WORDS[lower] === true || /^(?:cd|chdir|sl)[.\\/]/.test(lower) || /^[a-z]:$/.test(lower);
}

/** The parser's segments: quotes become spaces, then split on `&&`, `||`, `;`, `|`, line breaks and `&`. */
function parserSegments(command: string): string[] {
  return command.replace(/["'`]/g, " ").split(/&&|\|\||[;|\r\n&]/);
}

/** A segment that starts a script in the current shell (`. x`, `source x`, `.\go.ps1`, `x.bat`): it may `cd`. */
function isScriptCall(first: string): boolean {
  if (cliOf(first) !== null) return false;
  return first === "." || first.toLowerCase() === "source" || /^\.[\\/]/.test(first) || /\.(?:ps1|bat|cmd|sh)$/i.test(first);
}

/**
 * True when the line may move the shell's folder: any directory-changing word as a token
 * anywhere (inside `{ }`, `( )`, quotes, `if`/`for` bodies, `iex '...'`), a bare drive switch,
 * or a segment that runs a script. Over-detection is intended: the cost is "open a new
 * terminal in the theme folder", the cost of a miss is a verdict against the wrong binding.
 */
export function startsDirChange(text: string): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  const stripped = text.replace(/["'`]/g, " ");
  if (stripped.split(/[\s{}();|&,]+/).some((token) => token.length > 0 && isDirChangeToken(token))) return true;
  return parserSegments(text).some((segment) => {
    const first = segment.split(/\s+/).find(Boolean);
    return first !== undefined && isScriptCall(first);
  });
}

/** `C:\x\hrv.cmd`, `./node_modules/.bin/haravan`, `shopify.exe`, `sapo` → `hrv` | `shopify` | `sapo` | null. */
function cliOf(token: string): "hrv" | "shopify" | "sapo" | "bizweb" | null {
  const base = path.win32.basename(path.posix.basename(token)).toLowerCase().replace(/\.(cmd|exe|ps1|bat|js|mjs|cjs)$/, "");
  if (base === "hrv" || base === "haravan" || base === "haravan-cli") return "hrv";
  if (base === "shopify") return "shopify";
  if (base === "sapo") return "sapo";
  if (base === "bizweb") return "bizweb";
  return null;
}

/**
 * Every `hrv|haravan|shopify ... theme <action>` in a shell line. Quotes are
 * dropped before splitting, so a call wrapped in `powershell -Command "..."` or
 * `cmd /c "..."` is still seen; a quoted mention (`echo "hrv theme push"`) is
 * over-detected on purpose - a false refusal is a question to the user, a missed
 * push is a changed shop.
 */
export function parseThemeCommands(command: string, opts: { auth?: boolean } = {}): ThemeCommand[] {
  if (typeof command !== "string" || command.length === 0) return [];
  const found: ThemeCommand[] = [];
  const segments = parserSegments(command);
  // `;`, `&&`, `||`, `|`, `&`, a line break (the split above, which also cuts `2>&1`) or a redirect into / out of a file (`> out`, `>/dev/null`, `< in`).
  const chained = segments.filter((segment) => segment.trim().length > 0).length > 1 || /[<>]/.test(segments.join(" "));
  let dirChanged = false;
  for (const segment of segments) {
    const tokens = segment.split(/\s+/).filter(Boolean);
    const first = tokens[0];
    if (first !== undefined && isDirChangeToken(first)) dirChanged = true;
    for (let i = 0; i < tokens.length; i += 1) {
      const cli = cliOf(tokens[i] ?? "");
      if (cli === null) continue;
      if (cli === "sapo") {
        const top = tokens.slice(i + 1).find((token) => !token.startsWith("-"));
        if (top !== undefined && SAPO_TOP_SET[top.toLowerCase()] === true) {
          found.push({
            cli,
            action: top.toLowerCase() === "pull" ? "fetch" : top.toLowerCase(),
            themeId: null,
            flags: tokens.slice(i + 1).filter((token) => token.startsWith("-")).map((token) => token.toLowerCase()),
            dirChanged,
            chained,
            text: tokens.slice(i).join(" "),
          });
          break;
        }
      }
      if (cli === "hrv" && opts.auth !== false) {
        const word = tokens.slice(i + 1).find((token) => !token.startsWith("-"))?.toLowerCase();
        if (word !== undefined && HRV_AUTH_SET[word] === true) {
          found.push({
            cli,
            action: word,
            themeId: null,
            flags: tokens.slice(i + 1).filter((token) => token.startsWith("-")).map((token) => token.toLowerCase()),
            dirChanged,
            chained,
            text: tokens.slice(i).join(" "),
            auth: true,
          });
          break;
        }
      }
      const themeAt = tokens.indexOf("theme", i + 1);
      if (themeAt === -1) continue;
      // Global options may sit between the CLI word and `theme`; any other word means
      // `theme` belongs to something else (`hrv org theme`, `shopify app ...`).
      if (tokens.slice(i + 1, themeAt).some((token) => !token.startsWith("-"))) continue;
      const rest = tokens.slice(themeAt + 1);
      const positionals = rest.filter((token) => !token.startsWith("-"));
      const action =
        positionals.find((token) => KNOWN_ACTIONS[token.toLowerCase()] === true)?.toLowerCase() ??
        positionals[0]?.toLowerCase() ??
        "";
      const afterAction = action ? rest.slice(rest.findIndex((token) => token.toLowerCase() === action) + 1) : [];
      const themeId = afterAction.find((token) => /^\d+$/.test(token)) ?? null;
      found.push({
        cli,
        action,
        themeId,
        flags: rest.filter((token) => token.startsWith("-")).map((token) => token.toLowerCase()),
        dirChanged,
        chained,
        text: tokens.slice(i).join(" "),
      });
      i = tokens.length;
    }
  }
  return found;
}

export type ThemeCommandPlan =
  | { decision: "allow" }
  | { decision: "block"; code: string; reason: string }
  /** Allowed only if `hrv theme info -j` in the theme root succeeds and reports `themeId`; `hrv theme dev` also needs a non-`main` role. */
  | { decision: "verify-draft"; themeId: string }
  /**
   * A scoped `shopify theme push` at one numeric theme of one store. Allowed only if
   * `shopify theme list --id <themeId> --store <store> --json` reports exactly that theme with role
   * `unpublished` or `development`.
   */
  | { decision: "verify-shopify-draft"; themeId: string; store: string }
  /** A scoped `sapo theme push --only <glob>`. Allowed only if `sapo theme info --json` in the theme root returns the theme `themeId` bound in `.sapo-cli_local.json`; a role `main` (live) theme also needs `--yes`. */
  | { decision: "verify-sapo-bound"; themeId: string };

const ASK =
  "Stop and report STATUS: NEEDS_INPUT to the Leader with the exact command; only the user can approve it.";

const HRV_AUTH_WORDS = "login|logout|select|whoiam|refresh-all";
const HRV_AUTH_SET: Record<string, true> = Object.fromEntries(HRV_AUTH_WORDS.split("|").map((word) => [word, true]));
const HRV_AUTH_ALLOWED_TEXT = "hrv whoiam, hrv refresh-all (no --force), hrv select <org_id>, hrv login --no-open [--org <org_id>]";

/**
 * One Haravan sign-in command of a worker (user rule 09/11/2026): `whoiam`, `refresh-all` without
 * `--force`, `select <org_id>` and `login --no-open`, each alone on its line and with no option
 * before the command word. Everything else (`logout`, a bare `select` or `login`, `-t`/`--token`,
 * `--print-url`) stays the user's. The hook cannot tell whether the Leader named the line in the
 * worker's prompt; that part of the rule lives in the prompt. `boundOrgId` is the `org_id` of the
 * `.haravan-cli_local.json` the line runs under (null when the folder has none): `select` of another
 * org is refused, because the login round signs in for the org of the folder it was dispatched to.
 */
function planHrvAuthCommand(cmd: ThemeCommand, boundOrgId: string | null = null): ThemeCommandPlan {
  const block = (why: string): ThemeCommandPlan => ({
    decision: "block",
    code: THEME_PUSH_CODES.REMOTE_OP,
    reason: `${THEME_PUSH_CODES.REMOTE_OP}: '${cmd.text}' ${why} Haravan sign-in is approved only by the Leader in the worker's prompt (E:/Work/AGENTS.md §8, bullet "Đăng nhập Haravan do Leader duyệt"), and only as ${HRV_AUTH_ALLOWED_TEXT}, each alone on its line. ${ASK}`,
  });
  const tokens = cmd.text.split(/\s+/).filter(Boolean);
  if ((tokens[1] ?? "").startsWith("-")) return block("has an option before the command word.");
  const args = tokens.slice(2).map((token) => token.toLowerCase());
  if (args.some((arg) => arg === "--help" || arg === "-h")) return { decision: "allow" };
  if (cmd.chained) {
    return block("is chained with another command on the same line (;, &&, ||, |, &, line break, or a redirect such as 2>&1).");
  }
  if (cmd.dirChanged) {
    return block("may not run in the folder that was checked: a cd, pushd, Set-Location or script ran before it in this line or earlier in this terminal.");
  }
  switch (cmd.action) {
    case "whoiam":
      return args.length === 0 ? { decision: "allow" } : block("takes no argument or option.");
    case "refresh-all":
      if (args.length === 0) return { decision: "allow" };
      if (args.some((arg) => arg === "--force" || arg.startsWith("--force=") || isShortBundleWith(arg, "f"))) {
        return block("uses --force, which rotates the token of every org, fresh ones included.");
      }
      return block("takes no argument or option.");
    case "select":
      if (!(args.length === 1 && /^\d+$/.test(args[0] ?? ""))) {
        return block("must be 'select <org_id>' with one numeric org id and nothing else; a bare select opens an interactive menu.");
      }
      if (boundOrgId !== null && args[0] !== boundOrgId) {
        return block(
          `selects org ${args[0]}, but the theme folder this line runs in is bound to org ${boundOrgId} (.haravan-cli_local.json org_id). Run 'hrv select ${boundOrgId}' only; if org ${boundOrgId} is not in the OrgSelect list of the account that signed in, select nothing and report STATUS: NEEDS_INPUT naming the shops you can see (names only).`,
        );
      }
      return { decision: "allow" };
    case "login": {
      if (args.length === 1 && args[0] === "--no-open") return { decision: "allow" };
      if (args.length === 3 && args[0] === "--no-open" && args[1] === "--org" && /^\d+$/.test(args[2] ?? "")) {
        if (boundOrgId !== null && args[2] !== boundOrgId) {
          return block(
            `logs in for org ${args[2]}, but the theme folder this line runs in is bound to org ${boundOrgId} (.haravan-cli_local.json org_id). Run 'hrv login --no-open --org ${boundOrgId}' only.`,
          );
        }
        return { decision: "allow" };
      }
      return block("must be exactly 'login --no-open' or 'login --no-open --org <org_id>'; a bare login opens a browser, and -t/--token, --print-url or any other option is refused.");
    }
    default:
      return block(`is '${cmd.action}', which a worker may not run.`);
  }
}

/**
 * Actions that only print: nothing on the shop and nothing in the folder changes, so a worker may
 * filter their output (`hrv theme info --json 2>&1 | head`, `cat .haravan-cli_local.json; echo; hrv theme info`).
 * The 17/11 audit corpus (H-1, `fp-cat-binding-file-then-theme-info`, `fp-read-binding-file-pipe-head-then-info`)
 * keeps them readable; everything else a worker may run writes (`fetch`, `pull`, `export`, `push`, `dev`, ...).
 */
const PRINT_ONLY_ACTIONS: Record<string, true> = { list: true, info: true, help: true, lint: true, check: true, "": true };

/**
 * A Leader worker's reading of one command: `planThemeCommand`, and then E:/Work/AGENTS.md §8 -
 * a theme command that writes (the files in the folder or the shop: `fetch`, `pull`, `export`, `push`,
 * `dev`, a scoped `shopify theme push`, `shopify theme dev`, ...) is ONE plain command alone on its
 * line. One that would be allowed or sent on to a probe but shares its line with another command or a
 * redirect (`;`, `&&`, `||`, `|`, `&`, a line break, `> out`, `>/dev/null`, `2>&1`) is refused as
 * COMPLEX. Print-only actions (`PRINT_ONLY_ACTIONS`) may still be chained. A command `planThemeCommand`
 * already refuses keeps its own code. The Leader's own guard keeps using `planThemeCommand`: it only
 * asks whether a command writes, and chains reads freely.
 */
export function planWorkerThemeCommand(cmd: ThemeCommand, boundThemeId: string | null, boundOrgId: string | null = null): ThemeCommandPlan {
  const plan = planThemeCommand(cmd, boundThemeId, boundOrgId);
  if (plan.decision === "block" || !cmd.chained || cmd.flags.some((flag) => flag === "--help" || flag === "-h") || PRINT_ONLY_ACTIONS[cmd.action] === true) {
    // `hrv theme fetch <id>` writes .haravan-cli_local.json: run in a folder bound to another theme it re-points the
    // folder at <id>, so the next push goes there. A folder bound to one theme must never be turned into a folder bound to
    // another by a worker's fetch. Only an unbound folder may fetch another id (that is how a new folder gets its binding).
    // A chained line is refused as COMPLEX first.
    if (plan.decision === "allow" && cmd.cli === "hrv" && cmd.action === "fetch" && cmd.themeId !== null && boundThemeId !== null && cmd.themeId !== boundThemeId && !cmd.flags.some((flag) => flag === "--help" || flag === "-h")) {
      return {
        decision: "block",
        code: THEME_PUSH_CODES.PUSH_FOREIGN_THEME,
        reason: `${THEME_PUSH_CODES.PUSH_FOREIGN_THEME}: '${cmd.text}' fetches theme ${cmd.themeId}, but this workspace is bound to theme ${boundThemeId} (.haravan-cli_local.json), and hrv theme fetch <id> re-points the folder at <id> (a later push would go there). Fetch only the bound id here; a copy of a file from another theme goes through the other theme's own folder. ${ASK}`,
      };
    }
    return plan;
  }
  return {
    decision: "block",
    code: THEME_PUSH_CODES.COMPLEX,
    reason: `${THEME_PUSH_CODES.COMPLEX}: '${cmd.text}' shares its line with another command or a redirect (;, &&, ||, |, &, line break, or a redirect such as >out, >/dev/null, 2>&1). A theme command must be one plain command alone on its line (E:/Work/AGENTS.md §8), run with the bash tool's cwd set to the theme folder and no output filter; read its output as it comes. ${ASK}`,
  };
}

/**
 * One command against the worker's bound theme id (`null` when the workspace has
 * no `.haravan-cli_local.json`).
 */
export function planThemeCommand(cmd: ThemeCommand, boundThemeId: string | null, boundOrgId: string | null = null): ThemeCommandPlan {
  const action = cmd.action;
  if (cmd.cli === "bizweb") {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.REMOTE_OP,
      reason: `${THEME_PUSH_CODES.REMOTE_OP}: '${cmd.text}' runs the legacy Bizweb CLI, which a Leader worker may not use. Use the Sapo CLI instead (${SAPO_ALLOWED_TEXT}).`,
    };
  }
  if (cmd.cli === "sapo") return planSapoCommand(cmd, boundThemeId);
  if (cmd.auth === true) return planHrvAuthCommand(cmd, boundOrgId);
  if (cmd.cli === "hrv" && cmd.flags.some((flag) => flag === "--prune" || flag.startsWith("--prune="))) {
    if (!cmd.flags.some((flag) => flag === "--help" || flag === "-h")) {
      return {
        decision: "block",
        code: THEME_PUSH_CODES.PUSH_SCOPE,
        reason: `${THEME_PUSH_CODES.PUSH_SCOPE}: '${cmd.text}' uses --prune, which deletes local files that are not on the remote theme. ${ASK}`,
      };
    }
  }
  if (action === "" || (cmd.cli === "hrv" ? HRV_READ_ACTIONS : SHOPIFY_READ_ACTIONS)[action] === true) {
    return { decision: "allow" };
  }
  if (cmd.flags.some((flag) => flag === "--help" || flag === "-h")) {
    // Help output runs nothing on the shop.
    return { decision: "allow" };
  }
  if (cmd.cli === "shopify" && action === "push") return planShopifyPush(cmd);
  if (cmd.cli !== "hrv" && action === "dev") {
    // `shopify theme dev` serves a local preview on a development theme, so it does not
    // change the live theme; naming an existing theme does, directly (`--theme`, `-t`, `-t123`,
    // `-t=123`) or through an environment of shopify.theme.toml (`-e`, `--environment`), so those
    // forms stay a question for the user. A theme id set in the process environment
    // (SHOPIFY_FLAG_THEME_ID) is not visible in the command line and is not checked.
    const namesExistingTheme = cmd.flags.some(
      (flag) =>
        flag === "--theme" ||
        flag.startsWith("--theme=") ||
        flag === "--environment" ||
        flag.startsWith("--environment=") ||
        /^-[a-z]*[te]/.test(flag),
    );
    if (!namesExistingTheme) return { decision: "allow" };
    return {
      decision: "block",
      code: THEME_PUSH_CODES.REMOTE_OP,
      reason: `${THEME_PUSH_CODES.REMOTE_OP}: '${cmd.text}' syncs to an existing theme (--theme/-t or an --environment/-e), which may be the live one. Run '${cmd.cli} theme dev' without it so it uses a development theme. ${ASK}`,
    };
  }
  if (cmd.cli !== "hrv" || HRV_SYNC_ACTIONS[action] !== true) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.REMOTE_OP,
      reason: `${THEME_PUSH_CODES.REMOTE_OP}: '${cmd.text}' changes a theme on the shop, and a Leader worker may only sync its own bound Haravan theme (hrv theme push [--only <files>] --nodelete / hrv theme dev on a non-live theme) or push scoped files to one unpublished Shopify theme (shopify theme push --theme <id> --store <store> --only <files> --nodelete). ${ASK}`,
    };
  }
  if (cmd.flags.some((flag) => flag === "--force" || flag.startsWith("--force=") || isShortBundleWith(flag, "f"))) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_SCOPE,
      reason: `${THEME_PUSH_CODES.PUSH_SCOPE}: '${cmd.text}' uses --force, which overwrites changes made on the shop. ${ASK}`,
    };
  }
  if (cmd.dirChanged) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_UNVERIFIED,
      reason: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: '${cmd.text}' may not run in the folder that was checked: a cd, pushd, Set-Location or script ran before it in this line or earlier in this terminal, so the theme it targets cannot be verified. Run it alone from a new terminal whose folder is the theme folder.`,
    };
  }
  if ((action === "push" || action === "dev") && cmd.chained) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.COMPLEX,
      reason: `${THEME_PUSH_CODES.COMPLEX}: '${cmd.text}' is chained with another command on the same line (;, &&, ||, |, &, line break, or a redirect such as 2>&1). A push must be one plain command alone on its line, so what it runs after and before cannot hide a second push. ${ASK}`,
    };
  }
  if (boundThemeId === null) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_UNVERIFIED,
      reason: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: '${cmd.text}' runs in a workspace with no .haravan-cli_local.json, so the target theme cannot be checked. ${ASK}`,
    };
  }
  if (cmd.themeId !== null && cmd.themeId !== boundThemeId) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_FOREIGN_THEME,
      reason: `${THEME_PUSH_CODES.PUSH_FOREIGN_THEME}: '${cmd.text}' targets theme ${cmd.themeId}, but this workspace is bound to theme ${boundThemeId} (.haravan-cli_local.json). ${ASK}`,
    };
  }
  if (action === "push" && !hasNodeleteFlag(cmd.flags)) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_NODELETE,
      reason: `${THEME_PUSH_CODES.PUSH_NODELETE}: '${cmd.text}' has no --nodelete, so hrv would delete every file on theme ${boundThemeId} that this folder does not hold (snippets and assets other apps installed included). Add --nodelete and run it again: hrv theme push [--only <files>] --nodelete.`,
    };
  }
  if (action === "push" && pushSendsSettingsUnnamed(cmd.text)) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_SETTINGS_DATA,
      reason: `${THEME_PUSH_CODES.PUSH_SETTINGS_DATA}: '${cmd.text}' would also push ${SETTINGS_DATA_KEY}, and hrv does not compare that file with the shop (the admin rewrites it whenever the merchant saves), so it would overwrite settings saved there. Add --ignore ${SETTINGS_DATA_KEY} (or -x ${SETTINGS_DATA_KEY}), or name the files you changed with --only. To push that file itself: run hrv theme fetch ${boundThemeId} --only ${SETTINGS_DATA_KEY}, edit the fetched copy, then hrv theme push --only ${SETTINGS_DATA_KEY} --nodelete.`,
    };
  }
  return { decision: "verify-draft", themeId: boundThemeId };
}

/** Where a worker's refusal about a Sapo command tells it to go for a command that stays the user's. */
const SAPO_ALLOWED_TEXT =
  "sapo whoiam, sapo info [-j], sapo theme list|info [id]|check [-j], sapo diff [-j], sapo backup [-n <name>], sapo theme fetch [<id>] (no --prune), sapo theme push --only <glob> (no --force), sapo select <store>, sapo login --oauth -s <store>";

type SapoFlagSpec = Record<string, { name: string; kind: "bool" | "value" }>;
const SAPO_JSON_FLAGS: SapoFlagSpec = { "-j": { name: "json", kind: "bool" }, "--json": { name: "json", kind: "bool" } };
const SAPO_COMMAND_FLAGS: Record<string, SapoFlagSpec> = {
  whoiam: {},
  info: SAPO_JSON_FLAGS,
  "theme list": SAPO_JSON_FLAGS,
  "theme info": SAPO_JSON_FLAGS,
  "theme check": SAPO_JSON_FLAGS,
  diff: SAPO_JSON_FLAGS,
  backup: { "-n": { name: "name", kind: "value" }, "--name": { name: "name", kind: "value" } },
  fetch: {},
  push: {
    "-o": { name: "only", kind: "value" },
    "--only": { name: "only", kind: "value" },
    "-i": { name: "ignore", kind: "value" },
    "--ignore": { name: "ignore", kind: "value" },
    "--nodelete": { name: "nodelete", kind: "bool" },
    "-y": { name: "yes", kind: "bool" },
    "--yes": { name: "yes", kind: "bool" },
  },
  select: {},
  login: {
    "--oauth": { name: "oauth", kind: "bool" },
    "-s": { name: "store", kind: "value" },
    "--store": { name: "store", kind: "value" },
  },
};
/** Positional arguments each allowed command takes (a theme id, a store prefix). */
const SAPO_MAX_POSITIONALS: Record<string, number> = {
  whoiam: 0,
  info: 0,
  "theme list": 0,
  "theme info": 1,
  "theme check": 0,
  diff: 0,
  backup: 0,
  fetch: 1,
  push: 1,
  select: 1,
  login: 0,
};
const SAPO_READ_ONLY: Record<string, true> = {
  whoiam: true,
  info: true,
  "theme list": true,
  "theme info": true,
  "theme check": true,
  diff: true,
};
const SAPO_STORE_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

/** `sapo <command>` or `sapo theme <action>` as one canonical name; `null` for no command or an option before it. */
function sapoCommandOf(tokens: string[]): { command: string; args: string[] } | null {
  const first = tokens[1]?.toLowerCase();
  if (first === undefined || first.startsWith("-")) return null;
  if (first === "theme") {
    const sub = tokens[2]?.toLowerCase();
    if (sub === undefined || sub.startsWith("-")) return null;
    const command = sub === "pull" ? "fetch" : sub === "push" || sub === "fetch" ? sub : `theme ${sub}`;
    return { command, args: tokens.slice(3) };
  }
  const command = first === "pull" ? "fetch" : first === "theme-check" ? "theme check" : first;
  return { command, args: tokens.slice(2) };
}

/** True for a Sapo command that changes nothing on the shop and nothing in the folder (or only asks for help). */
export function sapoIsReadOnly(cmd: ThemeCommand): boolean {
  if (cmd.cli !== "sapo") return false;
  if (cmd.flags.some((flag) => flag === "--help" || flag === "-h")) return true;
  const named = sapoCommandOf(cmd.text.split(/\s+/).filter(Boolean));
  return named !== null && SAPO_READ_ONLY[named.command] === true;
}

interface SapoArgs {
  values: Record<string, string[]>;
  bools: Set<string>;
  positionals: string[];
  bad: string | null;
}

/** Reads `args` against `spec`: long flags (`--only x`, `--only=x`), single short flags, positionals. A bundle, an unknown flag or a flag without its value is `bad`. */
function parseSapoArgs(args: string[], spec: SapoFlagSpec): SapoArgs {
  const out: SapoArgs = { values: {}, bools: new Set(), positionals: [], bad: null };
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (!token.startsWith("-") || token === "-") {
      out.positionals.push(token);
      continue;
    }
    let flag = token;
    let inline: string | null = null;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flag = token.slice(0, eq);
        inline = token.slice(eq + 1);
      }
    } else if (!/^-[a-z]$/i.test(token)) {
      out.bad = `${token}: bundled or attached short flags are not read; write each flag on its own (-o <glob>)`;
      return out;
    }
    const entry = spec[flag];
    if (entry === undefined) {
      out.bad = `${flag} is not a flag a worker may pass here`;
      return out;
    }
    if (entry.kind === "bool") {
      if (inline !== null) {
        out.bad = `${flag} takes no value`;
        return out;
      }
      out.bools.add(entry.name);
      continue;
    }
    let value = inline;
    if (value === null) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) {
        out.bad = `${flag} has no value`;
        return out;
      }
      value = next;
      i += 1;
    }
    if (value.length === 0) {
      out.bad = `${flag} has an empty value`;
      return out;
    }
    (out.values[entry.name] ??= []).push(value);
  }
  return out;
}

/**
 * One `sapo` command of a worker (user rule 09/11/2026, parallel to `hrv`): read commands, `fetch`
 * without `--prune`, `backup`, `select <store>`, `login --oauth -s <store>` and a `theme push --only
 * <glob>` to the theme bound in `.sapo-cli_local.json` (no `--force`, no other theme id) run alone on
 * their line; the push also needs `sapo theme info --json` there to return that same theme; on a LIVE theme it also needs `--yes`. Everything
 * else (`dev`, which force-pushes every save to the bound theme, `publish`, `delete`, `rename`,
 * `restore`, `logout`, a token on the command line) stays the user's.
 */
function planSapoCommand(cmd: ThemeCommand, boundThemeId: string | null): ThemeCommandPlan {
  const block = (code: string, why: string): ThemeCommandPlan => ({
    decision: "block",
    code,
    reason: `${code}: '${cmd.text}' ${why}`,
  });
  if (cmd.flags.some((flag) => flag === "--help" || flag === "-h")) return { decision: "allow" };
  const tokens = cmd.text.split(/\s+/).filter(Boolean);
  const named = sapoCommandOf(tokens);
  if (named === null) {
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      `has an option or no command right after 'sapo'. Write 'sapo <command> [options]' with the command first. Allowed: ${SAPO_ALLOWED_TEXT}.`,
    );
  }
  const { command, args } = named;
  if (command === "dev" || command === "theme dev") {
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      `starts the Sapo watcher, which force-pushes every saved file to the bound theme (the live one included) with no check. Push the files you changed instead: sapo theme push --only <glob>. ${ASK}`,
    );
  }
  const spec = SAPO_COMMAND_FLAGS[command];
  if (spec === undefined) {
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      `is not a Sapo command a Leader worker may run (publish, delete, rename, restore, logout, open, doctor, export and the rest stay the user's). Allowed: ${SAPO_ALLOWED_TEXT}. ${ASK}`,
    );
  }
  if (cmd.chained) {
    return block(
      THEME_PUSH_CODES.COMPLEX,
      `is chained with another command on the same line (;, &&, ||, |, &, line break, or a redirect such as 2>&1). Run it alone as one plain line. ${ASK}`,
    );
  }
  if (args.some((token) => token === "--force" || token.startsWith("--force=") || (/^-[a-z]+$/i.test(token) && token.toLowerCase().includes("f") && command !== "login"))) {
    return block(
      THEME_PUSH_CODES.PUSH_SCOPE,
      `uses --force, which skips the conflict check and the LIVE-theme warning and overwrites what the shop holds. Remove --force; on a conflict run 'sapo diff' and 'sapo theme fetch', merge, and push again. ${ASK}`,
    );
  }
  if (args.some((token) => token === "--prune" || token.startsWith("--prune=") || (/^-[a-z]+$/i.test(token) && token.toLowerCase().includes("p") && command === "fetch"))) {
    return block(
      THEME_PUSH_CODES.PUSH_SCOPE,
      `uses --prune, which deletes local files that are not on the remote theme. Remove --prune: sapo theme fetch <id>. ${ASK}`,
    );
  }
  if (command === "login" && args.some((token) => token === "-t" || token === "--token" || token.startsWith("--token="))) {
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      `puts an access token on the command line, where it lands in logs and history. Use sapo login --oauth -s <store> (one line).`,
    );
  }
  const parsed = parseSapoArgs(args, spec);
  if (parsed.bad !== null) {
    const toTheme = /^(?:-t|--theme|--theme-id)\b/.test(parsed.bad);
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      `${parsed.bad}. Allowed for '${command}': ${Object.keys(spec).join(" ") || "no options"}${toTheme ? "; the theme is the one bound in .sapo-cli_local.json (sapo select <store>)" : ""}.`,
    );
  }
  const maxPositionals = SAPO_MAX_POSITIONALS[command] ?? 0;
  if (parsed.positionals.length > maxPositionals) {
    return block(
      command === "push" ? THEME_PUSH_CODES.PUSH_SCOPE : THEME_PUSH_CODES.REMOTE_OP,
      `has an argument '${parsed.positionals[maxPositionals] ?? ""}' that '${command}' does not take here${command === "push" ? ' (a file goes behind --only: sapo theme push --only <glob>)' : ""}.`,
    );
  }
  const positional = parsed.positionals[0];
  if (command === "select") {
    if (positional === undefined || !SAPO_STORE_RE.test(positional)) {
      return block(THEME_PUSH_CODES.REMOTE_OP, "needs the store prefix as one plain word: sapo select <store>.");
    }
    return { decision: "allow" };
  }
  if (command === "login") {
    const store = parsed.values.store ?? [];
    if (!parsed.bools.has("oauth") || store.length !== 1 || !SAPO_STORE_RE.test(store[0] ?? "")) {
      return block(THEME_PUSH_CODES.REMOTE_OP, "must be exactly: sapo login --oauth -s <store> (one store prefix).");
    }
    return { decision: "allow" };
  }
  if (command === "fetch" || command === "push" || command === "theme info") {
    if (positional !== undefined && !/^[1-9]\d{0,19}$/.test(positional)) {
      return command === "push"
        ? block(THEME_PUSH_CODES.PUSH_SCOPE, `has the file argument '${positional}'. Name files with --only: sapo theme push --only ${positional}.`)
        : block(THEME_PUSH_CODES.REMOTE_OP, `takes a numeric theme id, not '${positional}'.`);
    }
  }
  if (command === "fetch" || command === "push") {
    if (cmd.dirChanged) {
      return block(
        THEME_PUSH_CODES.PUSH_UNVERIFIED,
        "may not run in the folder that was checked: a cd, pushd, Set-Location or script ran before it in this line or earlier in this terminal, so the theme it targets cannot be verified. Run it alone from a new terminal whose folder is the theme folder.",
      );
    }
    if (positional !== undefined && boundThemeId !== null && positional !== boundThemeId) {
      return block(
        THEME_PUSH_CODES.PUSH_FOREIGN_THEME,
        `targets theme ${positional}, but this workspace is bound to theme ${boundThemeId} (.sapo-cli_local.json). Drop the id to use the bound theme, or fetch ${positional} into a new empty folder. ${ASK}`,
      );
    }
  }
  if (command === "fetch") {
    if (positional === undefined && boundThemeId === null) {
      return block(
        THEME_PUSH_CODES.PUSH_UNVERIFIED,
        "has no theme id and this folder has no .sapo-cli_local.json, so Sapo would open an interactive picker. Give the id: sapo theme fetch <id>.",
      );
    }
    return { decision: "allow" };
  }
  if (command === "push") {
    const only = parsed.values.only ?? [];
    if (only.length !== 1) {
      return block(
        THEME_PUSH_CODES.PUSH_SCOPE,
        only.length === 0
          ? "pushes the whole theme. Push only the files you changed: sapo theme push --only <glob> (one glob per command; run it once per file)."
          : "has more than one --only, and Sapo keeps only the last one. Run one push per glob.",
      );
    }
    if ((parsed.values.ignore ?? []).length > 1) {
      return block(THEME_PUSH_CODES.PUSH_SCOPE, "has more than one --ignore, and Sapo keeps only the last one.");
    }
    if (pushSendsSettingsUnnamed(cmd.text)) {
      return block(
        THEME_PUSH_CODES.PUSH_SETTINGS_DATA,
        `would also push ${SETTINGS_DATA_KEY}, which the admin rewrites whenever the merchant saves, so it would overwrite settings saved there. Name the files you changed with --only <exact path>, or add --ignore ${SETTINGS_DATA_KEY}. To push that file itself: sapo theme fetch ${boundThemeId ?? "<id>"}, edit the fetched copy, then sapo theme push --only ${SETTINGS_DATA_KEY}.`,
      );
    }
    if (boundThemeId === null) {
      return block(
        THEME_PUSH_CODES.PUSH_UNVERIFIED,
        "runs in a workspace with no .sapo-cli_local.json, so the target theme cannot be checked. Run 'sapo select <store>' (one line) in the theme folder, then push again.",
      );
    }
    return { decision: "verify-sapo-bound", themeId: boundThemeId };
  }
  return { decision: "allow" };
}

/**
 * Everything `shopify theme push` accepts that a worker may pass. `--theme` is the target (a
 * numeric id only), `--store` the shop, `--only`/`--nodelete` keep the push to named files;
 * `--ignore`, `--json`, `--path`, `--no-color` and `--verbose` change nothing on the shop.
 */
const SHOPIFY_PUSH_VALUE_FLAGS: Record<string, "theme" | "store" | "only" | "ignore" | "path"> = {
  "--theme": "theme",
  "-t": "theme",
  "--store": "store",
  "-s": "store",
  "--only": "only",
  "-o": "only",
  "--ignore": "ignore",
  "-x": "ignore",
  "--path": "path",
};
const SHOPIFY_PUSH_BOOLEAN_FLAGS: Record<string, "nodelete" | "other"> = {
  "--nodelete": "nodelete",
  "-n": "nodelete",
  "--json": "other",
  "-j": "other",
  "--no-color": "other",
  "--verbose": "other",
};
/** Flags that target the live theme, by long and short name. */
const SHOPIFY_PUSH_LIVE_FLAGS: Record<string, true> = { "--live": true, "-l": true, "--allow-live": true, "-a": true };

/** `x` or `x.myshopify.com`: the two store forms the CLI documents, as one plain token. */
const SHOPIFY_STORE_RE = /^[a-z0-9][a-z0-9-]*(?:\.myshopify\.com)?$/i;
/** A theme id without a leading zero. */
const SHOPIFY_THEME_ID_RE = /^[1-9]\d{0,19}$/;

/**
 * A worker's `shopify theme push`: allowed only as a scoped push (`--only`, `--nodelete`) to one
 * numeric theme of one named store, with no flag that picks, creates, publishes or forces a
 * theme. The flag list is an allow-list: anything not named in it is refused. Whether the
 * theme is not the live one is the caller's check (`verify-shopify-draft`).
 */
function planShopifyPush(cmd: ThemeCommand): ThemeCommandPlan {
  const block = (code: string, why: string): ThemeCommandPlan => ({
    decision: "block",
    code,
    reason: `${code}: '${cmd.text}' ${why} ${ASK}`,
  });
  const tokens = cmd.text.split(/\s+/).filter(Boolean);
  const themeAt = tokens.indexOf("theme", 1);
  if (themeAt === -1 || tokens[themeAt + 1] !== "push") {
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      "does not read as 'shopify theme push <flags>' (a flag or word sits between 'theme' and 'push').",
    );
  }
  const values: Record<"theme" | "store" | "only" | "ignore" | "path", string[]> = {
    theme: [],
    store: [],
    only: [],
    ignore: [],
    path: [],
  };
  let nodelete = false;
  const args = tokens.slice(themeAt + 2);
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (!token.startsWith("-") || token === "-" || token === "--") {
      return block(THEME_PUSH_CODES.PUSH_SCOPE, `has the argument '${token}', which is not a flag value (theme push takes none).`);
    }
    let name: string;
    let inline: string | null = null;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      name = eq === -1 ? token : token.slice(0, eq);
      inline = eq === -1 ? null : token.slice(eq + 1);
    } else {
      name = token.slice(0, 2);
      const rest = token.slice(2);
      if (rest.length > 0) inline = rest.startsWith("=") ? rest.slice(1) : rest;
    }
    if (SHOPIFY_PUSH_LIVE_FLAGS[name] === true) {
      return block(THEME_PUSH_CODES.PUSH_LIVE, `uses ${name}, which targets or allows the shop's LIVE theme.`);
    }
    if (name === "--force" || name === "-f") {
      return block(THEME_PUSH_CODES.PUSH_SCOPE, `uses ${name}, which skips the confirmation of a folder that is not a theme.`);
    }
    const booleanKind = SHOPIFY_PUSH_BOOLEAN_FLAGS[name];
    if (booleanKind !== undefined) {
      if (inline !== null) return block(THEME_PUSH_CODES.REMOTE_OP, `writes ${token}: flags that take no value cannot be bundled or given one.`);
      if (booleanKind === "nodelete") nodelete = true;
      continue;
    }
    const valueKind = SHOPIFY_PUSH_VALUE_FLAGS[name];
    if (valueKind === undefined) {
      return block(
        THEME_PUSH_CODES.REMOTE_OP,
        `uses ${name}, which a worker may not pass to shopify theme push (allowed: --theme/-t <id>, --store/-s, --only/-o, --nodelete/-n, --ignore/-x, --json/-j, --path, --no-color, --verbose).`,
      );
    }
    const multiple = valueKind === "only" || valueKind === "ignore";
    const taken: string[] = [];
    if (inline !== null) {
      taken.push(inline);
    } else {
      // A value-less flag takes the next word; --only/--ignore take every word up to the next flag.
      while (i + 1 < args.length && !(args[i + 1] ?? "-").startsWith("-")) {
        i += 1;
        taken.push(args[i] ?? "");
        if (!multiple) break;
      }
    }
    if (taken.length === 0 || taken.some((value) => value.length === 0)) {
      return block(THEME_PUSH_CODES.PUSH_SCOPE, `has ${name} without a value.`);
    }
    values[valueKind].push(...taken);
  }
  if (values.only.length === 0) {
    return block(
      THEME_PUSH_CODES.PUSH_SCOPE,
      "pushes the whole theme. Push only the files you changed: shopify theme push --theme <id> --store <store> --only <file> [<file> ...] --nodelete.",
    );
  }
  if (!nodelete) {
    return block(THEME_PUSH_CODES.PUSH_SCOPE, "has no --nodelete, so it would delete remote files that are not in this folder.");
  }
  if (values.theme.length !== 1 || !SHOPIFY_THEME_ID_RE.test(values.theme[0] ?? "")) {
    return block(
      THEME_PUSH_CODES.PUSH_UNVERIFIED,
      "must name exactly one existing theme by its numeric id (--theme 123456789); a name or a missing --theme cannot be checked.",
    );
  }
  if (values.store.length !== 1 || !SHOPIFY_STORE_RE.test(values.store[0] ?? "")) {
    return block(
      THEME_PUSH_CODES.PUSH_UNVERIFIED,
      "must name exactly one store (--store <prefix> or --store <prefix>.myshopify.com) so the theme's role can be checked.",
    );
  }
  if (values.path.length > 1) {
    return block(THEME_PUSH_CODES.PUSH_SCOPE, "has more than one --path.");
  }
  if (cmd.dirChanged) {
    return block(
      THEME_PUSH_CODES.PUSH_UNVERIFIED,
      "may not run in the folder that was checked: a cd, pushd, Set-Location or script ran before it in this line or earlier in this terminal. Run it alone from a new terminal whose folder is the theme folder.",
    );
  }
  const [themeId] = values.theme;
  const [store] = values.store;
  if (themeId === undefined || store === undefined) return block(THEME_PUSH_CODES.PUSH_UNVERIFIED, "has no theme or store.");
  return { decision: "verify-shopify-draft", themeId, store };
}

/** `-f`, `-nf`, `-fo`: a single-dash flag or a bundle of short flags that includes `letter`. */
function isShortBundleWith(flag: string, letter: string): boolean {
  return /^-[a-z]+$/.test(flag) && flag.includes(letter);
}

/**
 * `--nodelete`, or a short bundle in which `n` comes before any value-taking letter (`-n`, `-jn`,
 * `-nb`, `-nx <pattern>`): the only spellings the CLI reads as "do not delete remote files". In
 * `-on` the `n` is the value of `-o` (`--only n`), and `--nodelete=<value>` is not a spelling the
 * CLI documents.
 */
function hasNodeleteFlag(flags: string[]): boolean {
  return flags.some((flag) => {
    if (flag === "--nodelete") return true;
    if (flag.startsWith("--") || !flag.startsWith("-")) return false;
    for (const letter of flag.slice(1)) {
      if (letter === "n") return true;
      if (letter !== "j" && letter !== "b") return false;
    }
    return false;
  });
}

const SETTINGS_DATA_KEY = "config/settings_data.json";

/** One glob (`*`, `**`, `?`) against a theme key; null for syntax this reader does not model (`{}`, `[]`, `!`, `()`). */
function globMatch(pattern: string, key: string): boolean | null {
  if (/[{}[\]!()]/.test(pattern)) return null;
  const body = pattern
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((piece) => piece.replace(/[.+^$|\\]/g, "\\$&").replace(/\?/g, "[^/]"))
        .join("[^/]*"),
    )
    .join(".*");
  return new RegExp(`^${body}$`).test(key);
}

/**
 * True when an `hrv theme push` line would send `config/settings_data.json` without that file being
 * named: no file selection at all, or a selection some pattern of which could match it, and no
 * `--ignore`/`-x` pattern that certainly excludes it. Files are named by `--only`/`-o`, by a
 * positional comma list (`hrv theme push a.liquid,b.liquid`; a numeric positional is no file), and
 * excluded by `--ignore`/`-x`. Naming the file exactly is the deliberate way to push it.
 */
function pushSendsSettingsUnnamed(text: string): boolean {
  const tokens = text.split(/\s+/).filter(Boolean);
  const named: string[] = [];
  const ignore: string[] = [];
  const clean = (value: string): string => value.replace(/^["']+|["']+$/g, "").replace(/\\/g, "/").replace(/^\.\//, "");
  let into: string[] | null = null;
  for (const token of tokens.slice(tokens.findIndex((word) => word.toLowerCase() === "push") + 1)) {
    if (!token.startsWith("-") || token === "-") {
      if (into !== null) into.push(clean(token));
      else for (const file of token.split(",")) if (file.length > 0 && !/^\d+$/.test(file)) named.push(clean(file));
      continue;
    }
    into = null;
    const long = /^--(only|ignore)(?:=(.*))?$/i.exec(token);
    if (long !== null) {
      into = long[1]?.toLowerCase() === "only" ? named : ignore;
      if (long[2] !== undefined && long[2].length > 0) into.push(clean(long[2]));
      continue;
    }
    if (token.startsWith("--")) continue;
    for (let i = 1; i < token.length; i += 1) {
      const letter = token[i]?.toLowerCase();
      if (letter !== "o" && letter !== "x") continue;
      into = letter === "o" ? named : ignore;
      const rest = token.slice(i + 1).replace(/^=/, "");
      if (rest.length > 0) into.push(clean(rest));
      break;
    }
  }
  if (ignore.some((pattern) => pattern === SETTINGS_DATA_KEY || globMatch(pattern, SETTINGS_DATA_KEY) === true)) return false;
  return named.length === 0 || named.some((pattern) => pattern !== SETTINGS_DATA_KEY && globMatch(pattern, SETTINGS_DATA_KEY) !== false);
}

function parseSettingsFileSelection(
  text: string,
  actionWord: "push" | "fetch",
  cli: "hrv" | "sapo",
): { named: string[]; ignore: string[] } {
  const tokens = text.split(/\s+/).filter(Boolean);
  const actionIdx = tokens.findIndex((word) => word.toLowerCase() === actionWord);
  if (actionIdx === -1) return { named: [], ignore: [] };
  const named: string[] = [];
  const ignore: string[] = [];
  const clean = (value: string): string =>
    value.replace(/^["']+|["']+$/g, "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  let into: string[] | null = null;
  for (const token of tokens.slice(actionIdx + 1)) {
    if (!token.startsWith("-") || token === "-") {
      if (into !== null) {
        into.push(clean(token));
      } else if (actionWord === "push" && cli === "hrv") {
        for (const file of token.split(",")) {
          if (file.length > 0 && !/^\d+$/.test(file)) named.push(clean(file));
        }
      }
      continue;
    }
    into = null;
    const long = /^--(only|ignore)(?:=(.*))?$/i.exec(token);
    if (long !== null) {
      const target = long[1]?.toLowerCase() === "only" ? named : ignore;
      if (long[2] !== undefined) {
        if (long[2].length > 0) target.push(clean(long[2]));
      } else {
        into = target;
      }
      continue;
    }
    if (token.startsWith("--")) continue;
    for (let i = 1; i < token.length; i += 1) {
      const letter = token[i]?.toLowerCase();
      if (letter !== "o" && letter !== "x" && !(cli === "sapo" && letter === "i")) continue;
      const target = letter === "o" ? named : ignore;
      const rest = token.slice(i + 1).replace(/^=/, "");
      if (rest.length > 0) {
        target.push(clean(rest));
      } else {
        into = target;
      }
      break;
    }
  }
  return { named, ignore };
}

export function pushTargetsSettingsData(cmd: ThemeCommand): boolean {
  if ((cmd.cli !== "hrv" && cmd.cli !== "sapo") || cmd.action !== "push") return false;
  if (cmd.flags.some((flag) => flag === "--help" || flag === "-h")) return false;
  const keys = cmd.cli === "sapo" ? [SETTINGS_DATA_KEY, "configs/settings_data.json"] : [SETTINGS_DATA_KEY];
  const { named, ignore } = parseSettingsFileSelection(cmd.text, "push", cmd.cli);
  return keys.some((key) => {
    if (ignore.some((pattern) => pattern === key || globMatch(pattern, key) === true)) return false;
    return named.length === 0 || named.some((pattern) => pattern === key || globMatch(pattern, key) !== false);
  });
}

export function fetchTargetsSettingsData(cmd: ThemeCommand): boolean {
  if ((cmd.cli !== "hrv" && cmd.cli !== "sapo") || cmd.action !== "fetch") return false;
  if (cmd.flags.some((flag) => flag === "--help" || flag === "-h")) return false;
  if (cmd.cli === "sapo") return true;
  const key = SETTINGS_DATA_KEY;
  const { named, ignore } = parseSettingsFileSelection(cmd.text, "fetch", "hrv");
  if (ignore.some((pattern) => pattern === key || globMatch(pattern, key) === true)) return false;
  if (named.length === 0) return true;
  return named.some((pattern) => pattern === key || globMatch(pattern, key) === true);
}

const CLI_WORD = String.raw`(?:hrv|haravan-cli|haravan|shopify|sapo|bizweb)(?:\.(?:cmd|exe|ps1|bat|js|mjs|cjs))?`;
/**
 * After a CLI word: not part of a longer name (`hrv.liquid`, `hrv-x`) and not a folder
 * (`shopify/theme`, `Shopify\Rebel`). A backslash that is only a source-code escape
 * (`'haravan\n theme'`) still ends the word.
 */
const CLI_END = String.raw`(?![a-z0-9_-]|\.[a-z0-9]|/|\\(?![nrt](?![a-z0-9_])))`;
const CLI_START = String.raw`(?:^|[^a-z0-9_.-])`;

/** `theme` as a word of its own: not `theme.liquid`, `themes`, `layout/theme`, `--theme-x`. */
const THEME_WORD_RE = /(?:^|[^a-z0-9_\\/.-])theme(?![a-z0-9_-]|\.[a-z0-9]|[\\/])/gi;
const CLI_OCCURRENCE_RE = new RegExp(String.raw`${CLI_START}(${CLI_WORD})${CLI_END}`, "gi");
/** A CLI name anywhere in a line: without one, an expansion in argument position cannot be the CLI's own name. */
const CLI_NAME_HINT_RE = /(?:^|[^a-z0-9_])(?:hrv|haravan|shopify|sapo|bizweb)(?![a-z0-9_])/i;

function snippetOf(text: string, from: number, to: number): string {
  return text.slice(from, to).replace(/\s+/g, " ").trim().slice(0, 120);
}

/**
 * The first place where a theme CLI word is followed later by `theme`, across lines, quotes, list
 * and call syntax; null when there is none. `hrv.liquid` is a file, not the CLI; `hrv.cmd` /
 * `hrv.js` / `haravan-cli` are. A path is not a mention: `shopify/theme`, `layout/theme.liquid`,
 * `...\Shopify\Rebel\layout\theme.liquid`. A CLI word reached through a path is the CLI only when
 * `theme` follows in the same statement, whatever its case: `./node_modules/.bin/haravan theme`
 * and `C:/Users/x/AppData/Roaming/npm/HRV theme push` run the CLI, while a folder named after it
 * (`cd ".../S2 Corporate/Haravan" && rg ...`) is a statement of its own.
 */
const ORCA_BOT_THEME_SUFFIX_RE = /^\s+(?:Devs2|F1GENZ)(?![A-Za-z0-9_])/;
const ORCA_BOT_DEV_PREFIX_RE = /(?:^|[^A-Za-z0-9_])Dev\s+$/;

function themeMentionSnippet(text: string): string | null {
  const themeAt: number[] = [];
  for (const match of text.matchAll(THEME_WORD_RE)) {
    const at = (match.index ?? 0) + match[0].length - "theme".length;
    // Orca bot display names (`Theme Devs2`, `Theme F1GENZ`) are proper nouns, not the `theme` subcommand.
    if (text.slice(at, at + 5) === "Theme" && ORCA_BOT_THEME_SUFFIX_RE.test(text.slice(at + 5))) continue;
    themeAt.push(at);
  }
  if (themeAt.length === 0) return null;
  for (const match of text.matchAll(CLI_OCCURRENCE_RE)) {
    const word = match[1] ?? "";
    const end = (match.index ?? 0) + match[0].length;
    const start = end - word.length;
    // Orca bot display name `Dev Shopify` is a proper noun, not the `shopify` CLI.
    if (word === "Shopify" && ORCA_BOT_DEV_PREFIX_RE.test(text.slice(0, start))) continue;
    const before = match[0].length > word.length ? match[0].charAt(0) : "";
    const next = themeAt.find((at) => at >= end);
    if (next === undefined) continue;
    const pathQualified = before === "/" || before === "\\";
    if (pathQualified && /[;&|\r\n]/.test(text.slice(end, next))) continue;
    return snippetOf(text, start, next + "theme".length);
  }
  return null;
}

/**
 * Shop writes that do not say `theme`: `hrv api put|post|delete|patch <path>` (the raw
 * Admin API; `PUT /web/themes/<id>.json {"role":"main"}` is what `hrv theme publish` sends) and
 * `hrv rollback-last-push` (restores remote files with no draft check). `hrv api get` is a read.
 */
const REMOTE_WRITE_RE = new RegExp(
  String.raw`${CLI_START}${CLI_WORD}${CLI_END}(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:api(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:put|post|delete|patch)(?![a-z0-9_-])|rollback-last-push(?![a-z0-9_-]))`,
  "i",
);

/**
 * Lines that rename, store or evaluate the CLI word, so that a later line runs it without
 * spelling it: `Set-Alias h hrv`, `alias h=hrv`, `doskey`, `function h { hrv ... }`, `iex`,
 * and `$h = 'hrv'` / `set H=hrv` / `cli = "hrv"`.
 *
 * The keyword has to sit outside quotes: `function` or `eval` inside an `rg` pattern
 * (`rg -n "function create" src/haravan/x.ts`) renames nothing. The keyword's own line is
 * scanned up to the next `;`, `&` or `|`, and any CLI word on it counts, a capitalised path word
 * included (`function h { C:/tools/HRV @args }`): a line that defines a wrapper names its target on purpose.
 */
const ALIAS_KEYWORD_RE = /(?:^|[\s;&|(])(set-alias|new-alias|sal|alias|doskey|new-variable|set-variable|function|iex|invoke-expression|eval)(?![a-z0-9_-])/gi;
const ALIAS_TARGET_RE = new RegExp(String.raw`(?:^|[\s"'=\\/])${CLI_WORD}${CLI_END}`, "i");
const CLI_ASSIGN_RE = new RegExp(
  String.raw`(?:^|[;&|(]\s*|\bset\s+)(?:(?:const|let|var|export)\s+)?[$%]?[\w:.-]+%?\s*=\s*(?:[rbfu]{1,2}(?=["']))?["']?((?:[^\s;&|"']*[\\/])?)(${CLI_WORD})["']?(?=[\s;&|)]|$)`,
  "gim",
);

/**
 * A folder named after a CLI, not the CLI: `E:/Work/themes/devs2/S2 Corporate/Haravan`. The CLIs
 * are lowercase commands (`hrv`, `haravan`, `shopify`, `sapo`) and `hrv.cmd` / `haravan.js` are the
 * CLI wherever they sit, while the theme and app folders of a workspace are named `Haravan`,
 * `Shopify`, `Sapo`. `hrv` is the Haravan CLI's only bin and no workspace folder carries that
 * name, so it is the CLI in any case. `before` is the character just left of the word.
 */
function isFolderName(name: string, before: string): boolean {
  return (
    (before === "/" || before === "\\") &&
    /^[A-Z]/.test(name) &&
    !/^hrv$/i.test(name) &&
    !/\.(?:cmd|exe|ps1|bat|js|mjs|cjs)$/i.test(name)
  );
}

/** Whether `index` sits inside a quoted span of its own line (`"`, `'` or a backtick opened earlier on that line). */
function insideQuotes(text: string, index: number): boolean {
  let quote: string | null = null;
  for (let i = text.lastIndexOf("\n", index - 1) + 1; i < index; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    }
  }
  return quote !== null;
}

function aliasSnippet(text: string): string | null {
  for (const keyword of text.matchAll(ALIAS_KEYWORD_RE)) {
    const start = (keyword.index ?? 0) + keyword[0].length - (keyword[1] ?? "").length;
    if (insideQuotes(text, start)) continue;
    const tail = text.slice(start).split(/[\r\n;&|]/, 1)[0] ?? "";
    if (ALIAS_TARGET_RE.test(tail)) return snippetOf(text, start, start + tail.length);
  }
  return null;
}

function assignSnippet(text: string): string | null {
  for (const match of text.matchAll(CLI_ASSIGN_RE)) {
    const prefix = match[1] ?? "";
    if (prefix.length > 0 && (isFolderName(match[2] ?? "", prefix.charAt(prefix.length - 1)) || !isCliCommandToken(`${prefix}${match[2] ?? ""}`))) continue;
    return snippetOf(match[0], 0, match[0].length);
  }
  return null;
}

/**
 * A segment whose command is the CLI and whose next word comes from a variable, call, block or
 * expansion (`hrv $c publish`), or whose command is a variable that is followed by `theme`
 * (`& $h theme push`, `$h theme push`): the variable may hold the CLI under any name.
 */
function hasIndirectCliArgument(text: string): boolean {
  for (const segment of topLevelSegments(text)) {
    const tokens = segment.trim().split(/\s+/);
    if (cliOf(tokens[0] ?? "") !== null) {
      const next = tokens.slice(1).find((token) => !token.startsWith("-"));
      if (next !== undefined && /^[$%@`{(]/.test(next)) return true;
      continue;
    }
    const [command, ...args] = tokens.filter((token, index) => index > 0 || !/^(?:&|call|\.)$/i.test(token));
    if (command === undefined || !/^["']?[$%]\{?[\w:.-]+\}?%?["']?$/.test(command)) continue;
    if (args.some((token) => /^["']?theme["']?$/i.test(token))) return true;
  }
  return false;
}

function unquoted(text: string): string {
  return text.replace(/["'`^]/g, "");
}

/** `hrv api put|post|delete|patch ...` or `hrv rollback-last-push`, spelled plainly or with quote-splitting. */
function remoteWriteSnippet(text: string): string | null {
  const match = REMOTE_WRITE_RE.exec(text) ?? REMOTE_WRITE_RE.exec(unquoted(text));
  return match === null ? null : match[0].replace(/\s+/g, " ").trim().slice(0, 120);
}

function indirectionSnippet(text: string): string | null {
  const plain = aliasSnippet(text) ?? assignSnippet(text);
  if (plain !== null) return plain;
  const bare = unquoted(text);
  const stripped = aliasSnippet(bare) ?? assignSnippet(bare);
  if (stripped !== null) return stripped;
  return hasIndirectCliArgument(text) || hasIndirectCliArgument(bare) ? "the CLI followed by a variable, call or expansion" : null;
}

/**
 * Sapo commands that name no `theme` word: `sapo push`, `sapo fetch`, `sapo dev` (top-level
 * shortcuts of the theme commands), `sapo restore`, `sapo select`, `sapo login`, ... They reach the
 * shop or the saved login just as `sapo theme <action>` does, so the line is judged the same way.
 */
const SAPO_TOP_WORDS = "login|logout|select|whoiam|info|open|push|fetch|pull|dev|doctor|diff|backup|restore|theme-check";
const SAPO_TOP_RE = new RegExp(
  String.raw`${CLI_START}sapo(?:\.(?:cmd|exe|ps1|bat|js|mjs|cjs))?${CLI_END}(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:${SAPO_TOP_WORDS})(?![a-z0-9_.-])`,
  "i",
);
const SAPO_TOP_SET: Record<string, true> = Object.fromEntries(SAPO_TOP_WORDS.split("|").map((word) => [word, true]));

function sapoTopSnippet(text: string): string | null {
  const match = SAPO_TOP_RE.exec(text);
  return match === null ? null : match[0].replace(/\s+/g, " ").trim().slice(0, 120);
}

const HRV_CLI_WORD = String.raw`(?:hrv|haravan-cli|haravan)(?:\.(?:cmd|exe|ps1|bat|js|mjs|cjs))?`;
const HRV_AUTH_RE = new RegExp(
  String.raw`(${CLI_START})(${HRV_CLI_WORD})${CLI_END}(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:${HRV_AUTH_WORDS})(?![a-z0-9_.-])`,
  "gi",
);

/** `hrv login|logout|select|whoiam|refresh-all` (Haravan sign-in), which names no `theme` word. A folder named `Haravan` is not the CLI. */
function hrvAuthSnippet(text: string): string | null {
  for (const match of text.matchAll(HRV_AUTH_RE)) {
    if (isFolderName(match[2] ?? "", match[1] ?? "")) continue;
    return match[0].replace(/\s+/g, " ").trim().slice(0, 120);
  }
  return null;
}

/**
 * The text that makes `text` a use of the theme CLI the gate has to judge: `hrv|haravan|
 * haravan-cli|shopify ... theme`, a shop write through `hrv api` / `hrv rollback-last-push`, or an
 * alias, variable or `iex` that hides the CLI word; null when there is none. Tested on the raw
 * text and on a copy with quoting characters removed, so `h""rv theme push` and `h^rv theme push`
 * are seen. Over-detection is intended: a false hit costs a question to the user, a miss is a
 * changed shop. A folder named after a CLI (`.../Haravan`) and a keyword quoted inside a search
 * pattern are not uses of it.
 */
function rawThemeCliEvidence(text: string, opts: { auth?: boolean }): string | null {
  return (
    themeMentionSnippet(text) ??
    themeMentionSnippet(unquoted(text)) ??
    remoteWriteSnippet(text) ??
    sapoTopSnippet(text) ??
    sapoTopSnippet(unquoted(text)) ??
    (opts.auth === false ? null : (hrvAuthSnippet(text) ?? hrvAuthSnippet(unquoted(text)))) ??
    indirectionSnippet(text)
  );
}

/** What bash makes of the escapes inside `$'...'`: `\x6c` is `l`, `\n` a line break; an unknown escape stays as typed. */
const ANSI_C_SIMPLE: Record<string, string> = {
  n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?",
};

function ansiCDecode(body: string): string {
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body.charAt(i);
    if (ch !== "\\" || i === body.length - 1) {
      out += ch;
      continue;
    }
    const next = body.charAt(i + 1);
    const tail = body.slice(i + 2);
    const numeric =
      next === "x" ? /^[0-9a-fA-F]{1,2}/.exec(tail) : next === "u" ? /^[0-9a-fA-F]{1,4}/.exec(tail) : next === "U" ? /^[0-9a-fA-F]{1,8}/.exec(tail) : /^[0-7]{0,2}/.exec(tail);
    if (/[xuU0-7]/.test(next) && numeric !== null && (next >= "0" && next <= "7" ? true : numeric[0].length > 0)) {
      const digits = (next >= "0" && next <= "7" ? next : "") + numeric[0];
      const code = parseInt(digits, next >= "0" && next <= "7" ? 8 : 16);
      out += code <= 0x10ffff ? String.fromCodePoint(code) : "";
      i += 1 + numeric[0].length;
    } else if (ANSI_C_SIMPLE[next] !== undefined) {
      out += ANSI_C_SIMPLE[next];
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Expansions whose value is known without running anything: `$IFS` / `${IFS}` (a blank, the classic
 * way to spell a space), and the ones that are empty on an ordinary shell: `$(:)`, `$(true)`,
 * `` `:` ``, `${z}`, `${z:-}`, `${z-}`, `$1`..`$9`, `$@`, `$*`.
 */
const STATIC_EXPANSION_RE = /^(?:(\$\{IFS\}|\$IFS(?![A-Za-z0-9_]))|\$\(\s*(?::|true)\s*\)|`\s*(?::|true)\s*`|\$\{[A-Za-z_][A-Za-z0-9_]*(?::?-)?\}|\$[1-9@*]|\$\{[1-9@*]\})/;

function staticExpansion(here: string): { length: number; value: string } | null {
  const match = here.charAt(0) === "$" || here.charAt(0) === "`" ? STATIC_EXPANSION_RE.exec(here) : null;
  return match === null ? null : { length: match[0].length, value: match[1] === undefined ? "" : " " };
}

/**
 * One static pass of what bash does to a line before it runs a command: `\<newline>` joins the lines,
 * `\x` is `x`, `'a'` and `"a"` are `a`, `$'\x6c'` is `l`, `$"a"` is `a`, and an empty expansion
 * (`$(:)`, `` `:` ``, `${z}`) vanishes. Nothing is executed: a command substitution that is not
 * provably empty, a variable and a glob stay as typed. The analyzer reads raw characters, so
 * `hrv l\ogout`, `hrv 'l'ogout`, `hrv l$(:)ogout` or `h$(:)rv theme publish 1` look like other
 * words to it while the shell runs `hrv logout` and `hrv theme publish 1`.
 */
function foldOnce(text: string): string {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text.charAt(i);
    const rest = text.slice(i);
    if (ch === "\\") {
      const next = text.charAt(i + 1);
      if (next === "\r" && text.charAt(i + 2) === "\n") i += 3;
      else if (next === "\n") i += 2;
      else if (next === "") {
        out += ch;
        i += 1;
      } else {
        out += next;
        i += 2;
      }
    } else if (ch === "'" || (ch === "$" && text.charAt(i + 1) === "'")) {
      const ansi = ch === "$";
      const start = i + (ansi ? 2 : 1);
      let end = start;
      while (end < n && text.charAt(end) !== "'") end += ansi && text.charAt(end) === "\\" ? 2 : 1;
      if (end >= n) {
        out += rest;
        break;
      }
      const body = text.slice(start, end);
      out += ansi ? ansiCDecode(body) : body;
      i = end + 1;
    } else if (ch === '"' || (ch === "$" && text.charAt(i + 1) === '"')) {
      const start = i + (ch === "$" ? 2 : 1);
      let end = start;
      while (end < n && text.charAt(end) !== '"') end += text.charAt(end) === "\\" ? 2 : 1;
      if (end >= n) {
        out += rest;
        break;
      }
      let inner = "";
      for (let k = start; k < end; ) {
        const here = text.slice(k, end);
        const known = staticExpansion(here);
        if (known !== null) {
          inner += known.value;
          k += known.length;
        } else if (here.charAt(0) === "\\" && /^\\[\\"$`\n]/.test(here)) {
          inner += here.charAt(1);
          k += 2;
        } else {
          inner += here.charAt(0);
          k += 1;
        }
      }
      out += inner;
      i = end + 1;
    } else {
      const known = staticExpansion(rest);
      if (known !== null) {
        out += known.value;
        i += known.length;
      } else {
        out += ch;
        i += 1;
      }
    }
  }
  return out;
}

const FOLD_TRIGGER_RE = /[\\'"$`{]/;

/**
 * Bash brace expansion of comma lists, word by word: `l{,}ogout` is `logout logout`, `{hrv,logout}`
 * is `hrv logout`. `${x:-a,b}` is a parameter expansion, not a brace list.
 */
function expandBraces(text: string): string {
  return text.replace(/\S+/g, (word) => {
    let words = [word];
    for (let round = 0; round < 4; round += 1) {
      let changed = false;
      const next: string[] = [];
      for (const candidate of words) {
        const match = /^([\s\S]*?)\{([^{}]*,[^{}]*)\}([\s\S]*)$/.exec(candidate);
        if (match === null || (match[1] ?? "").endsWith("$")) {
          next.push(candidate);
          continue;
        }
        changed = true;
        for (const alternative of (match[2] ?? "").split(",")) next.push(`${match[1]}${alternative}${match[3]}`);
      }
      words = next.slice(0, 64);
      if (!changed) break;
    }
    return words.join(" ");
  });
}

/**
 * The line as the shell reads it, once and twice folded (`sh -c "h\\rv logout"` is `h\rv logout` for
 * the outer shell and `hrv logout` for the inner one) and with its brace lists expanded; only the
 * views that differ from `text`.
 */
function foldViews(text: string): string[] {
  if (!FOLD_TRIGGER_RE.test(text)) return [];
  const once = foldOnce(text);
  const twice = foldOnce(once);
  const views: string[] = [];
  // The backslash-only view stays: an eval cell holds Python or JS source, where `r"""h\rv"""` is no shell quoting.
  const bareEscapes = text.replace(/\\\r?\n/g, "").replace(/\\([^\r\n])/g, "$1");
  for (const view of [once, twice, bareEscapes, expandBraces(text), expandBraces(once), expandBraces(twice)]) {
    if (view !== text && !views.includes(view)) views.push(view);
  }
  return views;
}

/** What a line asks the CLI to do, as comparable keys: parsed commands plus shop writes. */
function commandKeys(text: string, opts: { auth?: boolean }): Set<string> {
  const keys = new Set<string>();
  for (const cmd of parseThemeCommands(text, opts)) {
    const flagNames = cmd.flags.map((flag) => flag.split("=", 1)[0]).join(" ");
    keys.add(`${cmd.cli}|${cmd.action}|${cmd.themeId ?? ""}|${flagNames}`);
  }
  const write = remoteWriteSnippet(text);
  if (write !== null) keys.add(`write|${write.toLowerCase()}`);
  return keys;
}

/**
 * True when the shell's own reading of the line (escapes, quotes, empty expansions folded away) asks
 * the CLI for a command or a flag that the raw text does not show. A backslash that only separates a
 * path (`C:\npm\hrv.cmd login`, `--only layout\theme.liquid`) or a quote around a path leaves the
 * commands alone and is not one.
 */
function escapeHidesCommand(text: string, opts: { auth?: boolean }): boolean {
  const views = foldViews(text);
  if (views.length === 0) return false;
  const shown = commandKeys(text, opts);
  for (const view of views) for (const key of commandKeys(view, opts)) if (!shown.has(key)) return true;
  return false;
}

interface ShellSegment {
  text: string;
  /** The segment is the target of a single `|`. */
  afterPipe: boolean;
}

/** Segments split on `;`, `&`, `|` and line breaks outside quotes, keeping whether a single `|` led into each. */
function shellSegments(text: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let current = "";
  let quote: string | null = null;
  let afterPipe = false;
  let pipeNext = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      // Inside double quotes and backticks a backslash escapes the next character, so `\"` does not end the string and a `|` after it is still quoted data.
      if (ch === "\\" && quote !== "'") {
        current += ch + text.charAt(i + 1);
        i += 1;
      } else {
        if (ch === quote) quote = null;
        current += ch;
      }
    } else if (ch === "\\") {
      current += ch + text.charAt(i + 1);
      i += 1;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
    } else if (ch === ";" || ch === "|" || ch === "&" || ch === "\r" || ch === "\n") {
      if (current.trim().length > 0) segments.push({ text: current, afterPipe });
      current = "";
      afterPipe = pipeNext || (ch === "|" && text.charAt(i - 1) !== "|" && text.charAt(i + 1) !== "|");
      pipeNext = false;
      if (ch !== "|" && ch !== "\r" && ch !== "\n") afterPipe = false;
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) segments.push({ text: current, afterPipe });
  return segments;
}

/** Characters that make a command word something other than the letters it shows. `\` and `~` are left out: a path has them. */
const CMD_ACTIVE_RE = /[$`'"{}*?[\]^%!]/;
/** The same for the words after it: a quote, expansion, glob, brace list, home `~`, escape or cmd.exe `^` / `%`. */
const ARG_ACTIVE_RE = /[$`'"{}()@*?[\]~^%!\\]/;
/** A whole word in plain quotes with only path characters inside: `"1001"`, `'push'`. The parser already reads it as that word. */
const WHOLE_QUOTED_RE = /^(["'])[A-Za-z0-9_.\-/:@=,+]*\1$/;
/** Words that make a command line a sign-in, a push or a shop write when they follow a CLI word hidden behind an expansion. */
const OBSCURED_ACTION_SET: Record<string, true> = Object.fromEntries(
  "login logout select whoiam refresh-all theme api rollback-last-push push publish restore backup".split(" ").map((word) => [word, true]),
);
/** Words that run the next word as a command (`env hrv logout`, `xargs hrv`, `Start-Process hrv -ArgumentList ...`). */
const WRAPPER_SET: Record<string, true> = Object.fromEntries(
  "xargs parallel env command exec nohup time sudo builtin nice timeout watch stdbuf setsid start start-process saps call cmd powershell pwsh bash sh zsh dash npx node bun deno"
    .split(" ")
    .map((word) => [word, true]),
);

function foldAll(token: string): string {
  return foldOnce(foldOnce(token));
}

/** `hrv`, `C:\npm\hrv.cmd`, `./node_modules/.bin/haravan` are the CLI; a folder named `Haravan` is not. */
function isCliToken(token: string): boolean {
  if (cliOf(token) === null) return false;
  if (!/[\\/]/.test(token)) return true;
  return !isFolderName(path.win32.basename(path.posix.basename(token)), "/");
}

/** The word the shell hands over once quotes and escapes are folded, lower-cased (`l\ogout` and `"push"` are `logout` and `push`). */
function foldedWord(token: string): string {
  return foldAll(token).trim().toLowerCase();
}

/**
 * A theme CLI the shell runs under a word the raw characters do not show, or hides behind an
 * expansion: the text of the first such segment, else null. A segment whose command word is the
 * CLI (spelled plainly or, once quotes and empty expansions are folded, spelled so) is refused
 * when the command word itself, the first two words after it (`theme push`, `api put`, `login`) or
 * a flag name carries a quote, expansion, glob, brace list, `~`, escape or cmd.exe `^`/`%`, or when
 * any later word holds `$` or a backtick (an expansion may split into more flags). Quotes, globs and
 * `~` in the values of the rest (`--only "layout/*.liquid"`, `--only=sections/*.liquid`) are the
 * user's own arguments and stay legal. A command word that is itself an expansion (`${X:-hrv}`,
 * `$0`) is refused when an action word of the CLIs follows it; a wrapper (`xargs`, `env`, `nohup`,
 * `Start-Process`, `bash`, ...) that is handed the CLI word is refused; and so is a bare CLI word that
 * is the target of a pipe (`printf logout | hrv`).
 */
function obscuredCliSnippet(text: string): string | null {
  const cliHinted = [text, unquoted(text), foldAll(text)].some((view) => CLI_NAME_HINT_RE.test(view));
  for (const segment of shellSegments(text)) {
    const tokens = segment.text.trim().split(/\s+/).filter(Boolean);
    while (tokens.length > 0 && /^[A-Za-z_]\w*=/.test(tokens[0] ?? "")) {
      // `N="a b c"` is one assignment whose quoted value holds blanks: skip the words up to the closing quote too.
      let word = tokens.shift() ?? "";
      const quote = /^[A-Za-z_]\w*=(["'])/.exec(word)?.[1];
      let open = quote !== undefined && word.indexOf(quote, word.indexOf(quote) + 1) < 0;
      while (quote !== undefined && open && tokens.length > 0) {
        word = tokens.shift() ?? "";
        open = !word.includes(quote);
      }
    }
    const cmd = tokens[0];
    if (cmd === undefined) continue;
    const rest = tokens.slice(1);
    const hit = (): string => snippetOf(segment.text, 0, segment.text.length);
    const foldedCmd = foldAll(cmd).trim().split(/\s+/)[0] ?? "";
    if (
      /^(?:rg|ripgrep)(?:\.exe)?$/i.test(foldedCmd) &&
      rest.some((word) => /^--(?:pre|hostname-bin)(?:=|$)/.test(foldAll(word))) &&
      rest.some((word) => isCliToken(foldAll(word.replace(/^--[a-z-]+=/, "")).trim()))
    ) {
      return hit();
    }
    if (isCliToken(cmd) || isCliToken(foldedCmd)) {
      if (CMD_ACTIVE_RE.test(cmd)) return hit();
      let positional = 0;
      for (const word of rest) {
        if (/[$`]/.test(word)) return hit();
        if (word.length > 1 && word.startsWith("-")) {
          if (ARG_ACTIVE_RE.test(word.split("=", 1)[0] ?? "")) return hit();
        } else if (positional < 2) {
          positional += 1;
          if (ARG_ACTIVE_RE.test(word) && !WHOLE_QUOTED_RE.test(word)) return hit();
        }
      }
      if (segment.afterPipe && rest.length === 0) return hit();
      continue;
    }
    // `[ "$d" = x ]` and `[[ ... ]]` are the test builtin, not a glob that could expand to the CLI.
    if (cmd !== "[" && cmd !== "[[" && /[$`*?[{]/.test(cmd)) {
      const words = rest.filter((word) => !(word.length > 1 && word.startsWith("-")));
      if (rest.some((word) => OBSCURED_ACTION_SET[foldedWord(word)] === true)) return hit();
      // An expansion that is the first argument only matters when the line names a CLI at all: `$(...)` in a `curl` URL or a PowerShell `%{ }` block spells none.
      if (words.length > 0 && /[$`]/.test(words[0] ?? "") && cliHinted) return hit();
      continue;
    }
    const base = path.win32.basename(path.posix.basename(foldedCmd)).toLowerCase().replace(/\.(?:cmd|exe|ps1|bat)$/, "");
    if (WRAPPER_SET[base] !== true) continue;
    for (let i = 0; i < rest.length; i += 1) {
      if (!isCliToken(foldAll(rest[i] ?? ""))) continue;
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("-") || OBSCURED_ACTION_SET[foldedWord(next)] === true) return hit();
    }
  }
  return null;
}

/**
 * `themeCliEvidence` reads the line with the argument text of data-only segments blanked out
 * (`rg -n "sapo|theme" src/` names the CLI words as a search pattern, not as a command), so a CLI
 * word inside it is no evidence. The command word of such a segment and every other segment are
 * scanned in full, with every fold.
 */
export function themeCliEvidence(source: string, opts: { auth?: boolean } = {}): string | null {
  if (typeof source !== "string" || source.length === 0) return null;
  const text = maskDataOnlyArguments(maskInertText(source));
  const raw = rawThemeCliEvidence(text, opts);
  if (raw !== null) return raw;
  for (const view of foldViews(text)) {
    const seen = rawThemeCliEvidence(view, opts);
    if (seen !== null) return seen;
  }
  return obscuredCliSnippet(text);
}

/** True when `themeCliEvidence` finds a use of the theme CLI in `text`. */
export function mentionsThemeCli(text: string, opts: { auth?: boolean } = {}): boolean {
  return themeCliEvidence(text, opts) !== null;
}

/**
 * Signs that an `eval` cell starts a process: `subprocess`, `os.system`, `child_process`, `Bun.$`,
 * `spawn(`, `exec(`, or an IPython `!cmd` / `%cmd` line.
 */
export const SUBPROCESS_RE = /subprocess|os\.(?:system|popen|exec|spawn)|child_process|Bun\.(?:\$|spawn)|Deno\.(?:run|Command)|shelljs|\$`|\bspawn\w*\s*\(|(?<![.\w$])exec\w*\s*\(|\.exec(?:Sync|File|FileSync|a)\s*\(|(?<![\w.$])sh\s*(?:\(|`)|\.bash\s*\(|\[\s*["']bash["']\s*\]\s*\(|(?:^|\n)\s*[!%]/;

export type ThemeLinePlan =
  /** No theme-CLI mention: nothing to gate. */
  | { decision: "none" }
  | { decision: "commands"; commands: ThemeCommand[] }
  | { decision: "block"; code: string; reason: string; command: string };

/** Characters and shapes after which the line cannot be read back as plain `hrv theme ...` commands. */
const COMPLEX_SHAPE_RE = /[({`]|\\[\r\n]/;
/** The theme-binding file: reading it is how a session starts, writing it re-points the workspace at another theme. */
const BINDING_FILE_RE = /\.(?:haravan|sapo)-cli_local\.json/i;
/** Programs that only read the file operands they are given. */
const READ_ONLY_HEADS: Record<string, true> = Object.fromEntries(
  "cat type head tail rg grep jq wc ls dir stat file get-content gc sha1sum sha256sum md5sum diff cmp echo printf test".split(" ").map((name) => [name, true]),
);

/**
 * Whether a top-level segment of `text` that names the binding file may change it: it redirects into
 * it, or its command is not one that only reads its operands (`cp x .haravan-cli_local.json`,
 * `sd a b .haravan-cli_local.json`, `node -e "...writeFileSync..."`).
 */
function writesBindingFile(text: string): boolean {
  for (const span of topLevelSpans(text)) {
    const segment = text.slice(span.start, span.end);
    if (!BINDING_FILE_RE.test(segment)) continue;
    const tokens = quotedTokens(segment);
    if (tokens === null) return true;
    let first = 0;
    while (first < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[first]?.text ?? "")) first += 1;
    const head = path.win32.basename(path.posix.basename(tokens[first]?.text ?? "")).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");
    if (READ_ONLY_HEADS[head] !== true) return true;
    const operands = tokens.slice(first + 1).filter((token) => DATA_REDIRECTS[token.text] !== true);
    for (let i = 0; i < operands.length; i += 1) {
      const word = operands[i]?.text ?? "";
      if (!/^\d*(?:>>?|<\()/.test(word) && !/^&?>/.test(word)) continue;
      // `> target` or `>target`: the target is this word's rest or the next word.
      const target = word.replace(/^\d*(?:>>?|<\()&?/, "") || (operands[i + 1]?.text ?? "");
      if (BINDING_FILE_RE.test(target)) return true;
    }
  }
  return false;
}

/** Top-level shell segments: split on `&&`, `||`, `;`, `|`, line breaks and `&` outside quotes. */
function topLevelSegments(text: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const ch of text) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      current += ch;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
    } else if (ch === ";" || ch === "|" || ch === "&" || ch === "\r" || ch === "\n") {
      segments.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  segments.push(current);
  return segments.filter((segment) => segment.trim().length > 0);
}

/**
 * Programs that list, count, sort or search and never run their arguments, with the flags a call
 * may carry: an allow-list per program, so a flag that is not named (`rg --pre`, `rg -f`, `rg -z`,
 * `sort -o`, `grep -f`) makes the whole segment an ordinary one that the CLI rules judge in full.
 * `short` holds the letters a short flag or a bundle (`-nU`, `-A3`, `-50`) may use; digits are
 * always allowed in a bundle; `long` holds the full names of long flags (no abbreviations).
 */
interface DataProgram {
  short: string;
  long: readonly string[];
}
const SEARCH_LONG = [
  "ignore-case", "smart-case", "case-sensitive", "fixed-strings", "line-number", "no-line-number", "count", "files-with-matches",
  "files-without-match", "no-messages", "no-heading", "heading", "no-filename", "with-filename", "hidden", "max-count", "glob", "type",
  "type-not", "regexp", "word-regexp", "line-regexp", "invert-match", "only-matching", "no-ignore", "unrestricted", "multiline", "context",
  "after-context", "before-context", "max-depth", "files", "color", "column", "text", "json", "recursive", "include", "exclude",
  "exclude-dir", "extended-regexp", "perl-regexp",
] as const;
const DATA_PROGRAMS: Record<string, DataProgram> = {
  rg: { short: "nilcoFEwvSsuUABCgtTemxHIaqL", long: SEARCH_LONG },
  grep: { short: "nilcoFEPwvsSHhrRxqaIeABCmL", long: SEARCH_LONG },
  ls: { short: "aAFhlrRSt1dpGgoUvXcuLik", long: ["all", "almost-all", "classify", "human-readable", "recursive", "reverse", "size", "color", "directory", "group-directories-first", "full-time"] },
  dir: { short: "aAFhlrRSt1dpGgoUvXcuLik", long: ["all", "almost-all", "classify", "human-readable", "recursive", "reverse", "size", "color", "directory", "group-directories-first", "full-time"] },
  head: { short: "ncqv", long: ["lines", "bytes", "quiet", "silent", "verbose"] },
  tail: { short: "ncqvfFs", long: ["lines", "bytes", "quiet", "silent", "verbose", "follow"] },
  wc: { short: "lwcmL", long: ["lines", "words", "bytes", "chars", "max-line-length"] },
  sort: { short: "nrufhVbdgiMRsktcCz", long: ["numeric-sort", "reverse", "unique", "ignore-case", "human-numeric-sort", "version-sort", "key", "field-separator", "stable"] },
  uniq: { short: "cdiufsw", long: ["count", "repeated", "unique", "ignore-case", "skip-fields", "skip-chars", "check-chars"] },
  cut: { short: "dfcbs", long: ["delimiter", "fields", "characters", "bytes", "only-delimited", "complement"] },
};
/** `gh` is data-only for these issue and pull-request subcommands, with these long flags only. */
const GH_SUBCOMMANDS: Record<string, readonly string[]> = {
  issue: ["create", "comment", "edit", "view", "list", "close"],
  pr: ["create", "comment", "edit", "view", "list"],
};
const GH_FLAGS: readonly string[] = ["repo", "title", "body", "body-file", "label", "assignee", "milestone", "json", "limit", "state", "search"];
/** `orca` subcommands that only store/send prose or dispatch metadata (never shell-exec like `terminal write` or `automations create --precheck`). */
const ORCA_BOT_ITEM_ACTIONS: readonly string[] = ["add", "comment", "set", "done", "cancel", "link", "list", "show"];
const ORCA_ORCH_ACTIONS: readonly string[] = ["send", "reply", "worker-start"];
const ORCA_FLAGS: readonly string[] = [
  "help", "json", "pairing-code", "environment", "id", "expected-version",
  "title", "description", "description-file", "done-means", "done-means-file",
  "status", "note", "note-file", "reason", "reason-file", "comment", "comment-file",
  "ask", "option", "recommended", "multi", "file", "text", "text-file", "link",
  "for", "chat", "all", "cursor", "bot", "choice", "card-file", "react", "leave-thread",
  "to", "item", "on", "on-client", "run", "from", "subject", "body", "body-file",
  "type", "priority", "thread-id", "payload", "task-id", "dispatch-id",
  "dispatch-capability", "retry-request", "outcome", "files-modified", "report-path",
  "phase", "interrupt", "full", "task", "spec", "spec-file", "keep-open", "task-title",
  "deps", "parent", "worktree", "name", "repo", "base-branch", "display-name",
  "setup", "agent", "model", "effort", "terminal", "retry-of", "timeout-ms",
];
/** Boolean flags in `ORCA_FLAGS` (take no following value token); every other flag in `ORCA_FLAGS` takes one value. */
const ORCA_BOOL_FLAGS: Record<string, true> = {
  help: true,
  json: true,
  all: true,
  multi: true,
  "leave-thread": true,
  interrupt: true,
  full: true,
  "keep-open": true,
};
/** Bare `orca` / `orca.exe` or a literal Windows absolute path ending in `orca.exe` with matched quotes (or unquoted) and safe path characters only (no globs, `%VAR%`, `$`, backticks, or metacharacters). */
const ORCA_PATH_UNQUOTED = String.raw`(?:[A-Za-z]:[\\/](?:[A-Za-z0-9._-]+[\\/])*)?orca(?:\.exe)?`;
const ORCA_PATH_QUOTED = String.raw`(?:[A-Za-z]:[\\/](?:[A-Za-z0-9._-](?:[A-Za-z0-9._ -]*[A-Za-z0-9._-])?[\\/])*)?orca(?:\.exe)?`;
const ORCA_HEAD_RE = new RegExp(`^(?:${ORCA_PATH_UNQUOTED}|"${ORCA_PATH_QUOTED}"|'${ORCA_PATH_QUOTED}')$`, "i");
/** Environment words that may lead a data-only segment: none of them loads a config, a pager or a program. */
const DATA_ENV_WORD_RE = /^(?:NO_COLOR|FORCE_COLOR|LC_ALL|LANG|TZ|CI)=/;
/** Emergency override variables permitted solely as inline prefixes before `orca orchestration send`. */
const ORCA_SEND_FORCE_ENV_RE = /^(?:ORCA_SEND_FORCE|ORCA_SEND_FORCE_REASON)=/;
/** The only redirections a data-only segment may carry. */
const DATA_REDIRECTS: Record<string, true> = { "2>/dev/null": true, "2>&1": true, ">/dev/null": true };
/**
 * Whether `text` holds, outside single quotes and not escaped by a backslash, a `` ` `` or a `$`
 * that opens a command (`$(`), a parameter (`${`) or a quote (`$'`, `$"`): constructs the splitter
 * below reads differently from the shell, so a segment between them could be mistaken for plain
 * data. With `anyDollar`, every `$` counts (a data-only segment has none). Quoting is tracked the
 * way the splitter does; the first such construct is found while both still agree.
 */
function opensExpansion(text: string, anyDollar: boolean): boolean {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote === "'") {
      if (ch === "'") quote = null;
      else if (anyDollar && ch === "$") return true;
      continue;
    }
    if (ch === "\\") i += 1;
    else if (ch === "`") return true;
    else if (ch === "$" && (anyDollar || "{('\"`".includes(text.charAt(i + 1)))) return true;
    else if (ch === '"') quote = quote === '"' ? null : '"';
    else if (ch === "'" && quote === null) quote = "'";
  }
  return false;
}

function hasProgram(table: Record<string, unknown>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, name);
}

/**
 * Offsets of the top-level shell segments (the `topLevelSegments` split, with offsets, backslash
 * escapes honoured and the `&` of `2>&1` kept inside its segment), so the text of one can be
 * replaced in place.
 */
function topLevelSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === "\\" && quote === '"') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === "\\") {
      i += 1;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === ";" || ch === "|" || ch === "\r" || ch === "\n" || (ch === "&" && text.charAt(i - 1) !== ">")) {
      spans.push({ start, end: i });
      start = i + 1;
    }
  }
  spans.push({ start, end: text.length });
  return spans;
}

interface QuotedToken {
  /** The token as typed, quotes included. */
  text: string;
  start: number;
  /** What is left once every quoted span and escaped character is removed. */
  bare: string;
}

/** The whitespace-separated words of one segment with their offsets; null when a quote is left open. */
function quotedTokens(segment: string): QuotedToken[] | null {
  const tokens: QuotedToken[] = [];
  let text = "";
  let bare = "";
  let start = -1;
  let quote: string | null = null;
  const flush = (): void => {
    if (start >= 0) tokens.push({ text, start, bare });
    text = "";
    bare = "";
    start = -1;
  };
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment.charAt(i);
    if (quote === null && /\s/.test(ch)) {
      flush();
      continue;
    }
    if (start < 0) start = i;
    text += ch;
    if (quote !== null) {
      if (ch === "\\" && quote === '"') {
        text += segment.charAt(i + 1);
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === "\\") {
      text += segment.charAt(i + 1);
      i += 1;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else {
      bare += ch;
    }
  }
  if (quote !== null) return null;
  flush();
  return tokens;
}

/** Whether `args` are flags the program's allow-list names, then plain words (patterns, paths, numbers). */
function dataProgramArgsOk(program: DataProgram, args: QuotedToken[]): boolean {
  let flagsOver = false;
  for (const token of args) {
    const word = token.text;
    if (flagsOver || !word.startsWith("-")) continue;
    if (word === "--") {
      flagsOver = true;
    } else if (word.startsWith("--")) {
      if (!program.long.includes(word.slice(2).split("=", 1)[0] ?? "")) return false;
    } else {
      for (const letter of word.slice(1)) if (!/\d/.test(letter) && !program.short.includes(letter)) return false;
    }
  }
  return true;
}

/** `gh issue create|comment|edit|view|list|close` and `gh pr create|comment|edit|view|list` with the long flags above only. */
function ghArgsOk(args: QuotedToken[]): boolean {
  const subcommands = GH_SUBCOMMANDS[args[0]?.text ?? ""];
  if (subcommands === undefined || !hasProgram(GH_SUBCOMMANDS, args[0]?.text ?? "") || !subcommands.includes(args[1]?.text ?? "")) return false;
  for (const token of args.slice(2)) {
    const word = token.text;
    if (!word.startsWith("-")) continue;
    if (!word.startsWith("--") || !GH_FLAGS.includes(word.slice(2).split("=", 1)[0] ?? "")) return false;
  }
  return true;
}

/** `orca bot item <action>`, `orca bot reply`, and `orca orchestration send|reply|worker-start` with allow-listed long flags only. */
function orcaArgsOk(args: QuotedToken[]): boolean {
  const a0 = args[0]?.text ?? "";
  const a1 = args[1]?.text ?? "";
  let start = -1;
  if (a0 === "bot" && a1 === "item" && ORCA_BOT_ITEM_ACTIONS.includes(args[2]?.text ?? "")) {
    start = 3;
  } else if (a0 === "bot" && a1 === "reply") {
    start = 2;
  } else if (a0 === "orchestration" && ORCA_ORCH_ACTIONS.includes(a1)) {
    start = 2;
  }
  if (start < 0) return false;
  const rest = args.slice(start);
  for (let i = 0; i < rest.length; i += 1) {
    const raw = rest[i]?.text ?? "";
    const word = foldAll(raw);
    if (!word.startsWith("-")) continue;
    if (!word.startsWith("--")) return false;
    const eq = word.indexOf("=");
    const flag = eq >= 0 ? word.slice(2, eq) : word.slice(2);
    if (!ORCA_FLAGS.includes(flag)) return false;
    if (ORCA_BOOL_FLAGS[flag] === true) {
      if (eq >= 0) return false;
      continue;
    }
    if (eq < 0) {
      if (i + 1 >= rest.length) return false;
      i += 1;
    }
  }
  return true;
}

/**
 * Where the arguments of a data-only segment start (just after its command word) and the canonical
 * command name, or null when the segment is not data-only: the command word (after leading
 * `NO_COLOR=1`-style words) is, plain or with `.exe`, a program of the table, every flag is on that
 * program's allow-list, nothing in it expands (`$`, backtick), groups or redirects (`( ) { } < >`
 * outside quotes, except the three redirections of DATA_REDIRECTS), has a comment (`#` outside quotes)
 * or continues a line, and its quotes balance.
 */
function dataOnlySegmentInfo(segment: string): { from: number; commandName: string } | null {
  if (opensExpansion(segment, true) || /\\\r?\n/.test(segment)) return null;
  const tokens = quotedTokens(segment);
  if (tokens === null) return null;
  for (const token of tokens) {
    if (DATA_REDIRECTS[token.text] === true) continue;
    if (/[(){}<>#]/.test(token.bare)) return null;
  }
  let first = 0;
  while (first < tokens.length && DATA_ENV_WORD_RE.test(tokens[first]?.text ?? "")) first += 1;
  const forceEnvStart = first;
  while (first < tokens.length && ORCA_SEND_FORCE_ENV_RE.test(tokens[first]?.text ?? "")) first += 1;
  const hasOrcaForceEnv = first > forceEnvStart;
  const head = tokens[first];
  if (head === undefined) return null;
  const named = /^([A-Za-z]+)(?:\.exe)?$/i.exec(head.text);
  const name = named?.[1]?.toLowerCase() ?? "";
  const args = tokens.slice(first + 1).filter((token) => DATA_REDIRECTS[token.text] !== true);
  if (hasOrcaForceEnv) {
    const forceToken = tokens[forceEnvStart];
    const isOrcaSend =
      forceToken !== undefined &&
      (name === "orca" || ORCA_HEAD_RE.test(head.text)) &&
      (args[0]?.text ?? "") === "orchestration" &&
      (args[1]?.text ?? "") === "send" &&
      orcaArgsOk(args);
    return isOrcaSend ? { from: forceToken.start, commandName: "orca" } : null;
  }
  const from = head.start + head.text.length;
  if (name === "gh") return ghArgsOk(args) ? { from, commandName: "gh" } : null;
  if (name === "orca" || ORCA_HEAD_RE.test(head.text)) return orcaArgsOk(args) ? { from, commandName: "orca" } : null;
  if (!hasProgram(DATA_PROGRAMS, name)) return null;
  return dataProgramArgsOk(DATA_PROGRAMS[name] as DataProgram, args) ? { from, commandName: name } : null;
}

function dataOnlyArgsStart(segment: string): number | null {
  return dataOnlySegmentInfo(segment)?.from ?? null;
}

/** `text` with the arguments of every data-only segment replaced by blanks (same length); fail-closed on expansions, opaque flows, shell/script runs, pipes into non-filter programs, and command redefinitions. */
function maskDataOnlyArguments(text: string): string {
  if (opensExpansion(text, false) || OPAQUE_FLOW_RE.test(text) || runsShellOrFile(text)) return text;
  const spans = topLevelSpans(text);
  let out = "";
  let last = 0;
  for (const [index, span] of spans.entries()) {
    if (pipesIntoProgram(text, spans, index)) continue;
    const info = dataOnlySegmentInfo(text.slice(span.start, span.end));
    if (info === null || redefinesCommand(text, info.commandName)) continue;
    out += text.slice(last, span.start + info.from) + " ".repeat(span.end - span.start - info.from);
    last = span.end;
  }
  return last === 0 ? text : out + text.slice(last);
}

/**
 * Programs that read a here-document as text to store, search or reshape. `python` is handled
 * apart (its body must be provably inert); `awk`, `sed`, `node`, `bun`, `deno`, `bash` and the like
 * run their input as a program and are never here.
 */
const HEREDOC_DATA_CONSUMERS: Record<string, true> = Object.fromEntries(
  "cat tee sd jq wc sort uniq tr cut head tail base64 rg grep clip python python3 py".split(" ").map((name) => [name, true]),
);
const PYTHON_CONSUMERS: Record<string, true> = { python: true, python3: true, py: true };
/** Modules whose import cannot start a process or load code by name. */
const PYTHON_SAFE_MODULES = new Set("re json sys io pathlib collections datetime urllib.parse textwrap itertools csv hashlib base64 string math typing functools time".split(" "));
/**
 * Python source that can start a process or reach code by a name it computes. A method call on an
 * attribute (`m.exec(...)`, `pattern.exec(...)`) is not Python's `exec` builtin and starts nothing:
 * only a bare `exec(` counts, so JS source quoted inside a Python string keeps it inert.
 */
const PYTHON_DANGER_RE = /__|\bgetattr\b|\bsetattr\b|\bglobals\b|\blocals\b|\bvars\b|\bcompile\b|\bbreakpoint\b|\bimportlib\b|(?<![.\w])exec\s*\(|\beval\s*\(|\bsystem\s*\(|\bpopen\s*\(|\bspawn\w*\s*\(/;
const HEREDOC_STICKY_RE = /<<(-?)[ \t]*(?:(["'])([A-Za-z_][\w.-]*)\2|(\\?)([A-Za-z_][\w.-]*))/y;
/** A construct that runs text outside the reading this module does: `|&`, process substitution `>( )` / `<( )`. */
const OPAQUE_FLOW_RE = /\|&|[<>]\(/;
const SHELLISH_HEADS: Record<string, true> = Object.fromEntries(
  "bash sh zsh dash ksh source . eval exec cmd powershell pwsh start-process saps call xargs".split(" ").map((name) => [name, true]),
);
const SCRIPT_OPERAND_RE = /\.(?:mjs|cjs|js|py|ts)$/i;
/** A script file named inside a program: one that names it can rewrite it into a command line. */
const SCRIPT_FILE_RE = /[\w-]\.(?:mjs|cjs|js|ts|py|sh|ps1|bat|cmd)(?![\w])/i;
const SCRIPT_RUNNERS: Record<string, true> = { node: true, python: true, python3: true, py: true, bun: true, deno: true };
/** Interpreters whose `-e` / `-p` argument is JS source. */
const JS_CONSUMERS: Record<string, true> = { node: true, bun: true, deno: true };
/** Modules an inline JS program may require by literal name: none of them starts a process. */
const JS_SAFE_MODULES = new Set("fs path os url util events crypto zlib stream buffer string_decoder readline assert querystring timers".split(" "));
/** Ways an inline JS program reaches code or a module it does not spell: eval, the Function constructor, dynamic import, a native binding. */
const JS_DYNAMIC_RE = /\beval\s*\(|\bFunction\s*\(|\bimport\b|\bconstructor\b|\bbinding\b|\bmainModule\b|\bdlopen\b|\bglobalThis\b/;
const CODE_FLAG_RE = /^-(?:c|e|p|-eval|-print)$/;
/** The Leader's own scripts: a file of this repo that takes the quoted text as an argument, never as a command. */
const LEADER_SCRIPT_RE = /(?:^|[\\/])scripts[\\/]leader[\\/][\w.-]+\.mjs$/i;

function blankOut(text: string, from: number, to: number): string {
  return text.slice(0, from) + text.slice(from, to).replace(/[^\r\n]/g, " ") + text.slice(to);
}

function codeCanRun(source: string): boolean {
  return SUBPROCESS_RE.test(source) || PYTHON_DANGER_RE.test(source);
}

/** Python source that imports only the modules above, names no process starter and no dynamic lookup: it can only compute and touch files. */
function pythonSourceIsInert(source: string): boolean {
  if (codeCanRun(source)) return false;
  for (const match of source.matchAll(/\bimport\s+([\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*)/g)) {
    for (const part of (match[1] ?? "").split(",")) if (!PYTHON_SAFE_MODULES.has((part.trim().split(/\s+/)[0] ?? ""))) return false;
  }
  for (const match of source.matchAll(/\bfrom\s+([\w.]+)\s+import\b/g)) if (!PYTHON_SAFE_MODULES.has(match[1] ?? "")) return false;
  return true;
}

/**
 * JS source that cannot start a process and cannot load code it does not spell: no spawner
 * (`child_process`, `spawn(`, `exec*(`, `Bun.$`, `Deno.run`), no eval / Function / dynamic import /
 * native binding, and every `require(...)` names a module of the allow-list as a literal.
 */
function jsSourceIsInert(source: string): boolean {
  if (codeCanRun(source) || JS_DYNAMIC_RE.test(source)) return false;
  const calls = source.match(/\brequire\s*\(/g)?.length ?? 0;
  const literal = [...source.matchAll(/\brequire\s*\(\s*(["'])([^"'\\]*)\1\s*\)/g)];
  if (literal.length !== calls) return false;
  return literal.every((match) => JS_SAFE_MODULES.has((match[2] ?? "").replace(/^node:/, "").split("/")[0] ?? ""));
}

/**
 * The text a program receives from one shell-quoted word: the body of `'...'` as typed, or of
 * `"..."` with the escapes bash applies (`\"`, `\\`, `` \` ``, `\$`, `\<newline>`). Null when the
 * word is not one quoted string, and null for a double-quoted body the shell still substitutes or
 * runs (an unescaped `$` or backtick), because then the text the program reads is not the text here.
 */
function inlineCodeText(token: string): string | null {
  const open = token.charAt(0);
  if ((open !== '"' && open !== "'") || token.length < 2 || token.charAt(token.length - 1) !== open) return null;
  const body = token.slice(1, -1);
  if (open === "'") return body;
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body.charAt(i);
    if (ch === "\\") {
      const next = body.charAt(i + 1);
      if (next === "\r" && body.charAt(i + 2) === "\n") {
        i += 2;
      } else if (next === "\n") {
        i += 1;
      } else if (next === '"' || next === "\\" || next === "`" || next === "$") {
        out += next;
        i += 1;
      } else {
        out += ch;
      }
    } else if (ch === "$" || ch === "`") {
      return null;
    } else {
      out += ch;
    }
  }
  return out;
}

/** The bare command word that a `<<TAG` feeds (no path, no extension), or "" when it is not one. */
function heredocConsumer(beforeOperator: string): string {
  const last = beforeOperator.split(/&&|\|\||[;|&]/).pop() ?? "";
  const tokens = last.trim().split(/\s+/).filter(Boolean);
  while (tokens.length > 0 && /^[A-Za-z_]\w*=/.test(tokens[0] ?? "")) tokens.shift();
  const head = tokens[0] ?? "";
  return /^[A-Za-z][\w-]*$/.test(head) ? head.toLowerCase() : "";
}

/** Whether the line redefines `name` (a function, an alias, a variable): then `name` need not be the program of that name. */
function redefinesCommand(text: string, name: string): boolean {
  return new RegExp(
    String.raw`(?:^|[\s;&|(])(?:function\s+)?${name}\s*\(\s*\)|\b(?:alias|function|set-alias|new-alias)\s+(?:-[A-Za-z-]+(?:\s+|:))*["']?${name}\b|(?:^|[\s;&|(])${name}=`,
    "i",
  ).test(text);
}

/** Whether a segment's command runs a shell, a script file or a file just written (`bash f.sh`, `./a.sh`, `node probe.mjs`): masking is off for the line then. */
function runsShellOrFile(text: string): boolean {
  for (const span of topLevelSpans(text)) {
    const tokens = quotedTokens(text.slice(span.start, span.end));
    if (tokens === null) continue;
    let first = 0;
    while (first < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[first]?.text ?? "")) first += 1;
    const head = tokens[first]?.text ?? "";
    if (head.length === 0) continue;
    const base = path.win32.basename(path.posix.basename(head)).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");
    if (SHELLISH_HEADS[base] === true || /^\.{1,2}[\\/]/.test(head) || /\.(?:sh|ps1|bat|cmd)$/i.test(head)) return true;
    if (SCRIPT_RUNNERS[base] === true) {
      const rest = tokens.slice(first + 1).map((token) => token.text);
      if (rest.some((word) => CODE_FLAG_RE.test(word))) continue;
      // `node --test` hands its strings to the test runner, not to the test files: a name pattern is
      // data the runner filters on, and the files it runs already exist on disk, so quoting here
      // cannot smuggle a command the way an arbitrary script's argv could.
      if (base === "node" && rest.some((word) => word === "--test")) continue;
      const script = rest.find((word) => SCRIPT_OPERAND_RE.test(word.replace(/^["']|["']$/g, "")));
      if (script !== undefined && !LEADER_SCRIPT_RE.test(script.replace(/^["']|["']$/g, ""))) return true;
    }
  }
  return false;
}

/**
 * `text` with the body of every real here-document blanked (same length, line breaks kept): the body
 * is text handed to a program on its standard input, not a command line - `cat > notes.md <<'EOF'`
 * holding prose about `hrv theme push` runs nothing. Fail-closed: only a `<<TAG` outside quotes and
 * comments counts, it must be the only one on its line and have a terminator line; the consumer is a
 * bare word of the data-program table that the line does not redefine; an unquoted delimiter whose
 * body expands a command, a Python body that is not provably inert or that names the theme-binding
 * file (which it can rewrite), a line with `|&` / `>(` / `<(`,
 * an opening line that goes on into a pipe or another command, and a line that also runs a shell or a
 * script file leave the text as it is.
 */
export function maskHeredocBodies(text: string): string {
  if (!text.includes("<<") || OPAQUE_FLOW_RE.test(text)) return text;
  let out = text;
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== "") {
      if (ch === "\\" && quote !== "'") i += 1;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\") {
      i += 1;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /[\s;&|(]/.test(text.charAt(i - 1)))) {
      const newline = text.indexOf("\n", i);
      if (newline < 0) break;
      i = newline;
    } else if (ch === "<" && text.charAt(i + 1) === "<") {
      if (text.charAt(i + 2) === "<") {
        i += 2;
        continue;
      }
      HEREDOC_STICKY_RE.lastIndex = i;
      const match = HEREDOC_STICKY_RE.exec(text);
      if (match === null) {
        i += 1;
        continue;
      }
      const tag = match[3] ?? match[5] ?? "";
      const quoted = match[2] !== undefined || (match[4] ?? "") === "\\";
      const lineStart = text.lastIndexOf("\n", i - 1) + 1;
      const openEnd = i + match[0].length;
      const lineEndAt = text.indexOf("\n", openEnd);
      const lineEnd = lineEndAt < 0 ? text.length : lineEndAt;
      const bodyStart = Math.min(text.length, lineEnd + 1);
      let bodyEnd = -1;
      for (let cursor = bodyStart; cursor < text.length; ) {
        const next = text.indexOf("\n", cursor);
        const rawLine = text.slice(cursor, next < 0 ? text.length : next).replace(/\r$/, "");
        if ((match[1] === "-" ? rawLine.replace(/^\t+/, "") : rawLine) === tag) {
          bodyEnd = cursor;
          break;
        }
        if (next < 0) break;
        cursor = next + 1;
      }
      const body = bodyEnd < 0 ? "" : text.slice(bodyStart, bodyEnd);
      const consumer = heredocConsumer(text.slice(lineStart, i));
      const openingTail = text.slice(openEnd, lineEnd).replace(/\d?>>?&?\s*(?:\/dev\/null|[^\s<>|;&`$\\]+)/g, "");
      const masks =
        bodyEnd >= 0 &&
        HEREDOC_DATA_CONSUMERS[consumer] === true &&
        !text.slice(lineStart, i).includes("<<") &&
        !redefinesCommand(text, consumer) &&
        !/[|;&`<>$\\]/.test(openingTail) &&
        (quoted || !/\$\(|`/.test(body)) &&
        (PYTHON_CONSUMERS[consumer] !== true || (pythonSourceIsInert(body) && !BINDING_FILE_RE.test(body)));
      if (masks) {
        out = blankOut(out, bodyStart, bodyEnd);
        i = bodyEnd - 1;
      } else {
        i = openEnd - 1;
      }
    }
  }
  return out !== text && runsShellOrFile(out) ? text : out;
}

/** Words after which a quoted string is text for the program, not a command line. */
const QUOTED_DATA_HEADS: Record<string, true> = { echo: true, printf: true, sd: true, git: true };

/**
 * AntiFan MCP tool commands (`mcp__antifan_browser_*` run through the bash tool) whose arguments are
 * read-only queries, browser-side inspection or local-state reads: they cannot start a process, type
 * into a terminal, evaluate page script, or write a file/theme/sheet, so text in their arguments is
 * data. Typing, evaluating, writing and transacting tools are deliberately absent: a new read-only
 * tool that is missing here keeps its arguments visible, which is the safe direction.
 */
const MCP_INERT_TOOL_RE =
  /^(?:anti_browser_(?:tabs_(?:list|get|create|activate)|wait|get_viewport|dump_dom|rebind_target)|anti_inspect_\w+|anti_screenshot_\w+|anti_artifact_(?:read|stat)|anti_sheet_(?:extract|find_rows)|anti_qa_\w+|anti_verification_list|anti_perf_\w+|anti_reference_capture|anti_layout_compare_candidates|anti_media_freeze|anti_spec_validate_gate|anti_telemetry_record_fallback|anti_theme_(?:cockpit_(?:list|findings|report|scan)|qa_validate|debug_bundle|resolve_product|resolve_element|settings_check|assert_cart|package_check|await_cdn_sync)|browser_(?:wait|get_viewport|list_device_presets)|theme_(?:qa_validate|debug_bundle|resolve_product|settings_check|assert_cart|package_check|cockpit_(?:list|findings|report))|core_\w+|device_(?:list|status|screenshot)|terminal_(?:list|wait))$/i;

/**
 * `quoted`'s content blanked. A double-quoted string that holds `$(` or a backtick is not blanked at
 * all (the shell runs what is inside, and finding where it ends needs the shell's own parser).
 */
function blankQuoted(token: string, keep: (content: string) => boolean): string {
  const open = token.charAt(0);
  if ((open !== '"' && open !== "'") || token.length < 2 || token.charAt(token.length - 1) !== open) return token;
  const content = token.slice(1, -1);
  if (keep(content) || (open === '"' && /\$\(|`/.test(content))) return token;
  return open + content.replace(/[^\r\n]/g, " ") + open;
}

/** `NAME=git ...` / `NAME="echo ..."` assignments of the line: `$NAME` in command position then names that program. */
function inertVariableHeads(text: string): Record<string, string> {
  const heads: Record<string, string> = {};
  for (const match of text.matchAll(/(?:^|[;&|\n]|\s)([A-Za-z_]\w*)=["']?(git|echo|printf)(?=[\s"';]|$)/g)) heads[match[1] ?? ""] = match[2] ?? "";
  return heads;
}

/** Config keys a `git -c key=value` may set without making git run a program. */
const GIT_SAFE_CONFIG_RE = /^(?:user\.(?:name|email|signingkey)|commit\.gpgsign|core\.(?:autocrlf|safecrlf|quotepath|longpaths|filemode)|safe\.directory|color\.ui)=/i;

/** Whether git's own words (before or after the subcommand) could make it run text it was given: an alias, a config key that names a program, `--exec-path`, `--upload-pack`. */
function gitMayRunConfiguredCommand(words: string[]): boolean {
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    if (/alias/i.test(word) || /^--(?:config|exec-path|upload-pack|receive-pack|ext-cmd)/.test(word)) return true;
    if (/^-c.?/.test(word) && !word.startsWith("--")) {
      const value = (word.length > 2 ? word.slice(2) : (words[i + 1] ?? "")).replace(/^["']|["']$/g, "");
      if (!GIT_SAFE_CONFIG_RE.test(value)) return true;
      if (word.length === 2) i += 1;
    }
  }
  return false;
}

const GIT_INERT_SUBCOMMANDS = new Set("commit tag log show diff status branch rev-parse".split(" "));

/** Whether the subcommand git is given (past its global options) only records or shows text, and no flag of the call runs a program. */
function gitSubcommandIsInert(words: string[]): boolean {
  let i = 0;
  while (i < words.length) {
    const word = words[i] ?? "";
    if (word === "-C" || word === "-c" || word === "--namespace" || word === "--git-dir" || word === "--work-tree") i += 2;
    else if (/^--(?:git-dir|work-tree|namespace)=/.test(word) || word === "--no-pager" || word === "-P" || /^-c[^-]/.test(word)) i += 1;
    else break;
  }
  const sub = (words[i] ?? "").replace(/^["']|["']$/g, "");
  if (!GIT_INERT_SUBCOMMANDS.has(sub)) return false;
  return !words.slice(i + 1).some((word) => /^-(?:x|e|O)|^--(?:exec|edit|output|ext-diff|extcmd|template|open-files-in-pager)/.test(word.replace(/^["']/, "")));
}

/** One top-level segment with the quoted strings of its text-taking command blanked; the segment unchanged when it is not one. */
function maskInertSegment(segment: string, variableHeads: Record<string, string>): string {
  const tokens = quotedTokens(segment);
  if (tokens === null) return segment;
  let first = 0;
  while (first < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[first]?.text ?? "")) first += 1;
  const headToken = tokens[first];
  if (headToken === undefined) return segment;
  const variable = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(headToken.text);
  const named = variable === null ? /^([A-Za-z0-9]+)(?:\.exe)?$/i.exec(headToken.text) : null;
  const mcpTool = variable === null && named === null ? /^mcp__antifan_browser_([a-z0-9_]+)$/i.exec(headToken.text) : null;
  const name = variable === null ? (named?.[1]?.toLowerCase() ?? "") : (variableHeads[variable[1] ?? ""] ?? "");
  const rest = tokens.slice(first + 1);
  let from = -1;
  let keep: (content: string) => boolean = () => false;
  if (mcpTool !== null) {
    // A whitelisted read-only MCP tool never runs, types or writes what its arguments say: their text is data.
    if (!MCP_INERT_TOOL_RE.test(mcpTool[1] ?? "")) return segment;
    from = headToken.start + headToken.text.length;
  } else if (QUOTED_DATA_HEADS[name] === true) {
    // `git -c alias.x='!cmd' x`, `git rebase -x '...'`, `git bisect run '...'` run what a quoted value says: only a short list of subcommands is data.
    if (name === "git" && (gitMayRunConfiguredCommand(rest.map((token) => token.text)) || !gitSubcommandIsInert(rest.map((token) => token.text)))) return segment;
    from = headToken.start + headToken.text.length;
  } else if (SCRIPT_RUNNERS[name] === true) {
    const codeAt = rest.findIndex((token) => CODE_FLAG_RE.test(token.text));
    if (codeAt >= 0) {
      if (PYTHON_CONSUMERS[name] === true) {
        from = headToken.start + headToken.text.length;
        keep = (content) => !pythonSourceIsInert(content);
      } else if (JS_CONSUMERS[name] === true) {
        // An inline JS program that cannot start a process treats its text as data: `node -e` that
        // reads a report and writes it back names the CLI in a field, it runs nothing. A program that
        // names a script file is not text-only - it can plant a command line in that file - so its
        // text stays visible.
        const inline = rest[codeAt + 1];
        const code = inline === undefined ? null : inlineCodeText(inline.text);
        if (inline === undefined || code === null || !jsSourceIsInert(code) || SCRIPT_FILE_RE.test(code)) return segment;
        return blankOut(segment, inline.start, inline.start + inline.text.length);
      } else {
        return segment;
      }
    } else {
      const script = rest.find((token) => !token.text.startsWith("-"));
      if (script !== undefined && LEADER_SCRIPT_RE.test(script.text.replace(/^["']|["']$/g, ""))) {
        from = script.start + script.text.length;
      } else if (name === "node" && rest.some((token) => token.text === "--test")) {
        // `node --test --test-name-pattern "..."`: the runner consumes the pattern as data and the
        // test files already exist on disk, so a quoted string here cannot hide which command runs.
        from = headToken.start + headToken.text.length;
      }
    }
  }
  if (from < 0) return segment;
  let out = segment.slice(0, from);
  for (const token of tokens) {
    if (token.start < from) continue;
    out += " ".repeat(Math.max(0, token.start - out.length));
    out += token.text.includes('"') || token.text.includes("'") ? maskTokenQuotes(token.text, keep) : token.text;
  }
  return out + segment.slice(out.length);
}

/** A word with its quoted parts blanked (`--title="a b"`, `'x'"y"`); words without quotes pass through. */
function maskTokenQuotes(word: string, keep: (content: string) => boolean): string {
  let out = "";
  for (let i = 0; i < word.length; i += 1) {
    const ch = word.charAt(i);
    if (ch === "\\") {
      out += word.slice(i, i + 2);
      i += 1;
    } else if (ch === '"' || ch === "'") {
      let end = i + 1;
      while (end < word.length && word.charAt(end) !== ch) end += ch === '"' && word.charAt(end) === "\\" ? 2 : 1;
      if (end >= word.length) return out + word.slice(i);
      out += blankQuoted(word.slice(i, end + 1), keep);
      i = end;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Programs a masked segment may be piped into: they filter or store what they read and run none of it (`sed` and `awk` can, so they are not here). */
const PIPE_DATA_TARGETS: Record<string, true> = Object.fromEntries("head tail wc sort uniq cut tee rg grep jq cat tr base64 clip".split(" ").map((name) => [name, true]));

/** Whether `spans[index]` pipes (directly or through filters) into anything outside `PIPE_DATA_TARGETS`, an unallowlisted filter, or a redefined filter command. */
function pipesIntoProgram(text: string, spans: { start: number; end: number }[], index: number): boolean {
  for (let at = index; at < spans.length && text.charAt(spans[at]?.end ?? -1) === "|"; at += 1) {
    const next = spans[at + 1];
    if (next === undefined) continue;
    const stage = text.slice(next.start, next.end);
    const word = stage.trim().split(/\s+/)[0] ?? "";
    if (word.length === 0) continue;
    const name = word.toLowerCase();
    if (PIPE_DATA_TARGETS[name] !== true) return true;
    if (redefinesCommand(text, name)) return true;
    if ((name === "rg" || name === "grep" || name === "sort") && dataOnlyArgsStart(stage) === null) return true;
  }
  return false;
}

/**
 * `text` with what no shell runs blanked (same length): here-document bodies (`maskHeredocBodies`)
 * and the quoted strings after `echo`, `printf`, `sd`, `git commit|tag|log|show|diff|status|branch|
 * rev-parse` (no config override), `python -c` that is provably inert, and the Leader's own
 * `scripts/leader/*.mjs` - a commit message or a `--title "...Sapo theme..."` names the CLI as
 * words, not as a command. Fail-closed: a double-quoted string with `$(` or a backtick, text piped
 * into anything but a filter, `|&`, `>(`, `<(`, and a line that runs a shell or a script file are
 * left exactly as typed.
 */
export function maskInertText(text: string): string {
  if (OPAQUE_FLOW_RE.test(text)) return text;
  const heredocFree = maskHeredocBodies(text);
  const heads = inertVariableHeads(heredocFree);
  const spans = topLevelSpans(heredocFree);
  if (runsShellOrFile(heredocFree)) return text;
  let out = "";
  let last = 0;
  for (const [index, span] of spans.entries()) {
    const segment = heredocFree.slice(span.start, span.end);
    if (pipesIntoProgram(heredocFree, spans, index)) continue;
    const masked = maskInertSegment(segment, heads);
    if (masked === segment) continue;
    out += heredocFree.slice(last, span.start) + masked;
    last = span.end;
  }
  return last === 0 ? heredocFree : out + heredocFree.slice(last);
}

/**
 * What the push rules can say about one shell line. A line that names a theme CLI is only
 * readable when every segment that names it starts with the CLI itself and parses to a
 * command; a wrapper (`bash -c`, `cmd /c`, `powershell -c`, `npx`), a subshell, a quoted or
 * line-continued CLI word, a global option before `theme`, or a write to the binding file
 * hides what runs, so it is refused as COMPLEX instead of being guessed at.
 */
export function classifyThemeLine(source: string, opts: { assumeDirChanged?: boolean; auth?: boolean } = {}): ThemeLinePlan {
  const authOpts = { auth: opts.auth };
  if (typeof source !== "string" || !mentionsThemeCli(source, authOpts)) return { decision: "none" };
  // Shape checks read the line with here-document bodies blanked (stored text, never a command); the commands themselves are read
  // with every inert quoted string blanked too (`git commit -m "..."`, `node script.mjs --title "..."`), so a sentence is not a command.
  const text = maskHeredocBodies(source);
  const readable = maskInertText(source);
  const command = source.trim().slice(0, 200);
  const complex = (why: string): ThemeLinePlan => ({
    decision: "block",
    code: THEME_PUSH_CODES.COMPLEX,
    command,
    reason: `${THEME_PUSH_CODES.COMPLEX}: '${command}' names the theme CLI in a shape the push rules cannot read (${why}). Instead: run each theme command alone as one plain bash command - hrv theme <action> ... - with the bash tool's cwd set to the theme folder (no wrapper such as bash -c / cmd /c / powershell -c / npx, no ( ), $( ), { }, backtick, backslash-newline, quoted CLI word or global option before 'theme'); put prose that merely mentions the CLI in a quoted here-document (cat > file <<'EOF') or the write tool. ${ASK}`,
  });
  if (remoteWriteSnippet(text) !== null) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.REMOTE_OP,
      command,
      reason: `${THEME_PUSH_CODES.REMOTE_OP}: '${command}' writes to the shop outside the draft-theme sync (hrv api put/post/delete/patch sends the request as given, hrv rollback-last-push restores remote files without a draft check). A Leader worker may only sync its own bound draft Haravan theme (hrv theme push --only <files> / hrv theme dev). ${ASK}`,
    };
  }
  if (indirectionSnippet(text) !== null) {
    return complex("an alias, variable, eval or expansion hides which command runs");
  }
  if (COMPLEX_SHAPE_RE.test(text)) {
    return complex("subshell, grouping, backtick or line continuation");
  }
  if (writesBindingFile(maskHeredocBodies(source))) {
    return complex("the line may change .haravan-cli_local.json / .sapo-cli_local.json, which re-points the workspace at another theme");
  }
  if (escapeHidesCommand(text, authOpts)) {
    return complex("an escape, quote or empty expansion changes which command or flag the shell runs");
  }
  if (obscuredCliSnippet(text) !== null) {
    return complex("a quote, expansion, glob or escape in the CLI word, its command word or a flag hides what the shell runs");
  }
  let mentioningSegments = 0;
  for (const segment of topLevelSegments(readable)) {
    if (!mentionsThemeCli(segment, authOpts)) continue;
    mentioningSegments += 1;
    const first = segment.trim().split(/\s+/)[0] ?? "";
    if (cliOf(first) === null) return complex("the segment does not start with the CLI");
    if (parseThemeCommands(segment, authOpts).length === 0) return complex("no 'theme <action>' directly after the CLI word");
  }
  if (mentioningSegments === 0) return complex("the CLI word and 'theme' are not in the same command");
  const commands = parseThemeCommands(readable, authOpts).map((cmd) => ({
    ...cmd,
    dirChanged: cmd.dirChanged || opts.assumeDirChanged === true,
  }));
  if (commands.length === 0) return complex("no theme command could be read");
  return { decision: "commands", commands };
}

/**
 * Whether `token` runs a theme CLI when it stands in command position: the bare word (`hrv`,
 * `haravan`, `HRV`, `hrv.cmd`), or a path to the binary (an executable extension, the `hrv` or
 * `haravan-cli` name, or a `bin`, `npm` or `node_modules` folder on the way). A directory that is
 * merely named after the CLI (`/var/www/haravan`, `/haravan`, `E:/apps/Haravan`) is not.
 */
function isCliCommandToken(token: string): boolean {
  if (cliOf(token) === null) return false;
  if (!/[\\/]/.test(token)) return true;
  const base = path.win32.basename(path.posix.basename(token));
  return (
    /\.(?:cmd|exe|ps1|bat|js|mjs|cjs)$/i.test(base) ||
    /^(?:hrv|haravan-cli)$/i.test(base) ||
    /(?:^|[\\/])(?:bin|npm|node_modules)[\\/]/i.test(token)
  );
}

/** Words of one segment with their quotes intact, split on whitespace outside quotes. */
function shellWords(segment: string): string[] {
  return (quotedTokens(segment) ?? segment.trim().split(/\s+/).map((text) => ({ text, start: 0, bare: text }))).map((token) => token.text).filter((word) => word.length > 0);
}

const SSH_VALUE_FLAGS: Record<string, true> = Object.fromEntries("-o -i -p -l -F -J -L -R -D -b -c -m -E -S -w -W -B -O -Q -I -e".split(" ").map((flag) => [flag, true]));
/** Interpreters that run the text after `-c` / `/c` / `-Command` as a command line. */
const COMMAND_STRING_SHELLS: Record<string, true> = Object.fromEntries("bash sh zsh dash ksh cmd powershell pwsh".split(" ").map((name) => [name, true]));
const COMMAND_STRING_FLAG_RE = /^(?:-[a-z]*c|\/[ck]|-command)$/i;

/**
 * Whether the command a segment's words spell is the theme CLI: the command word is the CLI; or it
 * is a wrapper (`env`, `xargs`, `nohup`, `npx`, ...) handed the CLI word; or a shell (`bash -c`, `cmd /c`,
 * `powershell -Command`) or `ssh host` whose command text starts with the CLI; or it is a data
 * program whose flags the allow-list does not know (`rg --pre hrv x`) and a bare CLI word follows.
 */
function wordsRunCli(allWords: string[], depth: number): boolean {
  const words = allWords.slice();
  while (words.length > 0 && (/^[A-Za-z_]\w*=/.test(words[0] ?? "") || /^(?:&|\.|call)$/i.test(words[0] ?? ""))) words.shift();
  const first = foldAll(words[0] ?? "").trim();
  if (first.length === 0 || /\s/.test(first)) return false;
  if (isCliCommandToken(first)) return true;
  const base = path.win32.basename(path.posix.basename(first)).toLowerCase().replace(/\.(?:cmd|exe|ps1|bat)$/, "");
  const rest = words.slice(1);
  const payloadRuns = (payload: string[]): boolean => payload.length > 0 && depth < 4 && shellCommandHit(foldAll(payload.join(" ")), depth + 1);
  if (base === "ssh") {
    let i = 0;
    while (i < rest.length && (rest[i] ?? "").startsWith("-")) i += SSH_VALUE_FLAGS[rest[i] ?? ""] === true ? 2 : 1;
    return payloadRuns(rest.slice(i + 1));
  }
  if (COMMAND_STRING_SHELLS[base] === true) {
    const at = rest.findIndex((word) => COMMAND_STRING_FLAG_RE.test(word));
    return at >= 0 && payloadRuns(rest.slice(at + 1));
  }
  if (WRAPPER_SET[base] === true) {
    if (rest.some((word) => isCliCommandToken(foldAll(word).trim()))) return true;
    return depth < 4 && wordsRunCli(rest.filter((word) => !word.startsWith("-")), depth + 1);
  }
  if (hasProgram(DATA_PROGRAMS, base) || base === "gh") {
    return rest.some((word) => {
      const folded = foldAll(word).trim();
      return /^[\w.=-]+$/.test(folded) && isCliCommandToken(folded.split("=").pop() ?? "") && !/[\\/]/.test(folded);
    });
  }
  return false;
}

/**
 * Whether any top-level segment of the shell text `text` runs the theme CLI (see `wordsRunCli`).
 * The arguments of data-only segments are blanked first, then the text is read as typed and once
 * and twice folded (quotes, escapes and empty expansions evaluated), as `themeCliEvidence` does. A
 * text of one blank-free word (`CF|TOKEN|HRV|SAPO`) is a word, not a pipeline: its `|` is an alternation.
 */
function shellCommandHit(text: string, depth = 0): boolean {
  const masked = maskDataOnlyArguments(text);
  return [masked, ...foldViews(masked)].some((view) =>
    (/\s/.test(view.trim()) ? topLevelSegments(view) : [view]).some((segment) => {
      const words = shellWords(segment);
      return words.length > 0 && wordsRunCli(words, depth);
    }),
  );
}

/**
 * A statement that only prints, logs or stores its string (`print(...)`, `console.log(...)`,
 * `rows.append(...)`, `rows.insert(0, ...)`, `report['pushed'] = ["..."]`) and starts no process.
 */
function isInertSink(statement: string): boolean {
  if (SUBPROCESS_RE.test(statement)) return false;
  if (/^\s*(?:print|console\.\w+)\s*\(/.test(statement)) return true;
  if (/^\s*[\w.[\]"']+\.(?:append|push|insert|write|extend|add)\s*\(/.test(statement)) return true;
  // A container literal stored into a named field of a record (`report['pushed'] = ["..."]`) builds data; the statement is not a call.
  return /^\s*[\w.[\]"']+\[\s*["'][^"'\r\n]*["']\s*\]\s*=\s*[[({]/.test(statement);
}

/**
 * The non-empty string literals of one source line (`"..."` and `'...'`, with backslash escapes).
 * Text that is not a string is skipped so its quote characters do not open one: a `#` comment (at
 * the start of the line or after a blank) and a JS regex literal, which is a `/.../flags` after
 * `( , = : [ ! & | ? { } ;` or at the start of the line (`.replace(/^[ ']|[ ']$/g, '')`).
 */
function lineLiterals(line: string): string[] {
  const out: string[] = [];
  let previous = "";
  let i = 0;
  while (i < line.length) {
    const ch = line.charAt(i);
    if (ch === '"' || ch === "'") {
      let end = i + 1;
      while (end < line.length && line.charAt(end) !== ch) end += line.charAt(end) === "\\" ? 2 : 1;
      if (end < line.length) {
        if (end > i + 1) out.push(line.slice(i + 1, end));
        i = end + 1;
        previous = ch;
        continue;
      }
    } else if (ch === "#" && (i === 0 || /\s/.test(line.charAt(i - 1)))) {
      break;
    } else if (ch === "/" && (previous === "" || "(,=:[!&|?{};".includes(previous)) && !"/*".includes(line.charAt(i + 1) || "/")) {
      let end = i + 1;
      let inClass = false;
      while (end < line.length && (inClass || line.charAt(end) !== "/")) {
        const c = line.charAt(end);
        if (c === "\\") end += 1;
        else if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        end += 1;
      }
      if (end < line.length) {
        i = end + 1;
        previous = "/";
        continue;
      }
    }
    if (!/\s/.test(ch)) previous = ch;
    i += 1;
  }
  return out;
}

/**
 * The shell texts an eval cell hands to a process: every string literal alone, the literals of one
 * line joined by blanks (the argument-list form `["hrv", "l*"]`), triple-quoted and backtick
 * strings, and the body of an IPython `!cmd` / `%cmd` line. A string that a `print`, `console.log`,
 * `.append(` or similar statement only records or shows, in a statement that starts no process, is
 * not handed to one and is left out.
 */
function cellShellTexts(code: string): string[] {
  const texts: string[] = [];
  const blocks = /"""([\s\S]*?)"""|'''([\s\S]*?)'''|`((?:[^`\\]|\\[\s\S])*)`/g;
  for (const match of code.matchAll(blocks)) {
    const lineStart = code.lastIndexOf("\n", (match.index ?? 0) - 1) + 1;
    if (isInertSink(code.slice(lineStart, match.index ?? 0))) continue;
    texts.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  // The quotes inside a block belong to the shell text it holds, not to the cell: read the rest line by line.
  for (const line of code.replace(blocks, (block) => block.replace(/[^\n]/g, " ")).split(/\r?\n/)) {
    const shellLine = /^\s*[!%](.+)$/.exec(line);
    if (shellLine !== null) texts.push(shellLine[1] ?? "");
    if (isInertSink(line)) continue;
    const literals = lineLiterals(line);
    texts.push(...literals);
    // An element that holds blanks or shell operators stays one word, as it is in the argument list.
    if (literals.length > 1) texts.push(literals.map((text) => (/[\s|;&<>]/.test(text) && !text.includes("'") ? `'${text}'` : text)).join(" "));
  }
  return texts;
}

/**
 * An `eval` cell (Python or JS) reaches the theme CLI only by starting a process (`subprocess`,
 * `os.system`, `!cmd`, `Bun.$`, `$\``, `child_process`), where argument lists and working-directory
 * changes cannot be read back reliably. A worker runs theme commands through the bash tool only,
 * so an eval cell that starts a process and hands the CLI to it is refused - read actions included.
 * The CLI is handed over when a string of the cell (see `cellShellTexts`) holds `theme` after a CLI
 * word, a sign-in, a shop write or an alias, or runs the CLI in command position: its first word, or
 * after `ssh host`, `bash -c`, `cmd /c` or a wrapper. A CLI word that is only part of a path, a host
 * name, a colon-joined key, a regex alternation or prose (`/var/www/haravan/x`,
 * `x.myharavan.com`, `haravan:app:install`, `/CF|HRV|SAPO/`) runs nothing and passes, and so does
 * a cell that only reads a file, prints text or searches for these words.
 */
export function planEvalThemeCode(code: string): ThemeCommandPlan {
  if (typeof code !== "string" || !SUBPROCESS_RE.test(code)) return { decision: "allow" };
  // A blank-free string is one word (`CF|TOKEN|HRV|SAPO`): only its own command-position reading counts, not a pipe target.
  const namesCli = cellShellTexts(code).some((text) => (/\s/.test(text.trim()) && mentionsThemeCli(text)) || shellCommandHit(text));
  if (!namesCli) return { decision: "allow" };
  return {
    decision: "block",
    code: THEME_PUSH_CODES.VIA_EVAL,
    reason: `${THEME_PUSH_CODES.VIA_EVAL}: this eval cell runs the theme CLI (hrv/haravan/shopify ... theme). A Leader worker runs theme commands only through the bash tool, where the push rules can check them; use bash with its cwd set to the theme folder.`,
  };
}

/** Parsed `hrv theme info -j`; null when the output holds no theme object. */
export function parseThemeInfo(output: string): { themeId: string; role: string } | null {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(output.slice(start, end + 1)) as { theme_id?: unknown; role?: unknown };
    if (parsed.theme_id == null || typeof parsed.role !== "string") return null;
    return { themeId: String(parsed.theme_id).trim(), role: parsed.role.trim().toLowerCase() };
  } catch {
    return null;
  }
}

/** Parsed `shopify theme list --json`: the array of themes; null when the output holds none. */
export function parseShopifyThemeList(output: string): { id: string; role: string }[] | null {
  const trimmed = output.trim();
  const end = trimmed.lastIndexOf("]");
  if (end === -1) return null;
  // The CLI may print a notice (a version update, a login line) before the JSON.
  const starts = [...trimmed.matchAll(/^\[/gm)].map((match) => match.index ?? 0);
  for (const start of starts) {
    if (start > end) break;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    const themes: { id: string; role: string }[] = [];
    for (const item of parsed) {
      if (item === null || typeof item !== "object" || !("id" in item) || !("role" in item)) return null;
      const { id, role } = item;
      if ((typeof id !== "number" && typeof id !== "string") || typeof role !== "string") return null;
      themes.push({ id: String(id).trim(), role: role.trim().toLowerCase() });
    }
    return themes;
  }
  return null;
}

/** The refusal for a `verify-shopify-draft` plan whose `shopify theme list` answer did not clear it. */
export function shopifyDraftVerdict(
  cmd: ThemeCommand,
  plan: { themeId: string; store: string },
  themes: { id: string; role: string }[] | null,
  detail: string,
): { decision: "allow" } | { decision: "block"; code: string; reason: string } {
  const unverified = (seen: string): { decision: "block"; code: string; reason: string } => ({
    decision: "block",
    code: THEME_PUSH_CODES.PUSH_UNVERIFIED,
    reason: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: could not prove theme ${plan.themeId} of ${plan.store} is an unpublished theme before '${cmd.text}' (shopify theme list --id ${plan.themeId} --store ${plan.store} --json: ${seen}). ${ASK}`,
  });
  if (themes === null) return unverified(detail);
  const matches = themes.filter((theme) => theme.id === plan.themeId);
  if (matches.length !== 1) return unverified(`it reported ${matches.length} themes with that id`);
  const role = matches[0]?.role ?? "";
  if (role === "live" || role === "main") {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_LIVE,
      reason: `${THEME_PUSH_CODES.PUSH_LIVE}: theme ${plan.themeId} is the shop's LIVE theme (role ${role}), and '${cmd.text}' would change what customers see. ${ASK}`,
    };
  }
  if (role === "unpublished" || role === "development") return { decision: "allow" };
  return unverified(`its role is '${role}'`);
}

/** The refusal for a `verify-draft` plan whose `hrv theme info` answer did not clear it. */
export function draftVerdict(
  cmd: ThemeCommand,
  boundThemeId: string,
  info: { themeId: string; role: string } | null,
  detail: string,
): { decision: "allow" } | { decision: "block"; code: string; reason: string } {
  if (info === null || info.themeId !== boundThemeId) {
    const seen = info === null ? detail : `it reported theme ${info.themeId}`;
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_UNVERIFIED,
      reason: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: could not prove this workspace is logged in to its bound theme ${boundThemeId} before '${cmd.text}' (hrv theme info -j: ${seen}). ${ASK}`,
    };
  }
  if (info.role === "main" && cmd.action === "dev") {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_LIVE,
      reason: `${THEME_PUSH_CODES.PUSH_LIVE}: theme ${boundThemeId} is the shop's LIVE theme (role main), and '${cmd.text}' keeps writing local edits to it as they happen. Push the files you changed instead. ${ASK}`,
    };
  }
  return { decision: "allow" };
}

/** Parsed `sapo theme info --json`: the theme object the shop returned (`id`, `role`); null when the output holds none (not found, login error). */
export function parseSapoThemeInfo(output: string): { themeId: string; role: string } | null {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(output.slice(start, end + 1));
    if (parsed === null || typeof parsed !== "object" || !("id" in parsed) || parsed.id == null) return null;
    const role = "role" in parsed && typeof parsed.role === "string" ? parsed.role.trim().toLowerCase() : "";
    return { themeId: String(parsed.id).trim(), role };
  } catch {
    return null;
  }
}

/** The refusal for a `verify-sapo-bound` plan whose `sapo theme info --json` answer did not clear it. */
export function sapoBoundVerdict(
  cmd: ThemeCommand,
  boundThemeId: string,
  info: { themeId: string; role: string } | null,
  detail: string,
): { decision: "allow" } | { decision: "block"; code: string; reason: string } {
  if (info !== null && info.themeId === boundThemeId) {
    if (info.role === "main" && !cmd.flags.some((flag) => flag === "--yes" || flag === "-y")) {
      return {
        decision: "block",
        code: THEME_PUSH_CODES.PUSH_LIVE,
        reason: `${THEME_PUSH_CODES.PUSH_LIVE}: bound theme ${boundThemeId} is the shop's LIVE theme (role main), and without --yes sapo theme push stops at an interactive confirmation that a worker cannot answer. Add --yes (it skips only that question; the conflict check still runs and stops on a conflict): sapo theme push --only <glob> --yes. --force is not allowed.`,
      };
    }
    return { decision: "allow" };
  }
  const seen = info === null ? detail : `it reported theme ${info.themeId}`;
  return {
    decision: "block",
    code: THEME_PUSH_CODES.PUSH_UNVERIFIED,
    reason: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: could not prove the shop holds the bound theme ${boundThemeId} before '${cmd.text}' (sapo theme info --json: ${seen}). Run 'sapo theme info --json' alone in the theme folder and read its answer: if the login expired, run 'sapo login --oauth -s <store>' (one line), then 'sapo select <store>' if the theme is not the bound one, and retry.`,
  };
}

// ---------------------------------------------------------------------------------------------
// Solo Dev Local + 3 live-data safety belts (owner policy 2026-12-05)
//
// Every OMP/Orca/AGY session may run `hrv|haravan|sapo|shopify` freely - sign-in, fetch, pull, info,
// list, push, dev, chained or piped, after a `cd` - with no terminal registry, no probe and no
// per-command question. Only an actual theme-CLI command segment is read (the first word of a shell
// segment, or the payload of `bash -c` / `cmd /c` / `powershell -Command`); a CLI name inside the
// arguments, a string or a here-document of `orca`, `echo`, `gh`, `python`, `node` is text, not a command.
// Three belts remain, and they are the only thing this section refuses:
//   1. `hrv|haravan theme push` carries `--nodelete`.
//   2. A push that is not narrowed away from `config/settings_data.json` (no `--only`, or an `--only`
//      glob that reaches it) excludes it (`--ignore` / `-x`); `--only config/settings_data.json` is the
//      deliberate way to push it.
//   3. No `theme delete|rm`, no `--force`, no `--prune`, no `hrv|sapo logout`.
// The AGY hook (`src/agy-hooks/antifan-leader-guard-agy.mjs`) carries a self-contained twin of this
// reader; keep the two in step.
// ---------------------------------------------------------------------------------------------

export interface SoloDevCommand {
  cli: "hrv" | "shopify" | "sapo";
  /** The command is a theme command (`... theme <action>`, or a Sapo top-level shortcut such as `sapo push`). */
  isTheme: boolean;
  /** First positional word of the CLI, lower-cased (`theme`, `logout`, `push`, `whoiam`, ...); "" when none. */
  top: string;
  /** The theme action, lower-cased (`push`, `fetch`, `delete`, ...); "" when none. */
  action: string;
  /** Lower-cased words that start with `-`, after the CLI word. */
  flags: string[];
  /** Every word after the CLI word, quotes removed, redirections dropped. */
  args: string[];
  /** The words after the action word, for the file-selection reader. */
  rest: string[];
  /** `--help` / `-h` is present: the CLI prints usage and runs nothing. */
  help: boolean;
  /** Folder the command runs in after the `cd` / `Set-Location` words before it, or null when unknown. */
  cwd: string | null;
  /** The command from the CLI word on, for refusals and audit rows. */
  text: string;
}

export type SoloDevLinePlan =
  /** No theme CLI is run by this line. */
  | { decision: "none" }
  | { decision: "allow"; commands: SoloDevCommand[] }
  | { decision: "block"; code: string; reason: string; command: string };

const SOLO_SKIP_WORDS: Record<string, true> = Object.fromEntries(
  "call command exec nohup time env sudo npx bunx".split(" ").map((word) => [word, true]),
);
const SOLO_CD_WORDS: Record<string, true> = Object.fromEntries(
  "cd chdir set-location sl push-location pushd".split(" ").map((word) => [word, true]),
);
const SOLO_SHELL_WORDS: Record<string, true> = Object.fromEntries(
  "bash sh zsh dash ksh cmd powershell pwsh".split(" ").map((word) => [word, true]),
);
const SOLO_SHELL_COMMAND_FLAG_RE = /^(?:-[a-z]*c|\/[ck]|-command)$/i;
const SOLO_REDIRECT_RE = /^(?:\d*|&)(?:>>?|<)(.*)$/;
const SOLO_DELETE_ACTIONS: Record<string, true> = { delete: true, rm: true, remove: true };
/** Actions whose single-dash bundle `-f` means `--force`. */
const SOLO_FORCE_SHORT_ACTIONS: Record<string, true> = { push: true, delete: true, rm: true, remove: true, publish: true };
const SOLO_MAX_DEPTH = 3;

/** Shell words of `text` grouped by command: split on `;`, `&&`, `||`, `|`, `&` and line breaks outside quotes; quotes removed. */
function soloDevSegments(text: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let hasWord = false;
  let quote: string | null = null;
  const endWord = (): void => {
    if (hasWord) words.push(word);
    word = "";
    hasWord = false;
  };
  const endSegment = (): void => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && text.charAt(i + 1) === '"') {
        word += '"';
        i += 1;
      } else word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasWord = true;
    } else if (/\s/.test(ch) && ch !== "\n" && ch !== "\r") {
      endWord();
    } else if (ch === ";" || ch === "\n" || ch === "\r" || ch === "|") {
      endSegment();
    } else if (ch === "&") {
      // `2>&1` and `&>` are redirections, every other `&` ends a command.
      if (text.charAt(i - 1) === ">" || text.charAt(i + 1) === ">") {
        word += ch;
        hasWord = true;
      } else endSegment();
    } else {
      word += ch;
      hasWord = true;
    }
  }
  endSegment();
  return segments;
}

/** The words of one segment without redirections (`2>&1`, `> out`, `>/dev/null`, `< in`). */
function soloDevWithoutRedirects(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    const match = SOLO_REDIRECT_RE.exec(word);
    if (match === null) {
      out.push(word);
      continue;
    }
    if ((match[1] ?? "") === "") i += 1;
  }
  return out;
}

/** The folder a `cd` / `Set-Location` segment moves to, or null when it cannot be known statically. */
function soloDevCdTarget(words: string[], cwd: string | null): string | null {
  let i = 1;
  let target: string | undefined;
  while (i < words.length) {
    const word = words[i] ?? "";
    const lower = word.toLowerCase();
    if (lower === "/d" || lower === "-l" || lower === "-p") i += 1;
    else if (lower === "-path" || lower === "-literalpath") {
      target = words[i + 1];
      break;
    } else if (word.startsWith("-") && word.length > 1) i += 1;
    else {
      target = word;
      break;
    }
  }
  if (target === undefined || target.length === 0 || /[$%~`]/.test(target) || target === "-") return null;
  if (path.win32.isAbsolute(target) || path.posix.isAbsolute(target)) return path.resolve(target);
  return cwd === null ? null : path.resolve(cwd, target);
}

/** The CLI word of a command position: the bare word, a path to its binary, never a folder named after it. */
function soloDevCliOf(token: string): "hrv" | "shopify" | "sapo" | null {
  const cli = cliOf(token);
  if (cli === null || cli === "bizweb" || !isCliToken(token)) return null;
  return cli;
}

function soloDevTrim(word: string): string {
  return word.replace(/[)}]+$/, "");
}

function soloDevCommandFrom(cli: "hrv" | "shopify" | "sapo", head: string, args: string[], cwd: string | null): SoloDevCommand {
  const flags = args.filter((word) => word.length > 1 && word.startsWith("-")).map((word) => soloDevTrim(word).toLowerCase());
  const positional = (word: string): boolean => !word.startsWith("-");
  let top = "";
  let action = "";
  let actionIndex = -1;
  let isTheme = false;
  let themeAt = -1;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i] ?? "";
    if (word.toLowerCase() === "theme") {
      themeAt = i;
      break;
    }
    // Only global options (and their values) may stand between the CLI word and `theme`.
    if (positional(word) && !/^\d+$/.test(word) && !(i > 0 && (args[i - 1] ?? "").startsWith("-"))) break;
  }
  if (themeAt >= 0) {
    top = "theme";
    isTheme = true;
    for (let i = themeAt + 1; i < args.length; i += 1) {
      const word = args[i] ?? "";
      if (positional(word)) {
        action = soloDevTrim(word).toLowerCase();
        actionIndex = i;
        break;
      }
    }
  } else {
    const at = args.findIndex(positional);
    if (at >= 0) {
      top = soloDevTrim(args[at] ?? "").toLowerCase();
      actionIndex = at;
      if (cli === "sapo") {
        action = top === "pull" ? "fetch" : top;
        isTheme = top === "push" || top === "fetch" || top === "pull" || top === "dev";
      }
    }
  }
  return {
    cli,
    isTheme,
    top,
    action,
    flags,
    args,
    rest: actionIndex >= 0 ? args.slice(actionIndex + 1) : [],
    help: flags.some((flag) => flag === "--help" || flag === "-h"),
    cwd,
    text: [head, ...args].join(" ").slice(0, 300),
  };
}

function soloDevCollect(source: string, startCwd: string | null, depth: number, found: SoloDevCommand[]): void {
  let cwd = startCwd;
  for (const raw of soloDevSegments(maskHeredocBodies(source))) {
    const words = soloDevWithoutRedirects(raw);
    let i = 0;
    for (; i < words.length; i += 1) {
      const word = (words[i] ?? "").replace(/^[({]+/, "");
      if (word.length === 0 || /^[A-Za-z_]\w*=/.test(word) || /^\$env:\w+=/i.test(word) || SOLO_SKIP_WORDS[word.toLowerCase()] === true) continue;
      break;
    }
    const head = (words[i] ?? "").replace(/^[({]+/, "");
    if (head.length === 0) continue;
    const base = path.win32.basename(path.posix.basename(head)).toLowerCase().replace(/\.(?:cmd|exe|ps1|bat)$/, "");
    if (SOLO_CD_WORDS[base] === true) {
      cwd = soloDevCdTarget(words.slice(i), cwd);
      continue;
    }
    const cli = soloDevCliOf(head);
    if (cli !== null) {
      found.push(soloDevCommandFrom(cli, head, words.slice(i + 1), cwd));
      continue;
    }
    if (SOLO_SHELL_WORDS[base] === true && depth < SOLO_MAX_DEPTH) {
      const rest = words.slice(i + 1);
      const at = rest.findIndex((word) => SOLO_SHELL_COMMAND_FLAG_RE.test(word));
      if (at >= 0) soloDevCollect(rest.slice(at + 1).join(" "), cwd, depth + 1, found);
    }
  }
}

/** Every theme-CLI command that a shell line runs, in order, each with the folder it runs in. */
export function parseSoloDevCommands(source: string, cwd: string | null = null): SoloDevCommand[] {
  if (typeof source !== "string" || source.length === 0) return [];
  const found: SoloDevCommand[] = [];
  soloDevCollect(source, cwd, 0, found);
  return found;
}

/** The settings-data keys a CLI treats as one file: Sapo themes keep it under `config/` or `configs/`. */
function soloDevSettingsKeys(cli: "hrv" | "shopify" | "sapo"): string[] {
  return cli === "sapo" ? [SETTINGS_DATA_KEY, "configs/settings_data.json"] : [SETTINGS_DATA_KEY];
}

function soloDevSelection(cmd: SoloDevCommand, actionWord: "push" | "fetch"): { named: string[]; ignore: string[] } {
  // Only `hrv theme push` takes its files as a positional list; Sapo and Shopify name them with --only alone.
  return parseSettingsFileSelection(`${actionWord} ${cmd.rest.join(" ")}`, actionWord, cmd.cli === "hrv" ? "hrv" : "sapo");
}

function soloDevIgnores(ignore: string[], key: string): boolean {
  return ignore.some((pattern) => pattern === key || globMatch(pattern, key) === true);
}

/** Whether an `--only` pattern may reach `key`. A bare `*` is read as "everything": the CLIs differ on whether it crosses `/`. */
function soloDevReaches(pattern: string, key: string): boolean {
  return pattern === "*" || globMatch(pattern, key) !== false;
}

/** True when a push sends the settings file at all: named exactly, reached by a glob, or selected by no `--only`. */
export function soloDevPushTargetsSettingsData(cmd: SoloDevCommand): boolean {
  if (cmd.action !== "push" || cmd.help) return false;
  const { named, ignore } = soloDevSelection(cmd, "push");
  return soloDevSettingsKeys(cmd.cli).some(
    (key) => !soloDevIgnores(ignore, key) && (named.length === 0 || named.some((pattern) => pattern === key || soloDevReaches(pattern, key))),
  );
}

/** True when a push would send the settings file without naming it: no `--only`, or an `--only` glob that reaches it, and no `--ignore` of it. */
export function soloDevPushSendsSettingsUnnamed(cmd: SoloDevCommand): boolean {
  if (cmd.action !== "push" || cmd.help) return false;
  const { named, ignore } = soloDevSelection(cmd, "push");
  return soloDevSettingsKeys(cmd.cli).some(
    (key) => !soloDevIgnores(ignore, key) && (named.length === 0 || named.some((pattern) => pattern !== key && soloDevReaches(pattern, key))),
  );
}

/** True when a fetch/pull refreshes `config/settings_data.json` (no `--only`, or an `--only` that names or reaches it). */
export function soloDevFetchTargetsSettingsData(cmd: SoloDevCommand): boolean {
  if (cmd.cli === "shopify" || cmd.action !== "fetch" || cmd.help) return false;
  if (cmd.cli === "sapo") return true;
  const { named, ignore } = soloDevSelection(cmd, "fetch");
  if (soloDevIgnores(ignore, SETTINGS_DATA_KEY)) return false;
  return named.length === 0 || named.some((pattern) => pattern === SETTINGS_DATA_KEY || globMatch(pattern, SETTINGS_DATA_KEY) === true);
}

function soloDevBlock(cmd: SoloDevCommand, code: string, why: string): { code: string; reason: string } {
  return { code, reason: `${code}: '${cmd.text}' ${why}` };
}

/** The belt a command crosses, or null. A `--help` call prints usage and crosses none. */
export function soloDevCommandRefusal(cmd: SoloDevCommand): { code: string; reason: string } | null {
  if (cmd.help) return null;
  const destructive = THEME_PUSH_CODES.DESTRUCTIVE;
  if (cmd.top === "logout" && (cmd.cli === "hrv" || cmd.cli === "sapo")) {
    return soloDevBlock(cmd, destructive, `signs the shared ${cmd.cli === "hrv" ? "Haravan" : "Sapo"} login out for every project on this machine. Do not run logout; ask the owner if it is really needed.`);
  }
  if (cmd.isTheme && SOLO_DELETE_ACTIONS[cmd.action] === true) {
    return soloDevBlock(cmd, destructive, `deletes a theme on the shop. Do not run theme ${cmd.action}; the owner deletes themes in the admin.`);
  }
  const forceScoped = cmd.cli !== "shopify" || cmd.isTheme;
  if (forceScoped) {
    const long = cmd.flags.find((flag) => flag === "--force" || flag.startsWith("--force=") || flag === "--prune" || flag.startsWith("--prune="));
    const short =
      long === undefined && (SOLO_FORCE_SHORT_ACTIONS[cmd.action] === true || cmd.top === "refresh-all")
        ? cmd.flags.find((flag) => isShortBundleWith(flag, "f"))
        : undefined;
    const used = long ?? short;
    if (used !== undefined) {
      return soloDevBlock(
        cmd,
        destructive,
        `uses ${used.startsWith("--prune") ? "--prune, which deletes local files missing on the shop" : "--force, which overwrites changes made on the shop"}. Remove the flag and run it again.`,
      );
    }
  }
  if (cmd.cli === "hrv" && cmd.isTheme && cmd.action === "push" && !hasNodeleteFlag(cmd.flags)) {
    return soloDevBlock(
      cmd,
      THEME_PUSH_CODES.PUSH_NODELETE,
      "has no --nodelete, so hrv would delete every shop file this folder does not hold (apps' snippets and assets included). Add --nodelete.",
    );
  }
  if (cmd.isTheme && cmd.action === "push" && soloDevPushSendsSettingsUnnamed(cmd)) {
    return soloDevBlock(
      cmd,
      THEME_PUSH_CODES.PUSH_SETTINGS_DATA,
      `would also push ${SETTINGS_DATA_KEY}, which the shop admin rewrites whenever the merchant saves. Add --ignore ${SETTINGS_DATA_KEY} (or -x), name the files with --only, or fetch it first (hrv theme fetch <themeId> --only ${SETTINGS_DATA_KEY}) and push --only ${SETTINGS_DATA_KEY} --nodelete.`,
    );
  }
  return null;
}

/**
 * Reads one shell line under the Solo Dev policy. Pure and synchronous: no probe, no registry, no
 * environment. `none` when the line runs no theme CLI; `block` names the first belt a command crosses.
 */
export function planSoloDevThemeLine(source: string, opts: { cwd?: string | null } = {}): SoloDevLinePlan {
  const commands = parseSoloDevCommands(source, opts.cwd ?? null);
  if (commands.length === 0) return { decision: "none" };
  for (const cmd of commands) {
    const refusal = soloDevCommandRefusal(cmd);
    if (refusal !== null) return { decision: "block", code: refusal.code, reason: refusal.reason, command: cmd.text };
  }
  return { decision: "allow", commands };
}
