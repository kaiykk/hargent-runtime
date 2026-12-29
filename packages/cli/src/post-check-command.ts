/**
 * A conservative subset of the public post-check shell grammar. No execution,
 * expansion, environment overrides, redirection or arbitrary command chains.
 * Unknown syntax costs a fresh required check. A runner still needs a complete
 * host verdict and real passing tests to preserve the earlier verification.
 */
const inspections: Record<string, RegExp> = {
  pwd: /^-[LP]$/,
  ls: /^(?:-[aAbCdFgGhHiklLnNopqrRsStTuUvx1]+|--all|--long|--color=never|--)$/,
  wc: /^(?:-[lwcm]|--lines|--words|--bytes|--chars|--)$/,
  cat: /^(?:-[nb]|--)$/,
  head: /^(?:-[nc]\d*|-\d+|--(?:lines|bytes)=\d+|-q|--quiet|--)$/,
  tail: /^(?:-[nc]\d*|-\d+|--(?:lines|bytes)=\d+|-q|--quiet|--)$/,
  "git status": /^(?:-[sbz]+|--short|--branch|--porcelain(?:=v[12])?|-u(?:no|normal|all)?|--untracked-files(?:=(?:no|normal|all))?|--ignored|--long|--renames|--no-renames|--)$/,
  "git diff": /^(?:--(?:stat|shortstat|numstat|dirstat|summary|compact-summary|name-only|name-status|cached|staged|patch|unified|no-color|color|color=never|color=always|color=auto|no-ext-diff|no-textconv|quiet|exit-code|check|ignore-all-space|ignore-space-change)|-[puwb]|-U\d+|--unified=\d+|--)$/,
  "git rev-parse": /^(?:--short|--abbrev-ref|--show-toplevel|--count|--verify|--git-dir|--is-inside-work-tree)$/,
  "git branch": /^(?:--show-current|-a|--all|-r|--remotes|-l|--list|-v|-vv|--verbose)$/,
  "git ls-files": /^(?:-m|--modified|-o|--others|-c|--cached|--exclude-standard|-z|--)$/,
};
const logFlags = /^(?:--oneline|--stat|--shortstat|--numstat|--name-only|--name-status|--patch|-p|--no-patch|--decorate|--no-decorate|--graph|--all|--abbrev-commit|--no-abbrev-commit|--reverse|--first-parent|--no-merges|-n?\d+|--max-count=\d+|--pretty=.*|--format=.*|-U\d+|--unified=\d+|--)$/;
inspections["git show"] = inspections["git log"] = logFlags;

const runner = /^(?:(?:[\w./+-]+\/)?(?:pytest|py\.test|jest|vitest|unittest|runtests\.py|python(?:\d+(?:\.\d+)?)?(?: -[IBu])* (?:-m (?:pytest|unittest)|(?:[\w./+-]+\/)?(?:runtests\.py|manage\.py test))|node --test|(?:npm|pnpm|yarn|bun)(?: run)? test|(?:go|cargo|make) test|(?:npx|pnpm|yarn) (?:jest|vitest)))(?: |$)/;

export function postCheckCommand(command: string): "inspection" | "test" | undefined {
  const text = command.trim().replace(/^cd +(?!-)[\w./@+-]+ *&& */, "");
  if (!/^[\w./@+=:, -]+$/.test(text)) return;
  const words = text.split(/ +/);
  if (runner.test(words.join(" "))) return "test";
  let name = words.shift()!;
  if (name === "git") {
    while (words[0] === "--no-pager" || words[0] === "-C") {
      if (words.shift() === "-C" && !words.shift()) return;
    }
    name += " " + words.shift();
  }
  if (!Object.hasOwn(inspections, name)) return;
  const flags = inspections[name]!;
  let files = 0;
  for (let i = 0; i < words.length; i++) {
    const arg = words[i]!;
    if ((name === "head" || name === "tail") && (arg === "-n" || arg === "-c") ||
        flags === logFlags && (arg === "-n" || arg === "--max-count")) {
      if (!/^\d+$/.test(words[++i] ?? "")) return;
    } else if (arg.startsWith("-")) {
      if (!flags.test(arg)) return;
    } else if (name === "pwd" || name === "git branch") return;
    else files++;
  }
  if (!files && ["cat", "head", "tail"].includes(name)) return;
  return "inspection";
}
