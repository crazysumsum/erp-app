import { onUnmounted, watch } from "vue";

export function useInventoryDialogFocus(isOpen) {
  let background;
  function releaseBackground() {
    background?.removeAttribute("inert");
    background = null;
  }
  watch(isOpen, open => {
    if (!open) {
      releaseBackground();
      return;
    }
    // These QDialogs are teleported outside #app, including their nested select menus.
    const app = document.getElementById("app");
    if (app && !app.hasAttribute("inert")) {
      app.setAttribute("inert", "");
      background = app;
    }
  });
  onUnmounted(releaseBackground);

  return function wrapTab(event) {
    if (!isOpen() || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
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
  };
}
