"use strict";

// These functions run in the disposable offline document. Treat every value
// returned (including DOM attributes) as untrusted input when back in Node.
function snapshot() {
  const links = document.querySelectorAll('link[rel~="canonical" i]');
  const scripts = document.querySelectorAll('script[type="application/ld+json" i]');
  if (links.length !== 1 || !scripts.length || scripts.length > 12) return null;
  const blocks = [];
  let remaining = 250_000;
  for (const script of scripts) {
    const text = script.textContent;
    remaining -= text.length;
    if (remaining < 0) return null;
    blocks.push(text);
  }
  return { href: links[0].getAttribute("href"), blocks };
}

function readDetails() {
  const fields = [];
  // Never click arbitrary controls, read account fields or harvest the page.
  // Native disclosure widgets only, and only their labelled, visible facts.
  for (const panel of [...document.querySelectorAll("details")].slice(0, 24)) {
    const heading = panel.querySelector(":scope > summary")?.textContent.trim();
    if (!/^(?:(?:product )?(?:specifications|details)|size (?:chart|guide)|care instructions|nutrition(?: facts)?|ingredients|return policy)$/i.test(heading) ||
        panel.closest("form, [hidden], [aria-hidden=true]")) continue;
    panel.open = true;
    const paragraphs = panel.querySelectorAll(":scope > p");
    if (/^(?:size (?:chart|guide)|care instructions|ingredients|return policy)$/i.test(heading) &&
        paragraphs.length === 1 && !paragraphs[0].children.length && paragraphs[0].getClientRects().length) {
      const value = paragraphs[0].innerText.trim();
      if (value.length <= 500) fields.push([heading, value]);
      if (fields.length === 32) break;
    }
    const labels = panel.querySelectorAll("dt, tr > th:first-child");
    for (const label of labels) {
      const value = label.nextElementSibling;
      if (!value?.matches("td,dd") || value.querySelector("input,textarea,select,script,style") ||
          !label.getClientRects().length || !value.getClientRects().length) continue;
      const key = label.innerText.trim();
      const text = value.innerText.trim();
      if (key.length <= 60 && text.length <= 500) fields.push([key, text]);
      if (fields.length === 32) break;
    }
    if (fields.length === 32) break;
  }
  return fields;
}

async function selectAndRead({ options, id, sku, price, image, status }) {
  const controls = () => Array.from(document.querySelectorAll('select:not([multiple]), input[type="radio"]'))
    .filter(el => !el.closest("[hidden],[aria-hidden=true]"));
  const axis = el => {
    const key = (el.getAttribute("data-option-name") || el.name || el.getAttribute("aria-label") || "")
      .trim().toLowerCase().replace(/^options?\[(.+)\]$/, "$1");
    return { colour: "color", flavour: "flavor", "pack size": "pack", "net weight": "weight" }[key] || key;
  };
  const undeclared = () => controls().some(el =>
    ["color", "size", "pack", "flavor", "weight"].includes(axis(el)) &&
    !options.some(opt => opt.name === axis(el)));
  if (undeclared()) return false;
  const choices = opt => {
    const group = controls().filter(el => axis(el) === opt.name);
    const matches = group.filter(el => {
      if (el.matches(":disabled")) return false;
      if (el.tagName === "INPUT") return el.value === opt.value;
      const targets = Array.from(el.options).filter(item => item.value === opt.value && !item.matches(":disabled"));
      return group.length === 1 && targets.length === 1;
    });
    return matches.length === 1 ? matches[0] : null;
  };
  const selected = (el, opt) => el && (el.tagName === "INPUT" ? el.checked : el.value === opt.value);
  // No clicks, links, form submits, key presses or page-supplied selectors.
  // Change native option values only. Inline scripts can update local markup.
  for (const opt of options) {
    const el = choices(opt);
    if (!el) return false;
    if (!selected(el, opt)) {
      if (el.tagName === "INPUT") el.checked = true;
      else el.value = opt.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
  const one = selector => {
    const matches = document.querySelectorAll(selector);
    return matches.length === 1 ? matches[0] : null;
  };
  const visible = el => el?.getClientRects().length && !el.closest("[hidden],[aria-hidden=true]") &&
    getComputedStyle(el).visibility === "visible";
  const read = () => {
    if (undeclared() || !options.every(opt => selected(choices(opt), opt))) return false;
    if (document.querySelectorAll("[data-variant-id]").length > 1 ||
        document.querySelectorAll('input[type="hidden"][name="id"]').length > 1) return false;
    const marker = one("[data-variant-id]");
    const identity = one('input[type="hidden"][name="id"]');
    const result = marker?.getAttribute("data-variant-id") ?? identity?.value;
    if (id !== result || (identity && identity.value !== id) ||
        (marker?.hasAttribute("data-sku") && marker.getAttribute("data-sku") !== sku)) return false;
    const photo = one('img[data-variant-image], img[itemprop="image"]');
    const amount = one('[data-variant-price], [itemprop="price"]');
    const stock = one('[data-variant-availability], [itemprop="availability"]');
    if (!visible(photo) || !visible(amount) || !visible(stock) || photo.src !== image) return false;
    const value = amount.innerText.trim().match(/^(?:₹|INR)\s*((?:\d{1,8}|\d{1,3}(?:,\d\d)*,\d{3})(?:\.\d{1,2})?)$/i);
    const stockText = stock.innerText.trim().toLowerCase();
    return !!value &&
      Number(value[1].replaceAll(",", "")) === Number(price) &&
      (status ? stockText === "in stock" : ["out of stock", "sold out"].includes(stockText));
  };
  // Local updates can arrive separately. Require two matching observations.
  let consistent = false;
  for (let i = 0; i < 10; i++) {
    await new Promise(resolve => setTimeout(resolve, 16));
    const ok = read();
    if (ok && consistent) return true;
    consistent = ok;
  }
  return false;
}

module.exports = { snapshot, readDetails, selectAndRead };
