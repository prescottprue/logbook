// Pure decision logic for the merge gate. No network, no GitHub client: the
// runner (run.mjs) fetches everything and passes plain objects in, so every
// rule here is unit-tested in decide.test.mjs.

/** Convert a small glob (`**`, `*`, `?`) to an anchored RegExp. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` matches zero or more directories; a trailing `**` matches all.
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(path, globs) {
  return globs.some((g) => globToRegExp(g).test(path));
}

/** Lines of a comment/review body with a leading proxy attribution skipped. */
function bodyLines(body) {
  const lines = (body ?? "").replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (
    i < lines.length &&
    (lines[i].trim() === "" || /^>\s*Opened by\b/i.test(lines[i].trim()))
  ) {
    i++;
  }
  return lines.slice(i);
}

/**
 * Parse a Factory verdict post. Returns null when the body is not a verdict.
 * Line 1: `## Verdict: approve|request changes`; next non-empty line:
 * `Reviewed head: <sha>`.
 */
export function parseVerdict(body) {
  const lines = bodyLines(body);
  const first = lines[0]?.trim() ?? "";
  const m = first.match(/^(?:#+\s*)?\**Verdict:?\**:?\s*(.+?)\s*$/i);
  if (!m) return null;
  const word = m[1].replace(/\*/g, "").trim().toLowerCase();
  let verdict;
  if (word.startsWith("approve")) verdict = "approve";
  else if (word.startsWith("request changes")) verdict = "request-changes";
  else return null;

  let head = null;
  for (const line of lines.slice(1, 6)) {
    const h = line.match(/Reviewed head:\s*`?([0-9a-f]{7,40})`?/i);
    if (h) {
      head = h[1].toLowerCase();
      break;
    }
  }

  return { verdict, head, needsDecision: needsDecisionItems(lines) };
}

/** Items under a `Needs a decision` heading, until the next heading/details. */
function needsDecisionItems(lines) {
  const start = lines.findIndex((l) =>
    /^(?:#+\s*|\*\*)Needs a decision/i.test(l.trim()),
  );
  if (start === -1) return [];
  const items = [];
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim();
    if (/^(#+\s|<details|<sub>|\*\*[^*]+\*\*\s*$)/i.test(line)) break;
    if (line === "") continue;
    const text = line.replace(/^[-*\d.)\s]+/, "").trim();
    if (text && !/^(none|n\/a)\.?$/i.test(text)) items.push(text);
  }
  return items;
}

/**
 * Newest verdict posted by a reviewer login, across issue comments and PR
 * reviews. Dismissed reviews never count.
 */
export function latestVerdict({ comments, reviews, reviewerLogins }) {
  const posts = [
    ...comments.map((c) => ({
      login: c.user?.login,
      at: c.updated_at ?? c.created_at,
      body: c.body,
    })),
    ...reviews
      .filter((r) => r.state !== "DISMISSED")
      .map((r) => ({
        login: r.user?.login,
        at: r.submitted_at,
        body: r.body,
      })),
  ]
    .filter((p) => reviewerLogins.includes(p.login))
    .map((p) => ({ ...p, parsed: parseVerdict(p.body) }))
    .filter((p) => p.parsed)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return posts[0]?.parsed ?? null;
}

export function changeSize(files, sizeExclude) {
  const counted = files.filter((f) => !matchesAny(f.filename, sizeExclude));
  return {
    lines: counted.reduce(
      (n, f) => n + (f.additions ?? 0) + (f.deletions ?? 0),
      0,
    ),
    files: counted.length,
  };
}

/** Sensitive-path groups touched, as `{ group: [paths] }`. */
export function sensitiveHits(files, sensitivePaths) {
  const hits = {};
  for (const f of files) {
    const paths = [f.filename, f.previous_filename].filter(Boolean);
    for (const [group, globs] of Object.entries(sensitivePaths)) {
      if (paths.some((p) => matchesAny(p, globs))) {
        hits[group] ??= [];
        hits[group].push(f.filename);
      }
    }
  }
  return hits;
}

/** Added migration lines that match a destructive-SQL pattern. */
export function destructiveSqlHits(files, migrationPaths, patterns) {
  const res = patterns.map((p) => new RegExp(p, "i"));
  const hits = [];
  for (const f of files) {
    if (!matchesAny(f.filename, migrationPaths)) continue;
    for (const line of (f.patch ?? "").split("\n")) {
      if (!line.startsWith("+") || line.startsWith("+++")) continue;
      const sql = line.slice(1).trim();
      if (res.some((r) => r.test(sql))) {
        hits.push(`${f.filename}: ${sql.slice(0, 120)}`);
      }
    }
  }
  return hits;
}

/** Whether a human approver approved exactly this head. */
export function humanApproval({ reviews, humanApprovers, headSha }) {
  const latestByUser = new Map();
  for (const r of reviews) {
    const login = r.user?.login;
    if (!humanApprovers.includes(login)) continue;
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) {
      continue;
    }
    const prev = latestByUser.get(login);
    if (!prev || String(r.submitted_at) > String(prev.submitted_at)) {
      latestByUser.set(login, r);
    }
  }
  for (const [login, r] of latestByUser) {
    if (r.state === "APPROVED" && r.commit_id === headSha) return login;
  }
  return null;
}

/**
 * Decide what the gate does for one PR.
 *
 * Returns `{ outcome, reasons, summary }` where outcome is one of:
 * - `skip`     not a Factory PR; humans merge it as before
 * - `pending`  waiting on a Factory verdict for the current head
 * - `block`    requested changes or a do-not-merge label
 * - `escalate` needs a human approval of the current head
 * - `pass`     safe to automerge
 */
export function decide({ pr, files, comments, reviews, config, mergedToday }) {
  const headSha = pr.head.sha.toLowerCase();
  const labels = (pr.labels ?? []).map((l) =>
    typeof l === "string" ? l : l.name,
  );

  const isFactory =
    config.factoryAuthors.includes(pr.user?.login) &&
    pr.head.repo?.full_name === pr.base.repo?.full_name;
  if (!isFactory) {
    return {
      outcome: "skip",
      reasons: [],
      summary: "Not a Factory PR; merge by hand.",
    };
  }

  const blockers = labels.filter((l) => config.blockLabels.includes(l));
  if (blockers.length) {
    return {
      outcome: "block",
      reasons: blockers.map((l) => `Label \`${l}\` is set.`),
      summary: `Blocked by label ${blockers.join(", ")}.`,
    };
  }

  const verdict = latestVerdict({
    comments,
    reviews,
    reviewerLogins: config.reviewerLogins,
  });
  const short = headSha.slice(0, 7);
  if (!verdict) {
    return {
      outcome: "pending",
      reasons: [],
      summary: "Waiting for the Factory review.",
    };
  }
  if (!verdict.head || !headSha.startsWith(verdict.head)) {
    return {
      outcome: "pending",
      reasons: [],
      summary: `Waiting for the Factory to review ${short}.`,
    };
  }
  if (verdict.verdict === "request-changes") {
    return {
      outcome: "block",
      reasons: ["The Factory review requested changes."],
      summary: "Factory requested changes.",
    };
  }

  const reasons = [];
  if (labels.includes(config.escalateLabel)) {
    reasons.push(`Label \`${config.escalateLabel}\` is set.`);
  }
  for (const item of verdict.needsDecision) {
    reasons.push(`Reviewer needs a decision: ${item}`);
  }
  const size = changeSize(files, config.sizeExclude);
  if (size.lines > config.maxChangedLines) {
    reasons.push(
      `Large change: ${size.lines} non-test lines (limit ${config.maxChangedLines}).`,
    );
  }
  if (size.files > config.maxChangedFiles) {
    reasons.push(
      `Large change: ${size.files} non-test files (limit ${config.maxChangedFiles}).`,
    );
  }
  for (const [group, paths] of Object.entries(
    sensitiveHits(files, config.sensitivePaths),
  )) {
    const shown = paths
      .slice(0, 5)
      .map((p) => `\`${p}\``)
      .join(", ");
    const more = paths.length > 5 ? ` and ${paths.length - 5} more` : "";
    reasons.push(`Touches ${group}: ${shown}${more}.`);
  }
  for (const hit of destructiveSqlHits(
    files,
    config.migrationPaths,
    config.destructiveSql,
  )) {
    reasons.push(`Destructive SQL: \`${hit}\``);
  }
  if (mergedToday === null || mergedToday === undefined) {
    // Fail closed: if today's merges can't be counted, the limit can't be
    // verified, so a person decides.
    reasons.push(
      "Could not verify the daily automerge limit (merge count unavailable).",
    );
  } else if (mergedToday >= config.maxAutomergesPerDay) {
    reasons.push(
      `Daily automerge limit reached (${mergedToday}/${config.maxAutomergesPerDay}).`,
    );
  }

  if (reasons.length) {
    const approver = humanApproval({
      reviews,
      humanApprovers: config.humanApprovers,
      headSha,
    });
    if (approver) {
      return {
        outcome: "pass",
        reasons,
        approvedBy: approver,
        summary: `Approved by ${approver} at ${short}.`,
      };
    }
    return {
      outcome: "escalate",
      reasons,
      summary: `Needs a human: ${reasons.length} reason${reasons.length === 1 ? "" : "s"}.`,
    };
  }

  return {
    outcome: "pass",
    reasons: [],
    summary: `Factory approved ${short}; no escalation rules fired.`,
  };
}

const LIVE_STATUS = {
  skip: "success",
  pass: "success",
  pending: "pending",
  block: "failure",
  escalate: "failure",
};

/**
 * Turn a decision into side effects. Order matters to the runner: disable
 * auto-merge first, then publish the status, then enable auto-merge.
 *
 * - Non-Factory PRs (`skip`) are never touched beyond a passing status.
 * - Shadow mode (`enabled` false) is the kill switch: it disarms any
 *   auto-merge already on a Factory PR, and only then reports success.
 * - Live mode disarms auto-merge on anything but `pass`, and arms it on
 *   `pass` only with a merge token (GITHUB_TOKEN merges skip deploy.yml).
 */
export function planActions({
  outcome,
  summary,
  enabled,
  autoMergeOn,
  hasMergeToken,
}) {
  if (outcome === "skip") {
    return {
      disableAutoMerge: false,
      enableAutoMerge: false,
      status: { state: "success", description: summary },
    };
  }
  if (!enabled) {
    return {
      disableAutoMerge: autoMergeOn,
      enableAutoMerge: false,
      status: { state: "success", description: `[shadow] ${summary}` },
    };
  }
  if (outcome === "pass" && !autoMergeOn && !hasMergeToken) {
    return {
      disableAutoMerge: false,
      enableAutoMerge: false,
      status: {
        state: "failure",
        description:
          "MERGE_GATE_TOKEN secret is missing; cannot enable auto-merge.",
      },
    };
  }
  return {
    disableAutoMerge: autoMergeOn && outcome !== "pass",
    enableAutoMerge: outcome === "pass" && !autoMergeOn,
    status: { state: LIVE_STATUS[outcome], description: summary },
  };
}
