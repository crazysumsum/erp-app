// Parse in an inert template. Never attach vendor nodes to the ERP document.
const elements = new Set(
  "div span main header footer section article table thead tbody tfoot tr th td colgroup col p br hr h1 h2 h3 h4 h5 h6 b i strong small em pre ul ol li style img".split(
    " "
  )
);
const attributes = new Set("class id style alt width height colspan rowspan align dir lang".split(" "));

export function showWaybill(container, html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const node of template.content.querySelectorAll("*")) {
    if (node.namespaceURI !== "http://www.w3.org/1999/xhtml" || !elements.has(node.localName)) {
      node.remove();
      continue;
    }
    for (const attr of [...node.attributes]) {
      if (attributes.has(attr.name)) continue;
      if (node.localName === "img" && attr.name === "src" && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(attr.value))
        continue;
      node.removeAttribute(attr.name);
    }
  }
  const frame = document.createElement("iframe");
  frame.title = "HKTVmall 運單";
  // Parent needs print() access. Scripts, forms, popups and navigation stay sandboxed.
  frame.setAttribute("sandbox", "allow-same-origin allow-modals");
  frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">${template.innerHTML}`;
  return new Promise((resolve) => {
    frame.onload = () => resolve(() => frame.contentWindow.print());
    container.replaceChildren(frame);
  });
}
