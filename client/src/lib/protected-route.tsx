import type { ComponentType } from "react";
import { useAuth } from "@/hooks/use-auth";
import { Redirect, Route } from "wouter";
import { LogoLoader } from "@/components/brand/LogoLoader";

/** The address in the browser bar, with query and hash; the pattern as a fallback. */
function currentAddress(fallback: string): string {
  if (typeof window === "undefined") return fallback;
  const { pathname, search, hash } = window.location;
  return `${pathname}${search}${hash}`;
}

// DEMO MODE: Set to true to bypass auth for all pages
const DEMO_MODE = import.meta.env.VITE_DEMO_MODE === "true";

export function ProtectedRoute({
  path,
  component: Component,
}: {
  path: string;
  component: ComponentType;
}) {
  const { user, isLoading } = useAuth();

  if (DEMO_MODE) {
    // Bypass auth in demo mode
    return <Route path={path} component={Component as ComponentType<any>} />;
  }

  if (isLoading) {
    return (
      <Route path={path}>
        <div className="flex items-center justify-center min-h-screen">
          <LogoLoader className="h-12 w-auto text-kyanos" />
        </div>
      </Route>
    );
  }

  if (!user) {
    // Return to the address actually opened (/proposals/42?tab=vote), not the
    // route pattern (/proposals/:id): sending the pattern meant a shared link
    // was lost at sign-in and the person had to find it again.
    return (
      <Route path={path}>
        <Redirect to={`/auth?returnTo=${encodeURIComponent(currentAddress(path))}`} />
      </Route>
    );
  }

  return <Route path={path} component={Component as ComponentType<any>} />;
}
