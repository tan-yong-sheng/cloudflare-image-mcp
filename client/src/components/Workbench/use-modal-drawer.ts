import { useEffect, useRef, type RefObject } from "react";

/**
 * The behaviour a modal drawer needs below the breakpoint where it is the
 * only navigation.
 *
 * The admin rail is ordinary navigation at `md` and up, but below `md` it
 * is an off-canvas drawer over a scrim. A drawer that only translates is
 * not a dialog: focus stays on the header behind it, Tab walks out of it,
 * and Escape reaches whatever else is listening. This hook gives the open
 * drawer dialog semantics for as long as it is open — focus moves into
 * it, Tab wraps inside it, Escape closes it, and closing hands focus back
 * to the control that opened it when focus is still in the drawer (or has
 * fallen back to body). If the shell has already moved focus to page
 * content, the hook leaves that intentional destination alone.
 *
 * It is deliberately not a general focus trap: it knows about one drawer,
 * one scrim and one return target, which is the whole of what this shell
 * has.
 */
export function useModalDrawer({
  open,
  drawerRef,
  returnFocusRef,
  restoreFocusRef,
  onClose,
}: {
  open: boolean;
  drawerRef: RefObject<HTMLElement | null>;
  returnFocusRef: RefObject<HTMLElement | null>;
  restoreFocusRef: { current: boolean };
  onClose: () => void;
}) {
  // Moving focus in, containing Tab, and handling Escape are one concern:
  // they are all about the drawer being the only thing on screen. The
  // effect re-runs when the drawer opens or closes, never per render.
  useEffect(() => {
    if (!open) return;
    const drawer = drawerRef.current;
    if (!drawer) return;

    const focusables = () =>
      Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter(
        (el) => el.offsetParent !== null || el === document.activeElement
      );

    const first = focusables()[0];
    (first ?? drawer).focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // Capture phase, and stop the event here: the workbench listens on
        // `document` in the bubble phase and clears the hash on Escape,
        // which would leave the admin area and lock the management key
        // instead of only closing the drawer.
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const firstItem = items[0];
      const lastItem = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === firstItem || active === drawer)) {
        event.preventDefault();
        lastItem.focus();
      } else if (!event.shiftKey && active === lastItem) {
        event.preventDefault();
        firstItem.focus();
      }
    };

    drawer.addEventListener("keydown", onKeyDown, true);
    return () => drawer.removeEventListener("keydown", onKeyDown, true);
  }, [open, drawerRef, onClose]);

  // A drawer that was opened below md must stop being modal if the
  // viewport crosses into the desktop rail. The current nav item stays
  // visible there, so closing for this reason must not return focus to the
  // now-hidden menu button.
  useEffect(() => {
    if (!open) return;
    const media = window.matchMedia?.("(min-width: 768px)");
    if (!media) return;
    const onBreakpointChange = (event: MediaQueryListEvent) => {
      if (!event.matches) return;
      const drawer = drawerRef.current;
      const active = document.activeElement;
      if (
        drawer &&
        active instanceof HTMLElement &&
        drawer.contains(active) &&
        active.offsetParent === null
      ) {
        const currentSpace = drawer.querySelector<HTMLElement>(
          '[aria-current="page"]'
        );
        const visibleTarget =
          currentSpace && currentSpace.offsetParent !== null
            ? currentSpace
            : Array.from(
                drawer.querySelectorAll<HTMLElement>(
                  'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
                )
              ).find((item) => item !== active && item.offsetParent !== null);
        visibleTarget?.focus();
      }
      restoreFocusRef.current = false;
      onClose();
    };
    media.addEventListener("change", onBreakpointChange);
    return () => media.removeEventListener("change", onBreakpointChange);
  }, [open, onClose, restoreFocusRef]);

  // Return focus only while focus is still in the drawer or has fallen
  // back to body. If the shell already moved focus elsewhere (for example,
  // to a content heading after a route change), preserve that destination.
  // This avoids stealing focus from content the operator has just opened.
  const wasOpen = useRef(open);
  useEffect(() => {
    const drawer = drawerRef.current;
    if (
      wasOpen.current &&
      !open &&
      restoreFocusRef.current &&
      drawer &&
      (drawer.contains(document.activeElement) ||
        document.activeElement === document.body)
    ) {
      returnFocusRef.current?.focus();
    }
    restoreFocusRef.current = true;
    wasOpen.current = open;
  }, [open, drawerRef, returnFocusRef, restoreFocusRef]);
}
