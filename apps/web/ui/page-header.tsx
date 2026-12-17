import type { ReactNode } from "react";
import { Fragment } from "react";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "./breadcrumb.tsx";
import { cn } from "./cn.ts";

export interface PageBreadcrumbItem {
  readonly label: string;
  readonly href?: string | undefined;
}

export interface PageHeaderProps {
  /** Short page title (up to 4 words, no subtitle or explanatory paragraph). */
  title: ReactNode;
  /** Heading tag level; defaults to `h1`. */
  as?: "h1" | "h2" | undefined;
  /** Optional heading ID for skip links or aria-labelledby. */
  headingId?: string | undefined;
  /** Optional status badge or inline metadata beside the title. */
  status?: ReactNode | undefined;
  /** Optional breadcrumb trail shown above the title for drill-down pages. */
  breadcrumbs?: readonly PageBreadcrumbItem[] | undefined;
  /** Right-aligned controls (period picker, filter, primary action). */
  actions?: ReactNode | undefined;
  className?: string | undefined;
}

/**
 * Shared dashboard page header: short title on the left, controls and primary
 * action on the right, optional breadcrumbs and status badge.
 */
export function PageHeader({
  title,
  as = "h1",
  headingId,
  status,
  breadcrumbs,
  actions,
  className,
}: PageHeaderProps) {
  const HeadingTag = as;
  return (
    <header
      data-slot="page-header"
      className={cn("grid min-w-0 gap-2", className)}
    >
      {breadcrumbs && breadcrumbs.length > 0 && (
        <Breadcrumb>
          <BreadcrumbList>
            {breadcrumbs.map((crumb, index) => {
              const isLast = index === breadcrumbs.length - 1;
              return (
                <Fragment key={`${crumb.label}:${crumb.href ?? "current"}`}>
                  {index > 0 && <BreadcrumbSeparator />}
                  <BreadcrumbItem>
                    {!isLast && crumb.href ? (
                      <BreadcrumbLink href={crumb.href}>
                        {crumb.label}
                      </BreadcrumbLink>
                    ) : (
                      <BreadcrumbPage>{crumb.label}</BreadcrumbPage>
                    )}
                  </BreadcrumbItem>
                </Fragment>
              );
            })}
          </BreadcrumbList>
        </Breadcrumb>
      )}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <HeadingTag
            id={headingId}
            tabIndex={headingId ? -1 : undefined}
            className="m-0 min-w-0 font-bold tracking-tight text-[var(--ink)]"
          >
            {title}
          </HeadingTag>
          {status}
        </div>
        {actions && (
          <div
            data-slot="page-header-actions"
            className="flex flex-wrap items-center gap-2"
          >
            {actions}
          </div>
        )}
      </div>
    </header>
  );
}

export interface PageShellProps {
  header: ReactNode;
  /** Optional tab bar or sub-page navigation rendered directly under the header. */
  subNav?: ReactNode | undefined;
  /** Optional side menu rendered alongside the main content for multi-page sections. */
  sideMenu?: ReactNode | undefined;
  children: ReactNode;
  className?: string | undefined;
}

/**
 * Shared page layout shell combining PageHeader, optional tab bar or side menu,
 * and content spacing.
 */
export function PageShell({
  header,
  subNav,
  sideMenu,
  children,
  className,
}: PageShellProps) {
  return (
    <div
      data-slot="page-shell"
      className={cn("grid min-w-0 gap-[var(--space-4)]", className)}
    >
      {header}
      {subNav}
      {sideMenu ? (
        <div className="grid min-w-0 items-start gap-[var(--space-4)] md:grid-cols-[13rem_minmax(0,1fr)]">
          {sideMenu}
          <div className="grid min-w-0 gap-[var(--space-4)]">{children}</div>
        </div>
      ) : (
        <div className="grid min-w-0 gap-[var(--space-4)]">{children}</div>
      )}
    </div>
  );
}
