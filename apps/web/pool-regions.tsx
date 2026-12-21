import { useId } from "react";
import {
  maxAdditionalRegions,
  type GroupedBunnyRegions,
} from "./bunny-regions.ts";
import { formGridClasses } from "./ui/form-section.tsx";
import { Button, FormField, Input, NativeSelect } from "./ui/index.ts";

export function RegionOptions({
  groups,
  selected,
}: {
  groups: GroupedBunnyRegions[];
  selected?: ReadonlySet<string>;
}) {
  return groups.map(({ group, options }) => (
    <optgroup key={group} label={group}>
      {options.map(({ code, label, value }) => (
        <option
          key={value}
          value={value}
          disabled={selected?.has(code.toUpperCase())}
        >
          {label}
        </option>
      ))}
    </optgroup>
  ));
}

export function AdditionalRegions({
  primary,
  groups,
  value,
  regions,
  error,
  disabled,
  onChange,
}: {
  primary: string;
  groups: GroupedBunnyRegions[];
  value: string;
  regions: readonly string[];
  error?: string | undefined;
  disabled?: boolean;
  onChange: (text: string) => void;
}) {
  const id = useId();
  const selected = new Set(
    [primary, ...regions].map((code) => code.trim().toUpperCase()),
  );
  return (
    <FormField
      label="Additional regions"
      htmlFor={id}
      error={error}
      help={`Enter up to ${maxAdditionalRegions} Bunny codes separated by commas. New apps go to the region with the fewest occupied runner slots. Ties favor the primary region, then the order shown. All replicas of an app stay together. Adding a region keeps existing apps in place. Removing a region replaces its apps when idle. Transfer prices vary by region.`}
    >
      <div className={formGridClasses}>
        <Input
          id={id}
          name="additionalRegions"
          value={value}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          placeholder="Optional, e.g. LA, SG"
          aria-invalid={!!error}
          aria-describedby={error ? `${id}-error ${id}-help` : `${id}-help`}
          onChange={(event) => onChange(event.target.value)}
        />
        {!disabled && (groups.length > 0 || value) && (
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center justify-items-start gap-2">
            {groups.length > 0 && (
              <NativeSelect
                aria-label="Add a Bunny region"
                value=""
                disabled={!!error || regions.length >= maxAdditionalRegions}
                onChange={(event) =>
                  onChange([...regions, event.target.value].join(", "))
                }
              >
                <option value="" disabled>
                  Add a region…
                </option>
                <RegionOptions groups={groups} selected={selected} />
              </NativeSelect>
            )}
            {value && (
              <Button
                type="button"
                variant="ghost"
                aria-label="Clear additional regions"
                onClick={() => onChange("")}
              >
                Clear
              </Button>
            )}
          </div>
        )}
      </div>
    </FormField>
  );
}
