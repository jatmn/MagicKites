import { expect, test } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { queries } from "./queries.ts";
import {
  installationAccessUrl,
  NewPoolRoute,
  Repositories,
  RepositoriesSection,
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
  // Each installation's repositories sit in the shared styled disclosure with
  // a direct link to that installation's repository access on GitHub.
  expect(html.match(/data-slot="disclosure"/g)).toHaveLength(2);
  expect(html).not.toContain('data-slot="technical-details"');
  expect(html).toContain(
    'href="https://github.com/settings/installations/1" target="_blank" rel="noopener noreferrer"',
  );
  expect(html).toContain(
    'href="https://github.com/organizations/team/settings/installations/2"',
  );
  expect(html).toContain(
    'aria-label="Manage repository access for octo on GitHub"',
  );
});

function findElement(
  node: ReactNode,
  match: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, match);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (match(el)) return el;
  return findElement(
    [el.props.children, el.props.headerAction] as ReactNode[],
    match,
  );
}

test("GitHub App Repositories sync reads the installation grants and keeps the toggles", () => {
  expect(
    installationAccessUrl({
      id: 7,
      login: "example org",
      type: "Organization",
    }),
  ).toBe(
    "https://github.com/organizations/example%20org/settings/installations/7",
  );
  expect(installationAccessUrl({ id: 8, login: "octo", type: "User" })).toBe(
    "https://github.com/settings/installations/8",
  );
  const data = {
    installations: [
      { id: 1, type: "User" as const, login: "octo", suspendedAt: null },
    ],
    repositories: [
      {
        id: 3,
        installationId: 1,
        fullName: "octo/app",
        enabled: 0,
        private: 0,
      },
    ],
  };
  let synced = 0;
  const props = {
    data,
    busy: false,
    sync: () => synced++,
    toggle: () => {},
  };
  const section = RepositoriesSection(props);
  const button = findElement(
    section,
    (el) => el.props.children === "Sync repositories",
  );
  if (typeof button?.props.onClick !== "function")
    throw new Error("Missing Sync repositories action");
  (button.props.onClick as () => void)();
  expect(synced).toBe(1);
  const html = renderToStaticMarkup(section);
  expect(html).toContain("<span>Sync repositories</span>");
  expect(html).toContain('aria-label="Enable octo/app"');
  expect(
    renderToStaticMarkup(RepositoriesSection({ ...props, busy: true })),
  ).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?<span>Sync repositories</);
});

test("GitHub App routing shows ordered sets, retained restrictions and actionable unrouted job details", () => {
  const route = {
    poolId: "light",
    poolRevision: 4,
    position: 11,
    labelSets: [["self-hosted", "light"], ["small"]],
    repositories: [9],
  };
  const editor = {
    repositories: [],
    busy: false,
    save: () => {},
    reload: () => {},
    status: "Saved.",
  };
  const form = renderToStaticMarkup(
    <RouteEditor {...editor} route={route} routingBackend="github" />,
  );
  expect(form).toMatch(
    /<section data-slot="form-section"[^>]*>.*>Routing<\/h2>.*<textarea/,
  );
  const footer = form.match(
    /data-slot="form-section-footer"[^>]*>(.*?)<\/div>/,
  )?.[1];
  expect(footer).toMatch(
    /type="submit"[^>]*button primary[^>]*>Save pool routing</,
  );
  expect(footer).toMatch(
    /type="button"[^>]*button secondary[^>]*>Reload settings</,
  );
  expect(footer).toContain(">Saved.</output>");
  expect(form).not.toContain("Honor Buildkite job priority");
  // All five help buttons share a flex row with their label.
  expect(
    form.match(
      /<div class="flex items-center [^"]*"><label[^>]*>.*?<\/label><button[^>]*aria-label="[^"]+ help"/g,
    ),
  ).toHaveLength(5);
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
      {...editor}
      route={{ ...route, strictFifo: true }}
      routingBackend="shared"
    />,
  );
  expect(strict).toContain("Honor Buildkite job priority");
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
    const html = renderToStaticMarkup(<NewPoolRoute routingBackend="github" />);
    expect(html).toContain('name="githubRevision" value="9"');
    expect(html).toContain("self-hosted, linux, x64, magickites");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Honor Buildkite job priority");
    for (const routingBackend of ["shared", "buildkite"] as const)
      expect(
        renderToStaticMarkup(<NewPoolRoute routingBackend={routingBackend} />),
      ).toContain("Honor Buildkite job priority");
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
    expect(routeValues(values, "shared")).toBeNull();
    values.set("allowedRepository", "7");
    expect(routeValues(values, "shared")).toEqual({
      labelSets: [["self-hosted", "linux"], ["fast"]],
      position: 10,
      repositories: [7],
      forkPolicy: "require-approval",
      strictFifo: true,
      priorityEnabled: true,
      honorBuildkitePriority: true,
      priorityAgingMinutes: 30,
    });
    values.delete("honorBuildkitePriority");
    expect(routeValues(values, "github")).not.toHaveProperty(
      "honorBuildkitePriority",
    );
    expect(routeValues(values, "shared")?.honorBuildkitePriority).toBe(false);
  } finally {
    queries.removeQueries({ queryKey });
  }
});
