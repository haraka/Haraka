// Waits for the CI workflow's push run of the commit being released, and fails unless it succeeded.
//
// The release workflow starts from the same push as CI, in parallel; a reusable workflow cannot `needs` a run of
// another workflow, and workflow_run is not bound to a commit. So this finds the push run by its exact head SHA, waits
// for it, and lets the release go on only when that run succeeded. One run of the tests, not two.
import { execFileSync } from "node:child_process";
import process from "node:process";

const sha = process.env.GITHUB_SHA;
const repo = process.env.GITHUB_REPOSITORY;
const branch = process.env.GITHUB_REF_NAME;
const budgetMs = Number(process.env.CI_WAIT_MINUTES ?? 45) * 60_000;

if (!sha || !repo || !branch)
  throw new Error(
    "GITHUB_SHA, GITHUB_REPOSITORY and GITHUB_REF_NAME must be set",
  );

const env = {
  ...process.env,
  GH_TOKEN: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN,
};
if (!env.GH_TOKEN) throw new Error("GH_TOKEN or GITHUB_TOKEN must be set");

const deadline = Date.now() + budgetMs;
const left = () => deadline - Date.now();

/** One `gh` call, bounded by the time left: a hung call cannot hold the job past the deadline. */
const gh = (args) => {
  const ms = left();
  if (ms <= 0)
    throw new Error(`CI_WAIT_MINUTES ran out before: gh ${args.join(" ")}`);
  return execFileSync("gh", args, {
    encoding: "utf8",
    env,
    timeout: ms,
    killSignal: "SIGKILL",
  });
};
const sleep = (ms) =>
  new Promise((resolve) =>
    setTimeout(resolve, Math.min(ms, Math.max(0, left()))),
  );

// A pull request's run reports the PR tip as its head SHA; the same commit pushed to the release branch would match it
// before the push run finished. Only push runs of the release branch count.
const list = [
  "run",
  "list",
  "--repo",
  repo,
  "--workflow",
  "ci.yml",
  "--commit",
  sha,
  "--branch",
  branch,
  "--event",
  "push",
  "--json",
  "databaseId,status,conclusion",
  "--limit",
  "1",
];

let id;
for (;;) {
  id = JSON.parse(gh(list) || "[]")[0]?.databaseId;
  if (id) break;
  if (left() <= 0)
    throw new Error(
      `no CI push run found for ${sha} on ${branch} within the time allowed`,
    );
  await sleep(Math.min(15_000, left()));
}

for (;;) {
  const run = JSON.parse(
    gh([
      "run",
      "view",
      String(id),
      "--repo",
      repo,
      "--json",
      "status,conclusion,headSha,event,headBranch",
    ]),
  );
  if (left() <= 0)
    throw new Error(
      `CI run ${id} for ${sha} did not finish within the time allowed`,
    );
  if (run.status === "completed") {
    if (
      run.conclusion === "success" &&
      run.headSha === sha &&
      run.event === "push" &&
      run.headBranch === branch
    ) {
      console.log(
        `CI push run ${id} for ${sha.slice(0, 8)} on ${branch} succeeded`,
      );
      process.exit(0);
    }
    throw new Error(
      `CI run ${id} for ${sha.slice(0, 8)} ended ${run.conclusion}; not releasing`,
    );
  }
  await sleep(Math.min(20_000, left()));
}
