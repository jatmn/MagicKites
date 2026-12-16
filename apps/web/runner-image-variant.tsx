import {
  DEFAULT_RUNNER_IMAGE_VARIANT,
  RUNNER_IMAGE_VARIANTS,
  runnerImageVariantDefinition,
  type RunnerImageVariantId,
} from "../../packages/control/store/runner-resources.ts";

export function RunnerImageVariantPicker({
  id = "runner-image-variant",
  name = "imageVariant",
  label = "Runner image variant",
  value,
  disabled = false,
  error,
  onChange,
}: {
  id?: string;
  name?: string;
  label?: string;
  value: RunnerImageVariantId | null | undefined;
  disabled?: boolean;
  error?: string | undefined;
  onChange?: (variant: RunnerImageVariantId) => void;
}) {
  const effective: RunnerImageVariantId = value ?? DEFAULT_RUNNER_IMAGE_VARIANT;
  const selected = runnerImageVariantDefinition(effective);
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hintId, error ? errorId : ""].filter(Boolean).join(" ");

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        name={name}
        value={effective}
        disabled={disabled}
        aria-describedby={describedBy}
        aria-invalid={error ? true : undefined}
        onChange={(event) =>
          onChange?.(event.target.value as RunnerImageVariantId)
        }
      >
        {RUNNER_IMAGE_VARIANTS.map((variant) => (
          <option key={variant.id} value={variant.id}>
            {variant.name} — {variant.summary}
          </option>
        ))}
      </select>
      <p className="muted field-hint" id={hintId}>
        Best for: {selected.workload}
      </p>
      {error && (
        <p className="field-error" id={errorId}>
          {error}
        </p>
      )}
      <details className="advanced-settings">
        <summary>Compare runner image variants</summary>
        <ul className="muted field-hint">
          {RUNNER_IMAGE_VARIANTS.map((variant) => (
            <li key={variant.id}>
              <strong>{variant.name}:</strong> {variant.workload}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
