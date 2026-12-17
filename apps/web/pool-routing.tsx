import { useId } from "react";
import { FormField, NativeSelect } from "./ui/index.ts";
import type { RoutingBackendId } from "../../packages/control/store/contracts.ts";

export function PoolRouting({
  value,
  onChange,
  disabled,
}: {
  value: RoutingBackendId;
  onChange: (next: RoutingBackendId) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <FormField
      label="Job routing"
      htmlFor={id}
      help={
        value === "buildkite"
          ? undefined
          : "Pin an image built with the github-actions-runner target and configure the HTTPS manager URL so queue scaling can count eligible and running jobs."
      }
    >
      <NativeSelect
        className="min-w-0"
        id={id}
        name="routingBackend"
        aria-describedby={value === "buildkite" ? undefined : `${id}-help`}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as RoutingBackendId)}
      >
        <option value="buildkite">Buildkite</option>
        <option value="github">GitHub Actions</option>
        <option value="shared">Shared (Buildkite and GitHub Actions)</option>
      </NativeSelect>
    </FormField>
  );
}
