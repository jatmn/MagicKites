import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HeldJobs } from "./github-holds.tsx";
import { queries } from "./queries.ts";
import {
  NewPoolRoute,
  Repositories,
  RouteEditor,
  routeValues,
  UnroutedList,
} from "./github-app.tsx";

test("GitHub App settings separate personal repositories from suspended organizations", () => {
  const data = {
    configured: true,
    revision: 1,
    installations: [
      { id: 1, type: "User" as const, login: "octo", suspendedAt: null },
      { id: 2, type: "Organization" as const, login: "team", suspendedAt: 123 },
    ],
    repositories: [
      {
        id: 3,
        installationId: 1,
        fullName: "octo/app",
        enabled: 1,
        private: 0,
      },
      {
        id: 4,
        installationId: 2,
        fullName: "team/lib",
        enabled: 0,
        private: 1,
      },
    ],
  };
  const html = renderToStaticMarkup(
    <Repositories data={data} busy={false} toggle={() => {}} />,
  );
  expect(html).toContain("octo · Personal · 1 of 1 enabled");
  expect(html).toContain(">Visibility<");
  expect(html).toMatch(/>octo\/app<\/td><td[^>]*>Public</);
  expect(html).toContain("Use pool policy");
  expect(html).toContain("team · Organization · Suspended");
  expect(html).toMatch(/>team\/lib<\/td><td[^>]*>Private</);
  expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
  expect(
    html.match(/<button[^>]*role="checkbox"[^>]* disabled=""/g),
  ).toHaveLength(1);
  expect(html).not.toContain("Fork policy for team/lib");
});

test("GitHub App routing shows ordered sets, retained restrictions and actionable unrouted job details", () => {
  const route = {
    poolId: "light",
    poolRevision: 4,
    position: 11,
    labelSets: [["self-hosted", "light"], ["small"]],
    repositories: [9],
  };
  const form = renderToStaticMarkup(
    <RouteEditor
      route={route}
      repositories={[]}
      busy={false}
      save={() => {}}
    />,
  );
  expect(form).toContain("self-hosted, light\nsmall");
  expect(form).toContain('value="11"');
  expect(form).toContain("Unavailable repository #9");
  expect(form).toContain("Strict FIFO");
  for (const policy of [
    "block-forks",
    "contributors-only",
    "require-approval",
    "allow-all",
  ]) {
    expect(form).toContain('value="' + policy + '"');
  }
  expect(form).toContain("Best-effort pools hold jobs");
  expect(form).toContain(
    ">Queued pull_request jobs can block matching runners",
  );
  for (const [label] of form.matchAll(/<label\b[^>]*>[\s\S]*?<\/label>/g))
    expect(label).not.toContain('data-slot="tooltip-trigger"');
  const descriptions = [...form.matchAll(/aria-describedby="([^"]+-help)"/g)];
  expect(descriptions).toHaveLength(5);
  for (const [, id] of descriptions) expect(form).toContain(`id="${id}"`);
  const strict = renderToStaticMarkup(
    <RouteEditor
      route={{ ...route, strictFifo: true }}
      repositories={[]}
      busy={false}
      save={() => {}}
    />,
  );
  expect(strict.match(/aria-checked="true"/g)).toHaveLength(2);
  expect(form.match(/aria-checked="true"/g)).toHaveLength(1);
  const html = renderToStaticMarkup(
    <UnroutedList
      jobs={[
        {
          id: 42,
          runId: 9,
          repository: "org/app",
          labels: ["self-hosted", "other"],
        },
      ]}
    />,
  );
  expect(html).toContain("https://github.com/org/app/actions/runs/9/job/42");
  expect(html).toContain("self-hosted, other");
  expect(html).not.toContain("Cancel");
});

test("new pool routing uses the current App revision and never saves an empty restricted list as all repositories", () => {
  const queryKey = ["new-pool-routing"];
  queries.setQueryData(queryKey, { revision: 9, repositories: [] });
  try {
    const html = renderToStaticMarkup(<NewPoolRoute />);
    expect(html).toContain('name="githubRevision" value="9"');
    expect(html).toContain("self-hosted, linux, x64, magickites");
    expect(html).not.toContain("<form");
    const values = new FormData();
    for (const [key, value] of Object.entries({
      sets: "self-hosted, linux\nfast",
      position: "10",
      forkPolicy: "require-approval",
      strictFifo: "on",
      priorityEnabled: "on",
      honorBuildkitePriority: "on",
      age: "30",
    }))
      values.set(key, value);
    expect(routeValues(values)).toBeNull();
    values.set("allowedRepository", "7");
    expect(routeValues(values)).toEqual({
      labelSets: [["self-hosted", "linux"], ["fast"]],
      position: 10,
      repositories: [7],
      forkPolicy: "require-approval",
      strictFifo: true,
      priorityEnabled: true,
      honorBuildkitePriority: true,
      priorityAgingMinutes: 30,
    });
  } finally {
    queries.removeQueries({ queryKey });
  }
});

test("held jobs explain the trigger and hide approval actions outside the granted pool", () => {
  const job = {
    id: 42,
    receipt: 7,
    revision: 9,
    runId: 100,
    poolId: "linux",
    repository: "team/app",
    policy: "require-approval",
    event: "issue_comment",
    actor: "octo",
    association: null,
    fork: 1,
    reason: "needs-approval",
  };
  const render = (pool: string) =>
    renderToStaticMarkup(
      <HeldJobs
        jobs={[
          job,
          { ...job, id: 43, reason: "github-waiting" },
          {
            ...job,
            id: 44,
            reason: "rejected",
            rejectedAt: 1,
            rejectedBy: 123,
          },
        ]}
        session={{
          role: "manager",
          pools: "*",
          scopes: { "approve-github-job": [pool] },
          csrfToken: "",
          capabilities: { pool: ["approve-github-job"], installation: [] },
        }}
        busy={false}
        writesEnabled={true}
        decide={() => {}}
      />,
    );
  const admin = render("linux");
  expect(admin).toContain(
    "https://github.com/team/app/actions/runs/100/job/42",
  );
  expect(admin).toContain("octo");
  expect(admin).toContain("Awaiting approval");
  expect(admin).toContain('data-slot="technical-details"');
  expect(admin).toContain("Waiting for GitHub");
  expect(admin).toContain("Rejected");
  expect(admin).not.toContain("Rejected by #123");
  expect(admin.match(/>Approve</g)).toHaveLength(1);
  expect(admin.match(/>Reject</g)).toHaveLength(1);
  expect(render("mac")).not.toContain(">Approve<");
});
