import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  decide,
  globToRegExp,
  humanApproval,
  parseVerdict,
  planActions,
} from "./decide.mjs";

const config = JSON.parse(
  readFileSync(resolve(__dirname, "../../.github/merge-gate.json"), "utf8"),
);

const HEAD = "8fe0dab114cf35115d3f8032897b826cc1a7eafa";
const BOT = "mastra-platform[bot]";
const repo = { full_name: "prescottprue/logbook" };

function pr(overrides = {}) {
  return {
    user: { login: BOT },
    head: { sha: HEAD, repo },
    base: { repo },
    labels: [],
    ...overrides,
  };
}

// Verbatim shape of the PR #101 verdict comment.
const approveBody = `## Verdict: approve
Reviewed head: ${HEAD}
> ⚠️ **Factory misconfiguration:** the review token is the PR author, so GitHub cannot record this verdict as a review.

Scoped, authenticated edits preserve existing logs and receipts.

No findings.

<details>
<summary>Review notes</summary>

- **Tests:** passed.
- **Why approve:** strongest risks checked.

</details>`;

const verdictComment = (body, at = "2026-12-10T10:00:00Z", login = BOT) => ({
  user: { login },
  created_at: at,
  body,
});

const file = (filename, additions = 10, extra = {}) => ({
  filename,
  additions,
  deletions: 0,
  ...extra,
});

const pr101Files = [
  file("app/models/log-form.server.test.ts", 214),
  file("app/models/log-form.server.ts", 103),
  file("app/models/log-update.server.test.ts", 191),
  file("app/models/log.server.ts", 48),
  file("app/routes/_authed.vehicles.$vehicleId.logs.$logId.tsx", 17),
  file("app/routes/_authed.vehicles.$vehicleId.logs.$logId_.edit.tsx", 198),
  file("e2e/smoke.spec.ts", 124),
];

function run(input) {
  return decide({
    pr: pr(),
    files: pr101Files,
    comments: [verdictComment(approveBody)],
    reviews: [],
    config,
    mergedToday: 0,
    ...input,
  });
}

describe("globToRegExp", () => {
  it("matches ** across directories and * within one", () => {
    expect(
      globToRegExp("app/db/migrations/**").test("app/db/migrations/0001.sql"),
    ).toBe(true);
    expect(globToRegExp("**/*.test.ts").test("app/models/x.test.ts")).toBe(
      true,
    );
    expect(globToRegExp("**/*.test.ts").test("x.test.ts")).toBe(true);
    expect(globToRegExp("e2e/**").test("e2e/smoke.spec.ts")).toBe(true);
    expect(globToRegExp("server.ts").test("app/server.ts")).toBe(false);
    expect(globToRegExp(".github/**").test(".github/workflows/ci.yml")).toBe(
      true,
    );
  });
});

describe("parseVerdict", () => {
  it("reads the PR #101 verdict", () => {
    expect(parseVerdict(approveBody)).toEqual({
      verdict: "approve",
      head: HEAD,
      needsDecision: [],
    });
  });

  it("skips a proxy attribution line and reads request changes", () => {
    const v = parseVerdict(
      `> Opened by @someone\n\n## Verdict: request changes\n\nReviewed head: ${HEAD}`,
    );
    expect(v?.verdict).toBe("request-changes");
    expect(v?.head).toBe(HEAD);
  });

  it("ignores a verdict quoted later in a body", () => {
    expect(
      parseVerdict("## Factory test report\n\n## Verdict: approve"),
    ).toBeNull();
  });

  it("collects Needs a decision items", () => {
    const body = `## Verdict: approve\nReviewed head: ${HEAD}\n\nSafe.\n\n### Needs a decision\n\n- Should crew members edit logs older than a year? Assumed yes.\n\n<details>\n<summary>Review notes</summary>\n</details>`;
    expect(parseVerdict(body)?.needsDecision).toEqual([
      "Should crew members edit logs older than a year? Assumed yes.",
    ]);
  });
});

describe("decide", () => {
  it("passes PR #101 as-is (366 non-test lines, no sensitive paths)", () => {
    const r = run();
    expect(r.outcome).toBe("pass");
    expect(r.reasons).toEqual([]);
  });

  it("skips non-Factory PRs", () => {
    expect(run({ pr: pr({ user: { login: "renovate[bot]" } }) }).outcome).toBe(
      "skip",
    );
    expect(
      run({
        pr: pr({ head: { sha: HEAD, repo: { full_name: "fork/logbook" } } }),
      }).outcome,
    ).toBe("skip");
  });

  it("waits when there is no verdict or it is for an older head", () => {
    expect(run({ comments: [] }).outcome).toBe("pending");
    const stale = approveBody.replace(HEAD, "a".repeat(40));
    expect(run({ comments: [verdictComment(stale)] }).outcome).toBe("pending");
  });

  it("ignores verdicts from accounts that are not the reviewer", () => {
    expect(
      run({ comments: [verdictComment(approveBody, undefined, "mallory")] })
        .outcome,
    ).toBe("pending");
  });

  it("uses the newest verdict", () => {
    const rc = `## Verdict: request changes\nReviewed head: ${HEAD}`;
    expect(
      run({
        comments: [
          verdictComment(approveBody, "2026-12-10T10:00:00Z"),
          verdictComment(rc, "2026-12-10T11:00:00Z"),
        ],
      }).outcome,
    ).toBe("block");
  });

  it("blocks on do-not-merge", () => {
    expect(
      run({ pr: pr({ labels: [{ name: "do-not-merge" }] }) }).outcome,
    ).toBe("block");
  });

  it("escalates on size", () => {
    const r = run({ files: [file("app/models/big.server.ts", 401)] });
    expect(r.outcome).toBe("escalate");
    expect(r.reasons[0]).toMatch(/401 non-test lines/);
  });

  it("escalates on too many files", () => {
    const files = Array.from({ length: 16 }, (_, i) =>
      file(`app/lib/f${i}.ts`, 1),
    );
    expect(run({ files }).outcome).toBe("escalate");
  });

  it("escalates sensitive paths and flags destructive SQL", () => {
    const r = run({
      files: [
        file("app/db/migrations/0042_drop.sql", 2, {
          patch:
            "@@ -0,0 +1,2 @@\n+ALTER TABLE logs DROP COLUMN notes;\n+CREATE INDEX x ON logs (id);",
        }),
      ],
    });
    expect(r.outcome).toBe("escalate");
    expect(r.reasons.some((x) => x.startsWith("Touches database"))).toBe(true);
    expect(r.reasons.some((x) => x.includes("DROP COLUMN"))).toBe(true);
  });

  it("escalates on the needs-human label and Needs a decision", () => {
    expect(run({ pr: pr({ labels: [{ name: "needs-human" }] }) }).outcome).toBe(
      "escalate",
    );
    const body = `${approveBody}\n\n### Needs a decision\n\n- Pick a default.`;
    expect(run({ comments: [verdictComment(body)] }).outcome).toBe("escalate");
  });

  it("escalates past the daily limit", () => {
    expect(run({ mergedToday: 3 }).outcome).toBe("escalate");
  });

  it("fails closed when today's merge count is unavailable", () => {
    const r = run({ mergedToday: null });
    expect(r.outcome).toBe("escalate");
    expect(r.reasons[0]).toMatch(/Could not verify the daily automerge limit/);
  });

  it("revokes a pass when the approving verdict is deleted or edited", () => {
    // Deleted: only an older-head approval remains.
    const old = approveBody.replace(HEAD, "c".repeat(40));
    expect(run({ comments: [verdictComment(old)] }).outcome).toBe("pending");
    // Edited in place to request changes.
    const edited = {
      ...verdictComment(approveBody.replace("approve", "request changes")),
      updated_at: "2026-12-10T12:00:00Z",
    };
    expect(run({ comments: [edited] }).outcome).toBe("block");
  });

  it("revokes a human approval that is dismissed", () => {
    const files = [file("app/auth/session.server.ts", 5)];
    const dismissed = {
      user: { login: "prescottprue" },
      state: "DISMISSED",
      commit_id: HEAD,
      submitted_at: "2026-12-10T12:00:00Z",
    };
    expect(run({ files, reviews: [dismissed] }).outcome).toBe("escalate");
  });

  it("passes an escalated PR once a human approves the current head", () => {
    const files = [file("app/auth/session.server.ts", 5)];
    const approve = (commit_id, at = "2026-12-10T12:00:00Z") => ({
      user: { login: "prescottprue" },
      state: "APPROVED",
      commit_id,
      submitted_at: at,
    });
    expect(run({ files, reviews: [approve(HEAD)] }).outcome).toBe("pass");
    expect(run({ files, reviews: [approve("b".repeat(40))] }).outcome).toBe(
      "escalate",
    );
  });
});

describe("humanApproval", () => {
  it("uses each approver's latest decisive review", () => {
    const reviews = [
      {
        user: { login: "prescottprue" },
        state: "APPROVED",
        commit_id: HEAD,
        submitted_at: "1",
      },
      {
        user: { login: "prescottprue" },
        state: "CHANGES_REQUESTED",
        commit_id: HEAD,
        submitted_at: "2",
      },
      {
        user: { login: "prescottprue" },
        state: "COMMENTED",
        commit_id: HEAD,
        submitted_at: "3",
      },
    ];
    expect(
      humanApproval({
        reviews,
        humanApprovers: ["prescottprue"],
        headSha: HEAD,
      }),
    ).toBeNull();
  });
});

describe("planActions", () => {
  const base = { summary: "s", hasMergeToken: true };

  it("never touches non-Factory PRs", () => {
    const p = planActions({
      ...base,
      outcome: "skip",
      enabled: true,
      autoMergeOn: true,
    });
    expect(p).toMatchObject({
      disableAutoMerge: false,
      enableAutoMerge: false,
    });
    expect(p.status.state).toBe("success");
  });

  it("kill switch: shadow mode disarms existing auto-merge before reporting success", () => {
    for (const outcome of ["pass", "pending", "block", "escalate"]) {
      const p = planActions({
        ...base,
        outcome,
        enabled: false,
        autoMergeOn: true,
      });
      expect(p.disableAutoMerge).toBe(true);
      expect(p.enableAutoMerge).toBe(false);
      expect(p.status).toEqual({ state: "success", description: "[shadow] s" });
    }
  });

  it("live mode arms auto-merge only on pass", () => {
    expect(
      planActions({
        ...base,
        outcome: "pass",
        enabled: true,
        autoMergeOn: false,
      }),
    ).toMatchObject({
      enableAutoMerge: true,
      disableAutoMerge: false,
      status: { state: "success" },
    });
    expect(
      planActions({
        ...base,
        outcome: "pass",
        enabled: true,
        autoMergeOn: true,
      }),
    ).toMatchObject({ enableAutoMerge: false, disableAutoMerge: false });
  });

  it("live mode disarms auto-merge on anything but pass", () => {
    for (const [outcome, state] of [
      ["pending", "pending"],
      ["block", "failure"],
      ["escalate", "failure"],
    ]) {
      expect(
        planActions({ ...base, outcome, enabled: true, autoMergeOn: true }),
      ).toMatchObject({
        disableAutoMerge: true,
        enableAutoMerge: false,
        status: { state },
      });
    }
  });

  it("refuses to arm without a merge token", () => {
    const p = planActions({
      ...base,
      outcome: "pass",
      enabled: true,
      autoMergeOn: false,
      hasMergeToken: false,
    });
    expect(p.enableAutoMerge).toBe(false);
    expect(p.status.state).toBe("failure");
  });
});
