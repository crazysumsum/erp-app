import { nextTick, onBeforeUnmount } from "vue";

export function useDialogFocus() {
  const owned = new Set();
  let open = false;

  function beforeShow() {
    open = true;
    const source = document.activeElement?.closest('[role="dialog"]');
    // QDialog first records the trigger, then blurs it. Preserve that order.
    nextTick(() => {
      if (!open) return;
      for (const el of [document.getElementById("app"), source]) {
        if (el && !el.hasAttribute("inert")) {
          el.setAttribute("inert", "");
          owned.add(el);
        }
      }
    });
  }

  function beforeHide() {
    open = false;
    for (const el of owned) el.removeAttribute("inert");
    owned.clear();
  }

  function wrapTab(event) {
    if (!open || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const dialog = event.currentTarget;
    const stops = [...dialog.querySelectorAll("a[href], button, input, select, textarea, [tabindex]")]
      .filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[inert]") &&
        el.getClientRects().length && getComputedStyle(el).visibility === "visible");
    const active = dialog.ownerDocument.activeElement;
    const edge = event.shiftKey ? stops[0] : stops.at(-1);
    if (active !== edge && stops.includes(active)) return;
    event.preventDefault();
    const target = event.shiftKey ? stops.at(-1) : stops[0];
    target?.focus();
  }

  onBeforeUnmount(beforeHide);
  return { beforeShow, beforeHide, wrapTab };
}
