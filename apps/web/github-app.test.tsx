import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Repositories } from "./github-app.tsx";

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
