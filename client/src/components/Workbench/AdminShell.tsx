import { useCallback, useEffect, useRef, useState } from "react";
import { useAdminKey } from "../../app/admin-key";
import { LogoutButton, ThemeToggleButton } from "../AppHeader";
import { AdminView } from "./AdminView";
import { ApiKeysPage } from "./ApiKeysPage";
import { adminRefusal, gateErrorFor } from "./admin-gate";
import { UnlockGate } from "./UnlockGate";
import { useModalDrawer } from "./use-modal-drawer";
import {
  ADMIN_NAV_GROUPS,
  CONTENT_HEADINGS,
  type AdminRoute,
} from "./admin-nav";

/**
 * The administrative area.
 *
 * The playground is the product and keeps its own header; this shell
 * belongs to the operator screens only. It owns the full-height collapsible
 * sidebar navigation (w-16 when collapsed, w-56 to w-60 when expanded),
 * the one management-key gate, and the lock/theme/logout controls that
 * sit in the main header.
 *
 * The gate lives here rather than in each screen for one reason: moving
 * between Provider credentials and API keys is one session, so one gate
 * covers the area and a 403 re-shows it from one place. The screens
 * assume a session and ask for nothing before the key is in hand.
 *
 * The main content container maintains the max-w-6xl (1152px) width
 * budget, while the sidebar spans the full height of the viewport with
 * an on-border toggle button.
 */
export function AdminShell({ route }: { route: AdminRoute }) {
  const { adminKey, unlock, lock } = useAdminKey();
  const [gateError, setGateError] = useState<string | null>(null);
  // Default to collapsed on tablet (< 1024px) to preserve table width, expanded on larger screens (>= 1024px)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const stored = localStorage.getItem("adminSidebarCollapsed");
        if (stored !== null) return stored === "true";
      } catch {
        // storage disabled or unavailable
      }
      return window.innerWidth < 1024;
    }
    return false;
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  // The drawer and the button that opens it. The drawer is a modal
  // surface below `md`: focus moves into it when it opens, Tab stays
  // inside it while it is open, and it goes back to the button that
  // opened it when it closes.
  const drawerRef = useRef<HTMLElement | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusOnCloseRef = useRef(true);

  const unlocked = adminKey !== null;

  // The collapsed rail is a desktop/tablet preference. The mobile drawer is
  // the only navigation on a small screen, so it stays expanded: collapsing
  // it would leave icon-only links with no label and no accessible name.
  const compactRail = sidebarCollapsed && !mobileMenuOpen;

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("adminSidebarCollapsed", String(next));
      } catch {
        // storage disabled or unavailable
      }
      return next;
    });
  }, []);

  // A page says the gate refused it. The session is over, so the shell
  // locks and explains itself on the gate — an error the operator cannot
  // see is not one they can act on.
  const reportGateRefusal = useCallback(
    (failure: unknown) => {
      const refusal = adminRefusal(failure);
      lock();
      setGateError(
        refusal
          ? gateErrorFor(refusal)
          : failure instanceof Error
            ? failure.message
            : String(failure)
      );
    },
    [lock]
  );

  const handleLock = useCallback(() => {
    // The provider owns the teardown: it drops the key and the cached
    // payloads together. The screen closes its own drawer: the key going
    // away is the signal it watches.
    lock();
    setGateError(null);
  }, [lock]);

  // Close the drawer. The hook hands focus back to the button that
  // opened it: the drawer is modal below `md`, so focus must not stay on
  // a link that has just left the screen.
  const closeMobileMenu = useCallback(() => setMobileMenuOpen(false), []);
  const openMobileMenu = useCallback(() => {
    restoreFocusOnCloseRef.current = true;
    setMobileMenuOpen(true);
  }, []);

  // Moving between spaces must not leave focus on the nav item; the
  // operator's next Tab should start from the screen they just opened.
  // A heading inside the locked panel is skipped: focusing an element in
  // a hidden subtree does nothing and would strand focus on the rail.
  useEffect(() => {
    const heading = document.getElementById(CONTENT_HEADINGS[route]);
    if (!heading || heading.closest(".hidden")) return;
    heading.focus();
    setMobileMenuOpen(false);
  }, [route, unlocked]);

  // Locking hides the panel the operator was in, so focus must not stay on
  // an element that has just left the screen: the gate is the next thing to
  // use, and the mobile drawer closes with the panel.
  const wasUnlockedRef = useRef(unlocked);
  useEffect(() => {
    if (wasUnlockedRef.current && !unlocked) {
      setMobileMenuOpen(false);
      document.getElementById("adminKey")?.focus();
    }
    wasUnlockedRef.current = unlocked;
  }, [unlocked]);

  // The drawer is a modal surface below `md`: focus moves into it, Tab
  // wraps inside it, Escape closes it. Above `md` the rail is ordinary
  // navigation, so none of this applies.
  useModalDrawer({
    open: mobileMenuOpen,
    drawerRef,
    returnFocusRef: menuButtonRef,
    restoreFocusRef: restoreFocusOnCloseRef,
    onClose: closeMobileMenu,
  });

  // Toggle the sidebar on Ctrl+B / Cmd+B. Escape belongs to the drawer
  // hook, which runs in the capture phase and stops it before the
  // workbench's document listener can clear the hash.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === "b" || e.key === "B")) {
        e.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [toggleSidebar]);

  return (
    <div
      id="adminShell"
      className="relative flex flex-col w-full min-h-screen bg-background text-text overflow-x-clip md:overflow-x-visible md:flex-row"
    >
      {/* Mobile Drawer Backdrop Scrim */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 bg-black/60 backdrop-blur-sm z-40 md:hidden transition-opacity"
          aria-hidden="true"
          onClick={closeMobileMenu}
        />
      )}

      {/* Full-height Collapsible Sidebar / Mobile Drawer */}
      <nav
        id="adminNav"
        ref={drawerRef}
        aria-label="Administration"
        role={mobileMenuOpen ? "dialog" : undefined}
        aria-modal={mobileMenuOpen ? true : undefined}
        tabIndex={-1}
        className={`fixed md:sticky top-0 bottom-0 left-0 h-screen flex flex-col flex-shrink-0 border-r border-border bg-[var(--card-bg)] transition-all duration-300 z-50 ${
          mobileMenuOpen
            ? "translate-x-0 shadow-2xl"
            : "-translate-x-full max-md:invisible md:visible md:translate-x-0"
        } ${compactRail ? "md:w-20" : "w-72 md:w-56 lg:w-60"}`}
      >
        {/*
          Collapse / expand handle. It straddles the rail border at mid
          height, the way a splitter does: a 44x44 pill so it meets the
          tap target minimum. Tablet and desktop only; below md the rail
          is an off-canvas drawer instead.
        */}
        <button
          type="button"
          className="group max-md:hidden md:flex absolute -right-4 top-1/2 -translate-y-1/2 z-[60] h-11 w-11 min-h-[44px] min-w-[44px] items-center justify-center rounded-full border border-border bg-[var(--card-bg)] text-text-light shadow-[0_4px_12px_rgba(0,0,0,0.4)] transition-colors duration-150 hover:border-primary/40 hover:text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          onClick={toggleSidebar}
          aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!sidebarCollapsed}
          aria-controls="adminNav"
          title={
            sidebarCollapsed
              ? "Expand sidebar (Ctrl+B)"
              : "Collapse sidebar (Ctrl+B)"
          }
        >
          <i
            className={`fa-solid fa-chevron-${sidebarCollapsed ? "right" : "left"} text-[10px] transition-colors duration-150`}
          />
        </button>

        {/*
          A skip link has to be a link, but the router owns the hash:
          following `#adminContent` would land on the generator, because
          an unknown fragment is not an admin route. The click is
          intercepted and focus moved instead, which is what the skip
          link was for.
        */}
        <a
          id="adminSkipLink"
          href="#adminContent"
          className="absolute -top-96 left-4 z-50 rounded bg-[var(--primary-dark)] px-4 py-3 min-h-[48px] h-12 text-white whitespace-nowrap focus:top-4 transition-[top] flex items-center justify-center text-sm font-medium font-semibold"
          onClick={(event) => {
            event.preventDefault();
            document.getElementById("adminContent")?.focus();
            setMobileMenuOpen(false);
          }}
        >
          Skip to content
        </a>

        {/* Brand Header */}
        <div
          className={`flex items-center px-3 py-4 border-b border-border/60 mb-2 ${
            compactRail ? "md:justify-center" : "justify-between gap-3"
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-primary text-white flex items-center justify-center flex-shrink-0">
              <i className="fa-solid fa-shield-halved text-sm" />
            </div>
            {(!sidebarCollapsed || mobileMenuOpen) && (
              <div className="flex flex-col min-w-0">
                <span className="text-sm font-bold truncate">Admin</span>
                <span className="text-[11px] text-text-light truncate">
                  Control Console
                </span>
              </div>
            )}
          </div>

          {/* Mobile Close Button */}
          <button
            type="button"
            className="md:hidden flex items-center justify-center w-10 h-10 min-h-[44px] min-w-[44px] rounded-lg text-text-light hover:text-text hover:bg-[var(--secondary)] transition-colors"
            onClick={closeMobileMenu}
            aria-label="Close menu"
          >
            <i className="fa-solid fa-xmark text-lg" />
          </button>
        </div>

        {/* Back to Playground */}
        <div className="relative px-2 mb-2 group/nav-item">
          <a
            id="adminNavPlayground"
            href="#"
            aria-label="Back to the playground"
            className={`flex items-center min-h-[48px] h-12 px-3 py-3 rounded-lg text-sm text-text-light hover:text-text hover:bg-[var(--secondary)] transition-colors duration-150 ${
              compactRail ? "md:justify-center" : "gap-3"
            }`}
            onClick={() => setMobileMenuOpen(false)}
          >
            <i className="fa-solid fa-arrow-left flex-shrink-0 w-4 text-center" />
            <span
              className={`flex-1 truncate ${!sidebarCollapsed ? "md:block" : "md:hidden"} max-md:block`}
            >
              Playground
            </span>
          </a>

          {sidebarCollapsed && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-full top-1/2 z-50 ml-4 hidden -translate-y-1/2 whitespace-nowrap rounded-md border border-border bg-[var(--text)] px-2.5 py-1.5 text-xs font-medium text-[var(--background)] shadow-[0_10px_25px_-5px_rgba(0,0,0,0.6)] md:group-hover/nav-item:block transition-opacity duration-150"
            >
              Playground
              <span className="absolute right-full top-1/2 -translate-y-1/2 border-5px border-transparent border-r-[var(--border)]" />
              <span className="absolute right-full top-1/2 -translate-y-1/2 border-4px border-transparent border-r-[var(--text)]" />
            </span>
          )}
        </div>

        {/* Section Divider */}
        <div className="mx-3 my-1 border-t border-border/60" />

        {/* Admin Spaces - Flat list of items. Deliberately not a scroll
            container: an overflow ancestor clips the collapsed-rail
            tooltips that sit outside the rail's own box. */}
        <div
          id="adminNavSpaces"
          className={`flex flex-col gap-1 px-2 flex-1 min-h-0${unlocked ? "" : " hidden"}`}
        >
          {ADMIN_NAV_GROUPS.flatMap((group) =>
            group.spaces.map((space) => {
              const active = space.route === route;
              return (
                <div key={space.route} className="relative group/nav-item">
                  <a
                    id={`adminNav-${space.route}`}
                    href={space.hash}
                    aria-current={active ? "page" : undefined}
                    aria-label={compactRail ? space.label : undefined}
                    onClick={() => setMobileMenuOpen(false)}
                    className={`flex items-center min-h-[48px] h-12 px-3 py-3 rounded-lg text-sm transition-colors duration-150 relative ${
                      compactRail ? "md:justify-center" : "gap-3"
                    } ${
                      active
                        ? "font-medium text-primary dark:text-primary-light bg-[rgba(var(--primary-rgb),0.12)]"
                        : "text-text-light hover:text-text hover:bg-[var(--secondary)]"
                    }`}
                  >
                    {active && (!sidebarCollapsed || mobileMenuOpen) && (
                      <div className="absolute left-0 top-1/2 -translate-y-1/2 w-1 h-5 bg-primary rounded-r" />
                    )}
                    <i
                      className={`fa-solid ${space.icon} flex-shrink-0 w-4 text-center ${
                        active
                          ? "text-primary dark:text-primary-light"
                          : "opacity-80"
                      }`}
                    />
                    {!compactRail && (
                      <span className="flex-1 truncate">{space.label}</span>
                    )}
                    {space.badge !== undefined &&
                      space.badge > 0 &&
                      (!sidebarCollapsed || mobileMenuOpen) && (
                        <span className="text-xs font-semibold px-1.5 py-0.5 rounded-full bg-primary/20 text-primary dark:text-primary-light">
                          {space.badge}
                        </span>
                      )}
                  </a>

                  {sidebarCollapsed && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute left-full top-1/2 z-50 ml-4 hidden -translate-y-1/2 whitespace-nowrap rounded-md border border-border bg-[var(--text)] px-2.5 py-1.5 text-xs font-medium text-[var(--background)] shadow-[0_10px_25px_-5px_rgba(0,0,0,0.6)] md:group-hover/nav-item:block transition-opacity duration-150"
                    >
                      {space.label}
                      <span className="absolute right-full top-1/2 -translate-y-1/2 border-5px border-transparent border-r-[var(--border)]" />
                      <span className="absolute right-full top-1/2 -translate-y-1/2 border-4px border-transparent border-r-[var(--text)]" />
                    </span>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Bottom utility: Lock admin session */}
        <div className="relative p-2 mt-auto border-t border-border/60 group/nav-item">
          <button
            id="adminLock"
            type="button"
            aria-label="Lock the administrative area"
            className={`w-full flex items-center min-h-[48px] h-12 px-3 py-3 rounded-lg text-sm text-text-light hover:text-text hover:bg-[var(--secondary)] transition-colors duration-150 ${
              compactRail ? "md:justify-center" : "gap-3"
            }${unlocked ? "" : " hidden"}`}
            onClick={() => {
              setMobileMenuOpen(false);
              handleLock();
            }}
          >
            <i className="fa-solid fa-lock flex-shrink-0 w-4 text-center" />
            {!compactRail && <span className="flex-1 text-left">Lock</span>}
          </button>

          {sidebarCollapsed && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-full top-1/2 z-50 ml-4 hidden -translate-y-1/2 whitespace-nowrap rounded-md border border-border bg-[var(--text)] px-2.5 py-1.5 text-xs font-medium text-[var(--background)] shadow-[0_10px_25px_-5px_rgba(0,0,0,0.6)] md:group-hover/nav-item:block transition-opacity duration-150"
            >
              Lock
              <span className="absolute right-full top-1/2 -translate-y-1/2 border-5px border-transparent border-r-[var(--border)]" />
              <span className="absolute right-full top-1/2 -translate-y-1/2 border-4px border-transparent border-r-[var(--text)]" />
            </span>
          )}
        </div>
      </nav>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 min-h-screen bg-background">
        {/* Top Navbar */}
        <header className="flex items-center justify-between gap-4 px-4 sm:px-6 py-4 pt-safe-top border-b border-border bg-[var(--background)] sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            {/* Mobile Hamburger Trigger */}
            <button
              type="button"
              ref={menuButtonRef}
              className="md:hidden flex items-center justify-center w-10 h-10 min-h-[44px] min-w-[44px] rounded-lg text-text hover:bg-[var(--secondary)] transition-colors border border-border"
              onClick={openMobileMenu}
              aria-label="Open menu"
              aria-expanded={mobileMenuOpen}
              aria-controls="adminNav"
            >
              <i className="fa-solid fa-bars text-base" />
            </button>

            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <span className="text-lg sm:text-xl font-bold truncate min-w-0">
                Cloudflare Image MCP
              </span>
              <span className="text-xs font-medium px-2.5 py-0.5 rounded-full bg-primary/10 text-primary dark:text-primary-light border border-primary/20 whitespace-nowrap flex-shrink-0">
                Administration
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            <ThemeToggleButton id="themeToggleAdmin" />
            <LogoutButton id="logoutButtonAdmin" />
          </div>
        </header>

        {/* Main Content Container. A div, not a <main>: the screen below
            is the page's main landmark, and two nested main landmarks are
            invalid HTML. */}
        <div className="flex-1 p-4 sm:p-6 overflow-y-auto">
          <div className="max-w-6xl mx-auto w-full">
            <div id="adminContent" className="min-w-0" tabIndex={-1}>
              {route === "admin" ? (
                <AdminView onGateRefusal={reportGateRefusal} />
              ) : (
                <ApiKeysPage onGateRefusal={reportGateRefusal} />
              )}

              <UnlockGate
                key={unlocked ? "unlocked" : "locked"}
                hidden={unlocked}
                error={gateError}
                onUnlock={(key) => {
                  setGateError(null);
                  unlock(key);
                }}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
