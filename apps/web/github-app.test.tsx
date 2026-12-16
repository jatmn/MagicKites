import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Repositories, RouteEditor, UnroutedList } from "./github-app.tsx";

test("GitHub App settings separate personal repositories from suspended organizations", () => {
  const data = {
    configured: true, revision: 1,
    installations: [
      { id: 1, type: "User" as const, login: "octo", suspendedAt: null },
      { id: 2, type: "Organization" as const, login: "team", suspendedAt: 123 },
    ],
    repositories: [
      { id: 3, installationId: 1, fullName: "octo/app", enabled: 1, private: 0 },
      { id: 4, installationId: 2, fullName: "team/lib", enabled: 0, private: 1 },
    ],
  };
  const html = renderToStaticMarkup(<Repositories data={data} busy={false} toggle={() => {}} />);
  expect(html).toContain("octo · Personal · 1 of 1 enabled");
  expect(html).toContain("octo/app · Public");
  expect(html).toContain("team · Organization · Suspended");
  expect(html).toContain("team/lib · Private");
  expect(html.match(/checked=/g)).toHaveLength(1);
  expect(html.match(/disabled=/g)).toHaveLength(1);
});

test("GitHub App routing shows ordered sets, retained restrictions and actionable unrouted job details", () => {
  const route = { poolId: "light", poolRevision: 4, position: 11, labelSets: [["self-hosted", "light"], ["small"]], repositories: [9] };
  const form = renderToStaticMarkup(<RouteEditor route={route} repositories={[]} busy={false} save={() => {}} />);
  expect(form).toContain("self-hosted, light\nsmall");
  expect(form).toContain('value="11"');
  expect(form).toContain("Unavailable repository #9");
  expect(form).toContain("Strict FIFO");
  expect(form).toContain("Best-effort pools hold jobs");
  expect(form).toContain("pull_request");
  const strict = renderToStaticMarkup(<RouteEditor route={{ ...route, strictFifo: true }} repositories={[]} busy={false} save={() => {}} />);
  expect(strict.match(/checked=/g)).toHaveLength(2);
  expect(form.match(/checked=/g)).toHaveLength(1);
  const html = renderToStaticMarkup(<UnroutedList jobs={[{ id: 42, runId: 9, repository: "org/app", labels: ["self-hosted", "other"] }]} />);
  expect(html).toContain("https://github.com/org/app/actions/runs/9/job/42");
  expect(html).toContain("self-hosted, other");
  expect(html).not.toContain("Cancel");
});
