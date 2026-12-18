import type { ReactNode } from "react";
import { Button } from "./button.tsx";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "./sheet.tsx";
import { DetailList, type TechnicalDetailItem } from "./technical-details.tsx";

export interface DetailsSheetProps {
  /** Visible text trigger, for example the row's main value or "Details". */
  label: ReactNode;
  /** Accessible name for the trigger when the visible label is not unique. */
  triggerLabel?: string | undefined;
  /** Sheet heading naming the row the details belong to. */
  title: string;
  description?: ReactNode | undefined;
  items?: readonly TechnicalDetailItem[] | undefined;
  children?: ReactNode | undefined;
}

/**
 * Multi-field row details for table cells: a compact text trigger that opens
 * the shared `Sheet`, so cells never embed a disclosure box.
 */
export function DetailsSheet({
  label,
  triggerLabel,
  title,
  description,
  items,
  children,
}: DetailsSheetProps) {
  if ((!items || items.length === 0) && !children) return null;
  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button
          variant="ghost"
          data-slot="details-sheet-trigger"
          aria-label={triggerLabel}
        >
          {label}
        </Button>
      </SheetTrigger>
      <SheetContent
        data-slot="details-sheet"
        {...(description ? {} : { "aria-describedby": undefined })}
      >
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
          {description && <SheetDescription>{description}</SheetDescription>}
        </SheetHeader>
        {items && items.length > 0 && <DetailList items={items} />}
        {children}
      </SheetContent>
    </Sheet>
  );
}
