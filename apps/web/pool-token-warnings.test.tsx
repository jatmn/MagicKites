import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  classifyPoolTokenWarning,
  PoolTokenWarnings,
  preflightWarningDetails,
} from "./pool-token-warnings.tsx";
import { shows } from "./tests/markup.ts";

test("preflightWarningDetails prefers structured warningDetails and falls back to plain warnings", () => {
  expect(
    preflightWarningDetails({
      warnings: ["Plain warning"],
      warningDetails: [
        { code: "token-missing-run-jobs", message: "Structured warning" },
      ],
    }),
  ).toEqual([
    { code: "token-missing-run-jobs", message: "Structured warning" },
  ]);

  expect(preflightWarningDetails({ warnings: ["Legacy warning"] })).toEqual([
    { message: "Legacy warning" },
  ]);
  expect(preflightWarningDetails(undefined)).toEqual([]);
});

test("classifyPoolTokenWarning prefers stable codes over English prose and falls back for unknown codes", () => {
  expect(
    classifyPoolTokenWarning(
      "Arbitrary future rewording",
      "token-missing-run-jobs",
    ),
  ).toMatchObject({
    label: "Token permissions",
    tone: "critical",
  });
  expect(
    classifyPoolTokenWarning("Arbitrary future rewording", "token-unverified"),
  ).toMatchObject({
    label: "Token check",
    tone: "attention",
    unverified: true,
  });
  expect(
    classifyPoolTokenWarning(
      "Arbitrary future rewording",
      "queue-dispatch-paused",
    ),
  ).toMatchObject({
    label: "Paused at save",
    tone: "attention",
  });
  expect(
    classifyPoolTokenWarning(
      "Arbitrary future rewording",
      "token-ip-allow-list",
    ),
  ).toMatchObject({
    label: "Allowed IP addresses",
    tone: "attention",
  });
  expect(
    classifyPoolTokenWarning(
      "Arbitrary future rewording",
      "scaling-policy-unconfirmed",
    ),
  ).toMatchObject({
    label: "Scaling settings",
    tone: "attention",
  });
  // Unknown code falls back to prose matching.
  expect(
    classifyPoolTokenWarning(
      "Queue dispatch is paused in Buildkite.",
      "future-code",
    ),
  ).toMatchObject({
    label: "Paused at save",
    tone: "attention",
  });
  expect(
    classifyPoolTokenWarning("Completely custom notice.", "future-code"),
  ).toEqual({
    label: "Check before you scale",
    tone: "attention",
  });
});

test("PoolTokenWarnings renders structured warningDetails including scaling-policy-unconfirmed", () => {
  const html = renderToStaticMarkup(
    <PoolTokenWarnings
      warningDetails={[
        {
          code: "token-missing-run-jobs",
          message: "Reworded permission notice.",
        },
        {
          code: "scaling-policy-unconfirmed",
          message: "Reworded scaling notice.",
        },
      ]}
    />,
  );
  shows(html, "Action required", "Saved with 2 warnings", "Token permissions");
  shows(html, "Scaling settings", "Reworded permission notice.");
  shows(html, "Reworded scaling notice.", "Turn on the Run jobs permission");
  shows(html, "Open the pool&#x27;s Settings and save scaling settings");
});
