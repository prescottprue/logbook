#!/usr/bin/env node
// Merge gate runner. Reads the triggering event, gathers the PR's state from
// the GitHub REST API, asks decide.mjs what to do, then:
//   - sets the `merge-gate` commit status on the PR head,
//   - on escalate: adds the escalation label and requests human review,
//   - on pass (when AUTOMERGE_ENABLED=true): enables squash auto-merge,
//   - keeps one sticky comment explaining the gate's view.
// It never checks out or runs PR code. See scripts/merge-gate/README.md.

import { readFileSync } from "node:fs";
import { decide } from "./decide.mjs";

const API = process.env.GITHUB_API_URL ?? "https://api.github.com";
const REPO = process.env.GITHUB_REPOSITORY;
const TOKEN = process.env.GITHUB_TOKEN;
const MERGE_TOKEN = process.env.MERGE_GATE_TOKEN || "";
const ENABLED = process.env.AUTOMERGE_ENABLED === "true";
const CONFIG_PATH = process.env.MERGE_GATE_CONFIG ?? ".github/merge-gate.json";
const DRY_RUN = process.env.DRY_RUN === "true";
const STATUS_CONTEXT = "merge-gate";
const MARKER = "<!-- merge-gate -->";
const RUN_URL = process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_SERVER_URL}/${REPO}/actions/runs/${process.env.GITHUB_RUN_ID}`
  : undefined;

async function gh(path, { method = "GET", body, token = TOKEN } = {}) {
  if (DRY_RUN && method !== "GET") {
    console.log(
      `[dry run] ${method} ${path}`,
      body ? JSON.stringify(body) : "",
    );
    return {};
  }
  const res = await fetch(path.startsWith("http") ? path : `${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`${method} ${path} → ${res.status}: ${text}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

async function ghAll(path) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const items = await gh(`${path}${sep}per_page=100&page=${page}`);
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

async function graphql(query, variables, token) {
  const data = await gh("/graphql", {
    method: "POST",
    body: { query, variables },
    token,
  });
  if (data.errors?.length) {
    throw new Error(`GraphQL: ${data.errors.map((e) => e.message).join("; ")}`);
  }
  return data.data;
}

function prNumberFromEvent() {
  if (process.env.PR_NUMBER) return Number(process.env.PR_NUMBER);
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  if (event.pull_request) return event.pull_request.number;
  if (event.issue?.pull_request) return event.issue.number;
  return null;
}

async function mergedToday(config) {
  const today = new Date().toISOString().slice(0, 10);
  const q = `repo:${REPO} is:pr is:merged author:${config.factorySearchAuthor} merged:>=${today}`;
  try {
    const res = await gh(
      `/search/issues?q=${encodeURIComponent(q)}&per_page=1`,
    );
    return res.total_count ?? 0;
  } catch (err) {
    console.warn(`Could not count today's merges: ${err.message}`);
    return 0;
  }
}

async function setStatus(sha, state, description) {
  await gh(`/repos/${REPO}/statuses/${sha}`, {
    method: "POST",
    body: {
      state,
      context: STATUS_CONTEXT,
      description: description.slice(0, 140),
      ...(RUN_URL ? { target_url: RUN_URL } : {}),
    },
  });
}

async function upsertSticky(number, comments, body) {
  const existing = comments.find(
    (c) => c.body?.includes(MARKER) && c.user?.type === "Bot",
  );
  const full = `${MARKER}\n${body}`;
  if (existing) {
    if (existing.body.trim() !== full.trim()) {
      await gh(`/repos/${REPO}/issues/comments/${existing.id}`, {
        method: "PATCH",
        body: { body: full },
      });
    }
  } else {
    await gh(`/repos/${REPO}/issues/${number}/comments`, {
      method: "POST",
      body: { body: full },
    });
  }
}

const ENABLE_AUTO_MERGE = `mutation($id: ID!, $title: String, $body: String) {
  enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH,
    commitHeadline: $title, commitBody: $body }) { clientMutationId }
}`;
const DISABLE_AUTO_MERGE = `mutation($id: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId }
}`;

function commentBody({ result, enabled, headSha }) {
  const mode = enabled ? "" : " (shadow mode: reporting only, nothing merges)";
  const lines = [`### Merge gate${mode}`, ""];
  const short = headSha.slice(0, 7);
  if (result.outcome === "escalate") {
    lines.push(
      `**Needs a human review** of \`${short}\` before this can merge:`,
      "",
      ...result.reasons.map((r) => `- ${r}`),
      "",
      "An approving review from a listed approver on this exact commit lets the gate pass.",
    );
  } else if (result.outcome === "pass") {
    lines.push(
      enabled
        ? `**Cleared to merge** \`${short}\`. Auto-merge (squash) is on and will finish once CI is green.`
        : `**Would automerge** \`${short}\` once CI is green.`,
    );
    if (result.approvedBy) {
      lines.push(
        "",
        `Approved by @${result.approvedBy}. Escalation reasons it cleared:`,
        "",
        ...result.reasons.map((r) => `- ${r}`),
      );
    }
  } else if (result.outcome === "block") {
    lines.push("**Blocked:**", "", ...result.reasons.map((r) => `- ${r}`));
  } else {
    lines.push(result.summary);
  }
  lines.push(
    "",
    `<sub>Policy: \`.github/merge-gate.json\`${RUN_URL ? ` · [run](${RUN_URL})` : ""}</sub>`,
  );
  return lines.join("\n");
}

async function main() {
  const number = prNumberFromEvent();
  if (!number) {
    console.log("Event is not about a pull request; nothing to do.");
    return;
  }
  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  const pr = await gh(`/repos/${REPO}/pulls/${number}`);
  if (pr.state !== "open") {
    console.log(`PR #${number} is ${pr.state}; nothing to do.`);
    return;
  }
  const headSha = pr.head.sha;

  const isFactoryAuthor = config.factoryAuthors.includes(pr.user?.login);
  const [files, comments, reviews, merged] = isFactoryAuthor
    ? await Promise.all([
        ghAll(`/repos/${REPO}/pulls/${number}/files`),
        ghAll(`/repos/${REPO}/issues/${number}/comments`),
        ghAll(`/repos/${REPO}/pulls/${number}/reviews`),
        mergedToday(config),
      ])
    : [[], [], [], 0];

  const result = decide({
    pr,
    files,
    comments,
    reviews,
    config,
    mergedToday: merged,
  });
  console.log(
    JSON.stringify({ number, headSha, enabled: ENABLED, ...result }, null, 2),
  );

  const prefix = ENABLED ? "" : "[shadow] ";
  const state = !ENABLED
    ? "success"
    : {
        skip: "success",
        pass: "success",
        pending: "pending",
        block: "failure",
        escalate: "failure",
      }[result.outcome];
  await setStatus(headSha, state, `${prefix}${result.summary}`);

  if (result.outcome === "skip") return;

  const autoMergeOn = Boolean(pr.auto_merge);
  const mutationToken = MERGE_TOKEN || TOKEN;

  if (result.outcome === "escalate") {
    if (!pr.labels.some((l) => l.name === config.escalateLabel)) {
      await gh(`/repos/${REPO}/issues/${number}/labels`, {
        method: "POST",
        body: { labels: [config.escalateLabel] },
      });
    }
    const requested = new Set(
      (pr.requested_reviewers ?? []).map((u) => u.login),
    );
    const toRequest = config.humanApprovers.filter((l) => !requested.has(l));
    if (toRequest.length) {
      try {
        await gh(`/repos/${REPO}/pulls/${number}/requested_reviewers`, {
          method: "POST",
          body: { reviewers: toRequest },
        });
      } catch (err) {
        console.warn(`Could not request reviewers: ${err.message}`);
      }
    }
  }

  if (result.outcome !== "pass" && autoMergeOn) {
    await graphql(DISABLE_AUTO_MERGE, { id: pr.node_id }, mutationToken);
    console.log("Disabled auto-merge.");
  }

  if (result.outcome === "pass" && ENABLED && !autoMergeOn) {
    if (!MERGE_TOKEN) {
      // GITHUB_TOKEN merges don't trigger deploy.yml, so refuse rather than
      // merge without a production deploy.
      await setStatus(
        headSha,
        "failure",
        "MERGE_GATE_TOKEN secret is missing; cannot enable auto-merge.",
      );
      throw new Error("MERGE_GATE_TOKEN is not set.");
    }
    await graphql(
      ENABLE_AUTO_MERGE,
      {
        id: pr.node_id,
        title: `${pr.title} (#${number})`,
        body: pr.body ?? "",
      },
      MERGE_TOKEN,
    );
    console.log("Enabled squash auto-merge.");
  }

  // Only comment when there is something a person may want to read: an
  // escalation, a block, a pass, or any decision while in shadow mode.
  if (
    result.outcome !== "pending" ||
    comments.some((c) => c.body?.includes(MARKER))
  ) {
    await upsertSticky(
      number,
      comments,
      commentBody({ result, enabled: ENABLED, headSha }),
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
