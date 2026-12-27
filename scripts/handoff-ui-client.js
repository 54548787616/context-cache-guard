/**
 * Context & Cache Guard - Composer Handoff Button & Click-Point Confirmation Popover
 *
 * Pure browser script injected into Antigravity main window via CDP (zero-ASAR, open Shadow DOM).
 * - Anchors immediately to the left of the composer quota bar (`#ag-prism-pulse-bar` or
 *   `#ag-usage-monitor-capsule[data-dock="composer"]`), falling back before the footer right group.
 * - Click pops a compact confirmation button right at the click coordinates inside a top-level
 *   `document.body` portal so no ancestor `overflow: hidden` can clip it.
 * - Confirm triggers `/handoff` in the active conversation without disrupting Prompt Cache:
 *   1) When the composer is empty, prefers native Composer submission so Antigravity constructs
 *      the exact full `cascadeConfig` & `customAgentSpec` natively (zero protocol drift).
 *   2) When the composer has an unsent draft (or native submit is unavailable while running),
 *      clones the full `userConfig` + `userAgentSpec` from the latest `USER_INPUT` step (or
 *      passively captured host `sendUserCascadeMessage` payload) and sends via Fiber RPC.
 *   3) Hard safety guard: NEVER sends a stripped `{ plannerConfig: { planModel } }` payload
 *      that would wipe session config and invalidate Prompt Cache.
 */
(function (root) {
  'use strict';
  const G = root || (typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : null);
  if (!G || !G.document) return;

  const doc = G.document;
  const VERSION = '1.0.2';
  const HOST_ID = 'ccg-handoff-host';
  const PORTAL_ID = 'ccg-handoff-portal';
  const GLOBAL_KEY = '__ccgHandoffUi';
  const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const OWNER = typeof G.__ccgHandoffInjectOwner === 'string' && G.__ccgHandoffInjectOwner
    ? G.__ccgHandoffInjectOwner
    : 'standalone';
  const REV = typeof G.__ccgHandoffInjectRev === 'string' && G.__ccgHandoffInjectRev
    ? G.__ccgHandoffInjectRev
    : '';

  // If same version, revision, and owner are already live, just sync position.
  const prev = G[GLOBAL_KEY];
  if (prev && prev.version === VERSION && prev.owner === OWNER && (prev.rev || '') === REV) {
    try { prev.sync?.(); } catch {}
    return;
  }
  if (prev && typeof prev.dispose === 'function') {
    try { prev.dispose(true); } catch {}
  }

  const NO_TRANSLATE_ATTRS = [
    ['translate', 'no'],
    ['data-no-translate', 'true'],
    ['data-ag-no-i18n', '1'],
    ['data-ag-localization-skip', 'true'],
    ['data-antigravity-zh-skip', '1'],
    ['data-agi18n-ignore', 'true'],
  ];

  const EXCLUDED_ANCESTOR_SEL = [
    '[data-side-panel-focus-scope="true"]',
    '[data-testid="side-question-panel"]',
    '[data-testid="subagent-tab-conversation"]',
    '[role="dialog"]',
    '[aria-modal="true"]',
  ].join(',');

  const FOOTER_SEL = '.agy-composer-footer, [class*="@container/input-footer"]';
  const CONV_SEL = '[data-testid="conversation-view"]';
  const BOX_SEL = '[data-testid="agent-input-box"]';
  const EDITOR_SEL = '[data-lexical-editor="true"], [contenteditable="true"], textarea';
  const SEND_SEL = '[data-testid="input-send-button"], [data-testid="send-button"], [data-testid="agent-input-box"] button[type="submit"]';
  const SLASH_OPT_SEL = '[id^="typeahead-item-"][role="option"], [role="listbox"] [role="option"], [data-testid="slash-command-menu"] [role="option"]';

  function markNoTranslate(el) {
    if (!el || !el.setAttribute) return el;
    for (const [k, v] of NO_TRANSLATE_ATTRS) el.setAttribute(k, v);
    return el;
  }

  function safe(fn) {
    try { return fn(); } catch { return undefined; }
  }

  function isVisible(el) {
    if (!el || el.hidden === true || el.isConnected === false) return false;
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) return false;
    const cs = safe(() => G.getComputedStyle(el));
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0)) return false;
    const r = safe(() => el.getBoundingClientRect());
    return Boolean(r && r.width > 0 && r.height > 0);
  }

  function isExcludedComposer(el) {
    return Boolean(el && el.closest?.(EXCLUDED_ANCESTOR_SEL));
  }

  function detectDarkTheme() {
    const de = doc.documentElement;
    if (!de) return false;
    if (de.classList?.contains('dark') || de.classList?.contains('theme-dark')) return true;
    if (de.classList?.contains('theme-light')) return false;
    const dataTheme = String(de.getAttribute('data-theme') || de.getAttribute('data-color-scheme') || '').toLowerCase();
    if (dataTheme.includes('dark')) return true;
    if (dataTheme.includes('light')) return false;
    const bg = safe(() => G.getComputedStyle(doc.body || de).backgroundColor) || '';
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!m) return false;
    const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
    return lum < 0.45;
  }

  const HOST_CSS = `
    :host {
      --ccg-accent: var(--ag-prism-accent, #2563eb);
      --ccg-accent-soft: var(--ag-prism-accent-soft, rgba(37, 99, 235, 0.1));
      --ccg-accent-border: var(--ag-prism-accent-border, rgba(37, 99, 235, 0.3));
      --ccg-fg: var(--ag-prism-text-secondary, #334155);
      --ccg-fg-hover: var(--ag-prism-text-primary, #0f172a);
      --ccg-ico: color-mix(in srgb, var(--ccg-accent) 78%, var(--ccg-fg));
      --ccg-bg: linear-gradient(180deg, rgba(255, 255, 255, 0.88) 0%, rgba(238, 243, 250, 0.66) 100%);
      --ccg-bg-hover: linear-gradient(180deg, color-mix(in srgb, var(--ccg-accent) 7%, #ffffff) 0%, color-mix(in srgb, var(--ccg-accent) 11%, #f1f5fb) 100%);
      --ccg-border: var(--ag-prism-border-default, rgba(15, 23, 42, 0.13));
      --ccg-border-hover: var(--ccg-accent-border);
      --ccg-sheen: var(--ag-prism-glass-sheen, rgba(255, 255, 255, 0.94));
      --ccg-shadow: inset 0 1px 0 var(--ccg-sheen), 0 1px 2px rgba(15, 23, 42, 0.045);
      --ccg-shadow-hover: inset 0 1px 0 rgba(255, 255, 255, 0.96), 0 3px 10px -4px color-mix(in srgb, var(--ccg-accent) 34%, transparent);
      --ccg-open-bg: linear-gradient(180deg, color-mix(in srgb, var(--ccg-accent) 10%, #ffffff) 0%, color-mix(in srgb, var(--ccg-accent) 15%, #eef3fb) 100%);
      --ccg-open-fg: color-mix(in srgb, var(--ccg-accent) 88%, #0f172a);
      --ccg-open-ring: 0 0 0 2px color-mix(in srgb, var(--ccg-accent) 14%, transparent);
      display: inline-flex;
      align-items: center;
      flex: 0 0 auto;
      height: 24px;
      margin: 0 2px 0 0;
      padding: 0;
      align-self: center;
      vertical-align: middle;
      -webkit-app-region: no-drag;
      user-select: none;
      pointer-events: auto;
      font-family: "Google Sans Flex", "Google Sans", Inter, system-ui, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 11px;
      line-height: 16px;
      box-sizing: border-box;
    }
    :host([data-theme="dark"]) {
      --ccg-accent: var(--ag-prism-accent, #60a5fa);
      --ccg-accent-soft: var(--ag-prism-accent-soft, rgba(96, 165, 250, 0.16));
      --ccg-accent-border: var(--ag-prism-accent-border, rgba(96, 165, 250, 0.36));
      --ccg-fg: var(--ag-prism-text-secondary, rgba(226, 232, 240, 0.8));
      --ccg-fg-hover: var(--ag-prism-text-primary, #f8fafc);
      --ccg-ico: color-mix(in srgb, var(--ccg-accent) 84%, var(--ccg-fg));
      --ccg-bg: linear-gradient(180deg, rgba(255, 255, 255, 0.085) 0%, rgba(255, 255, 255, 0.04) 100%);
      --ccg-bg-hover: linear-gradient(180deg, color-mix(in srgb, var(--ccg-accent) 16%, rgba(255, 255, 255, 0.08)) 0%, color-mix(in srgb, var(--ccg-accent) 11%, rgba(255, 255, 255, 0.04)) 100%);
      --ccg-border: var(--ag-prism-border-default, rgba(226, 232, 240, 0.15));
      --ccg-border-hover: var(--ccg-accent-border);
      --ccg-sheen: var(--ag-prism-glass-sheen, rgba(255, 255, 255, 0.1));
      --ccg-shadow: inset 0 1px 0 var(--ccg-sheen), 0 1px 3px rgba(0, 0, 0, 0.24);
      --ccg-shadow-hover: inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 3px 12px -4px color-mix(in srgb, var(--ccg-accent) 38%, transparent);
      --ccg-open-bg: linear-gradient(180deg, color-mix(in srgb, var(--ccg-accent) 22%, rgba(255, 255, 255, 0.08)) 0%, color-mix(in srgb, var(--ccg-accent) 15%, rgba(255, 255, 255, 0.04)) 100%);
      --ccg-open-fg: color-mix(in srgb, var(--ccg-accent) 72%, #f8fafc);
      --ccg-open-ring: 0 0 0 2px color-mix(in srgb, var(--ccg-accent) 20%, transparent);
    }
    *, *::before, *::after { box-sizing: border-box; }
    .ccg-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 22px;
      padding: 0 8px 0 6.5px;
      margin: 0;
      border-radius: 999px;
      border: 1px solid var(--ccg-border);
      background: var(--ccg-bg);
      box-shadow: var(--ccg-shadow);
      color: var(--ccg-fg);
      font: inherit;
      font-weight: 500;
      letter-spacing: 0.015em;
      cursor: pointer;
      white-space: nowrap;
      outline: none;
      transition: background 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms ease, border-color 150ms ease, box-shadow 150ms ease, opacity 150ms ease;
    }
    .ccg-btn:hover:not(:disabled) {
      background: var(--ccg-bg-hover);
      border-color: var(--ccg-border-hover);
      box-shadow: var(--ccg-shadow-hover);
      color: var(--ccg-fg-hover);
    }
    .ccg-btn[aria-expanded="true"] {
      background: var(--ccg-open-bg);
      color: var(--ccg-open-fg);
      border-color: var(--ccg-accent-border);
      box-shadow: var(--ccg-shadow-hover), var(--ccg-open-ring);
    }
    .ccg-btn:focus-visible {
      border-color: var(--ccg-accent-border);
      box-shadow: var(--ccg-shadow), var(--ccg-open-ring);
    }
    .ccg-btn:active:not(:disabled) {
      transform: translateY(0.5px);
    }
    .ccg-btn:disabled {
      opacity: 0.58;
      cursor: wait;
      color: var(--ccg-accent);
    }
    .ccg-ico {
      width: 11.5px;
      height: 11.5px;
      flex: 0 0 auto;
      display: block;
      color: var(--ccg-ico);
      transition: color 150ms ease;
    }
    .ccg-btn:hover:not(:disabled) .ccg-ico,
    .ccg-btn[aria-expanded="true"] .ccg-ico {
      color: var(--ccg-accent);
    }
    .ccg-lbl {
      display: inline-block;
      line-height: 14px;
    }
  `;

  const PORTAL_CSS = `
    :host {
      --ccg-accent: var(--ag-prism-accent, #2563eb);
      --ccg-card-bg: var(--ag-prism-bg-popover, rgba(255, 255, 255, 0.96));
      --ccg-card-border: var(--ag-prism-border-default, rgba(15, 23, 42, 0.13));
      --ccg-sheen: var(--ag-prism-glass-sheen, rgba(255, 255, 255, 0.85));
      --ccg-blur: var(--ag-prism-glass-blur, 16px);
      --ccg-card-shadow: inset 0 1px 0 var(--ccg-sheen), var(--ag-prism-shadow-popover, 0 14px 36px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.06));
      --ccg-text: var(--ag-prism-text-primary, #0f172a);
      --ccg-muted: var(--ag-prism-text-muted, rgba(15, 23, 42, 0.58));
      --ccg-cancel-bg: var(--ag-prism-bg-pill, rgba(15, 23, 42, 0.055));
      --ccg-cancel-hover: var(--ag-prism-bg-hover, rgba(15, 23, 42, 0.1));
      --ccg-cancel-fg: var(--ag-prism-text-secondary, rgba(15, 23, 42, 0.78));
      --ccg-cancel-border: var(--ag-prism-border-subtle, rgba(15, 23, 42, 0.08));
      --ccg-primary-bg: linear-gradient(180deg, color-mix(in srgb, var(--ccg-accent) 88%, #ffffff) 0%, var(--ccg-accent) 100%);
      --ccg-primary-hover: linear-gradient(180deg, color-mix(in srgb, var(--ccg-accent) 94%, #ffffff) 0%, color-mix(in srgb, var(--ccg-accent) 88%, #0f172a) 100%);
      --ccg-primary-fg: #ffffff;
      --ccg-primary-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28), 0 3px 10px -3px color-mix(in srgb, var(--ccg-accent) 52%, transparent);
      --ccg-warn-bg: rgba(217, 119, 6, 0.1);
      --ccg-warn-border: rgba(217, 119, 6, 0.22);
      --ccg-warn-fg: #b45309;
      --ccg-dot: var(--ccg-accent);
      font-family: "Google Sans Flex", "Google Sans", Inter, system-ui, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 12px;
      line-height: 1.4;
    }
    :host([data-theme="dark"]) {
      --ccg-accent: var(--ag-prism-accent, #60a5fa);
      --ccg-card-bg: var(--ag-prism-bg-popover, rgba(22, 26, 35, 0.94));
      --ccg-card-border: var(--ag-prism-border-default, rgba(226, 232, 240, 0.16));
      --ccg-sheen: var(--ag-prism-glass-sheen, rgba(255, 255, 255, 0.1));
      --ccg-card-shadow: inset 0 1px 0 var(--ccg-sheen), var(--ag-prism-shadow-popover, 0 18px 44px rgba(0, 0, 0, 0.48));
      --ccg-text: var(--ag-prism-text-primary, #f1f5f9);
      --ccg-muted: var(--ag-prism-text-muted, rgba(226, 232, 240, 0.62));
      --ccg-cancel-bg: var(--ag-prism-bg-pill, rgba(248, 250, 252, 0.08));
      --ccg-cancel-hover: var(--ag-prism-bg-hover, rgba(248, 250, 252, 0.14));
      --ccg-cancel-fg: var(--ag-prism-text-secondary, rgba(241, 245, 249, 0.86));
      --ccg-cancel-border: var(--ag-prism-border-subtle, rgba(226, 232, 240, 0.1));
      --ccg-primary-bg: linear-gradient(180deg, color-mix(in srgb, var(--ccg-accent) 90%, #ffffff) 0%, var(--ccg-accent) 100%);
      --ccg-primary-hover: linear-gradient(180deg, var(--ccg-accent) 0%, color-mix(in srgb, var(--ccg-accent) 82%, #000000) 100%);
      --ccg-warn-bg: rgba(245, 158, 11, 0.16);
      --ccg-warn-border: rgba(245, 158, 11, 0.28);
      --ccg-warn-fg: #fcd34d;
    }
    *, *::before, *::after { box-sizing: border-box; }
    .ccg-pop {
      position: fixed;
      left: 0;
      top: 0;
      pointer-events: auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-width: 190px;
      max-width: 256px;
      padding: 11px 11px 10px;
      border-radius: 12px;
      background: var(--ccg-card-bg);
      border: 1px solid var(--ccg-card-border);
      box-shadow: var(--ccg-card-shadow);
      backdrop-filter: blur(var(--ccg-blur)) saturate(140%);
      -webkit-backdrop-filter: blur(var(--ccg-blur)) saturate(140%);
      color: var(--ccg-text);
      transform-origin: center bottom;
      animation: ccg-pop-in 140ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .ccg-pop[data-placement="bottom"] {
      transform-origin: center top;
    }
    @keyframes ccg-pop-in {
      from { opacity: 0; transform: translateY(4px) scale(0.96); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @media (prefers-reduced-motion: reduce) {
      .ccg-pop { animation: none; }
    }
    .ccg-title {
      font-size: 12px;
      font-weight: 600;
      color: var(--ccg-text);
      margin: 0;
      line-height: 16px;
    }
    .ccg-sub {
      font-size: 11px;
      color: var(--ccg-muted);
      margin: -4px 0 0;
      line-height: 15px;
    }
    .ccg-warn {
      font-size: 11px;
      line-height: 15px;
      padding: 4px 7px;
      border-radius: 7px;
      border: 1px solid var(--ccg-warn-border);
      background: var(--ccg-warn-bg);
      color: var(--ccg-warn-fg);
    }
    .ccg-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 6px;
    }
    .ccg-act {
      height: 26px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid transparent;
      font: inherit;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
      transition: background 140ms ease, border-color 140ms ease, box-shadow 140ms ease, opacity 140ms ease;
    }
    .ccg-act:focus-visible {
      outline: 2px solid color-mix(in srgb, var(--ccg-accent) 45%, transparent);
      outline-offset: 1px;
    }
    .ccg-cancel {
      background: var(--ccg-cancel-bg);
      border-color: var(--ccg-cancel-border);
      color: var(--ccg-cancel-fg);
    }
    .ccg-cancel:hover:not(:disabled) {
      background: var(--ccg-cancel-hover);
    }
    .ccg-confirm {
      background: var(--ccg-primary-bg);
      color: var(--ccg-primary-fg);
      box-shadow: var(--ccg-primary-shadow);
    }
    .ccg-confirm:hover:not(:disabled) {
      background: var(--ccg-primary-hover);
    }
    .ccg-act:disabled {
      opacity: 0.6;
      cursor: wait;
    }
    .ccg-toast {
      position: fixed;
      left: 50%;
      bottom: 84px;
      transform: translateX(-50%);
      pointer-events: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 500;
      color: var(--ccg-text);
      background: var(--ccg-card-bg);
      border: 1px solid var(--ccg-card-border);
      box-shadow: var(--ccg-card-shadow);
      backdrop-filter: blur(var(--ccg-blur)) saturate(140%);
      -webkit-backdrop-filter: blur(var(--ccg-blur)) saturate(140%);
      white-space: nowrap;
      animation: ccg-toast-in 150ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .ccg-toast::before {
      content: "";
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--ccg-dot);
      flex: 0 0 auto;
    }
    .ccg-toast[data-tone="ok"]::before { background: var(--ag-prism-status-success, #10b981); }
    .ccg-toast[data-tone="warn"]::before { background: var(--ag-prism-status-warning, #d97706); }
    .ccg-toast[data-tone="err"]::before { background: var(--ag-prism-status-error, #dc2626); }
    @keyframes ccg-toast-in {
      from { opacity: 0; transform: translate(-50%, 6px); }
      to { opacity: 1; transform: translate(-50%, 0); }
    }
  `;

  function createSvgIcon() {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ccg-ico');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    // Compact relay / handoff arrow icon (outgoing tab transfer)
    const p1 = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    p1.setAttribute('d', 'M7 3H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13h7a1.5 1.5 0 0 0 1.5-1.5V9');
    const p2 = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    p2.setAttribute('d', 'M9.5 2.5h4v4');
    const p3 = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    p3.setAttribute('d', 'M13.5 2.5L7.5 8.5');
    svg.append(p1, p2, p3);
    return svg;
  }

  let disposed = false;
  let popoverOpen = false;
  let inFlight = false;
  let popEl = null;
  let toastEl = null;
  let toastTimer = null;
  let syncRaf = 0;
  let retryTimer = null;
  let mutObs = null;
  let themeObs = null;

  // Build composer button host
  const host = markNoTranslate(doc.createElement('div'));
  host.id = HOST_ID;
  host.setAttribute('data-ccg-handoff', '1');
  const hostShadow = host.attachShadow({ mode: 'open' });
  const hostStyle = doc.createElement('style');
  hostStyle.textContent = HOST_CSS;
  const triggerBtn = doc.createElement('button');
  triggerBtn.type = 'button';
  triggerBtn.className = 'ccg-btn';
  triggerBtn.setAttribute('aria-haspopup', 'dialog');
  triggerBtn.setAttribute('aria-expanded', 'false');
  triggerBtn.setAttribute('title', '执行 /handoff：生成交接文档并在同项目开启新会话');
  triggerBtn.appendChild(createSvgIcon());
  const btnLabel = doc.createElement('span');
  btnLabel.className = 'ccg-lbl';
  btnLabel.textContent = 'Handoff';
  triggerBtn.appendChild(btnLabel);
  hostShadow.append(hostStyle, triggerBtn);

  // Build body portal for popover & toast (immune to overflow: hidden)
  const portal = markNoTranslate(doc.createElement('div'));
  portal.id = PORTAL_ID;
  portal.setAttribute('data-ccg-handoff-portal', '1');
  portal.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;contain:layout style;';
  const portalShadow = portal.attachShadow({ mode: 'open' });
  const portalStyle = doc.createElement('style');
  portalStyle.textContent = PORTAL_CSS;
  portalShadow.appendChild(portalStyle);

  function applyTheme() {
    const t = detectDarkTheme() ? 'dark' : 'light';
    if (host.getAttribute('data-theme') !== t) host.setAttribute('data-theme', t);
    if (portal.getAttribute('data-theme') !== t) portal.setAttribute('data-theme', t);
  }

  function showToast(msg, tone = 'info', durationMs = 2600) {
    if (disposed || !msg) return;
    if (!portal.isConnected && doc.body) doc.body.appendChild(portal);
    if (toastTimer) { G.clearTimeout(toastTimer); toastTimer = null; }
    if (toastEl) { toastEl.remove(); toastEl = null; }
    const el = doc.createElement('div');
    el.className = 'ccg-toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.setAttribute('data-tone', tone);
    el.textContent = String(msg);
    portalShadow.appendChild(el);
    toastEl = el;
    toastTimer = G.setTimeout(() => {
      toastTimer = null;
      if (toastEl === el) { el.remove(); toastEl = null; }
    }, durationMs);
  }

  // Locate target composer footer & anchor element immediately to the left of `5h` quota bar.
  function findAnchorTarget() {
    const footers = [...doc.querySelectorAll(FOOTER_SEL)].filter(
      (f) => f && !isExcludedComposer(f) && isVisible(f)
    );
    if (footers.length === 0) return null;

    // Prefer footer belonging to the active conversation-view (or lowest on screen).
    const activeUrlCid = (String(G.location?.pathname || '').match(/\/c\/([0-9a-f-]{36})/i) || [])[1]?.toLowerCase() || '';
    let footer = footers[0];
    let bestScore = -Infinity;
    for (const f of footers) {
      const r = f.getBoundingClientRect();
      let score = r.bottom * 0.5 + Math.min(800, r.width);
      const cv = f.closest?.(CONV_SEL);
      if (cv) {
        const cvCid = String(cv.getAttribute('data-cascade-id') || '').toLowerCase();
        if (activeUrlCid && cvCid === activeUrlCid) score += 5000;
        if (cv.getAttribute('data-active') === 'true' || cv.getAttribute('data-focused') === 'true') score += 2000;
      }
      if (score > bestScore) { bestScore = score; footer = f; }
    }

    // Collect visible right-side quota bar candidates inside this footer (prefer leftmost visible 5h bar).
    const quotaCandidates = [];
    const pb = footer.querySelector('#ag-prism-pulse-bar');
    if (pb && isVisible(pb)) quotaCandidates.push(pb);
    const um = footer.querySelector('#ag-usage-monitor-capsule[data-dock="composer"]');
    if (um && isVisible(um)) quotaCandidates.push(um);
    for (const sat of footer.querySelectorAll('[data-ag-overlay-host="1"][data-dock="composer"][data-composer-group="right"]')) {
      if (isVisible(sat) && !quotaCandidates.includes(sat)) quotaCandidates.push(sat);
    }

    if (quotaCandidates.length > 0) {
      quotaCandidates.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      const target = quotaCandidates[0];
      const parent = target.parentElement || target.parentNode;
      if (parent) {
        return { parent, before: target, reason: target.id || 'quota-host' };
      }
    }

    // Fallback when no quota bar is docked in the composer footer: place just before the right control group.
    const kids = [...footer.children].filter((k) => k !== host && isVisible(k));
    const rightGroup = kids.find((k) => k.querySelector?.('[data-testid="permissions-selector-trigger"], [data-testid="voice-start-button"], [data-testid="input-send-button"], [data-testid="input-cancel-button"]'));
    if (rightGroup) {
      return { parent: footer, before: rightGroup, reason: 'before-right-group' };
    }
    if (kids.length >= 2) {
      return { parent: footer, before: kids[kids.length - 1], reason: 'before-last-kid' };
    }
    return { parent: footer, before: null, reason: 'append-footer' };
  }

  function isImmediatelyBefore(node, ref) {
    let cur = node.nextSibling;
    while (cur && cur.nodeType === 3 && !String(cur.textContent || '').trim()) cur = cur.nextSibling;
    return cur === ref;
  }

  function syncMount() {
    if (disposed) return false;
    applyTheme();
    if (doc.body && !portal.isConnected) doc.body.appendChild(portal);

    const anchor = findAnchorTarget();
    if (!anchor) return false;
    const { parent, before } = anchor;

    if (before && before !== host && parent.contains(before)) {
      if (host.parentElement !== parent || !isImmediatelyBefore(host, before)) {
        parent.insertBefore(host, before);
      }
    } else if (!before) {
      if (host.parentElement !== parent || parent.lastElementChild !== host) {
        parent.appendChild(host);
      }
    }
    return host.isConnected;
  }

  function warmPassiveTap() {
    if (disposed) return;
    const cid = getActiveCascadeId();
    safe(() => {
      const svcs = findHostServices(cid);
      if (svcs?.ls) ensureSendTap(svcs.ls);
      findLiveHostConfig();
    });
  }

  function scheduleSync() {
    if (disposed || syncRaf) return;
    syncRaf = G.requestAnimationFrame(() => {
      syncRaf = 0;
      syncMount();
    });
  }

  // --- Host Service & Cascade Discovery via React Fiber ---
  function readFiberCid(rootFiber) {
    for (let fiber = rootFiber, hops = 0; fiber && hops < 24; fiber = fiber.return, hops += 1) {
      const p = fiber.memoizedProps;
      const val = p?.cascadeId || p?.conversationId || p?.activeConversationId;
      if (typeof val === 'string' && GUID_RE.test(val.trim())) return val.trim().toLowerCase();
    }
    return '';
  }

  function getActiveConvView() {
    const fromHost = host.closest?.(CONV_SEL);
    if (fromHost && !isExcludedComposer(fromHost)) return fromHost;
    return doc.querySelector(`${CONV_SEL}[data-active="true"], ${CONV_SEL}[data-focused="true"]`) || doc.querySelector(CONV_SEL);
  }

  function getActiveCascadeId() {
    const cv = getActiveConvView();
    const attrCid = String(cv?.getAttribute?.('data-cascade-id') || cv?.closest?.('[data-cascade-id]')?.getAttribute?.('data-cascade-id') || '').trim();
    if (GUID_RE.test(attrCid)) return attrCid.toLowerCase();
    if (cv) {
      for (let node = cv, d = 0; node && d < 4; node = node.parentElement, d += 1) {
        for (const k in node) {
          if (!k.startsWith('__react')) continue;
          const hit = readFiberCid(node[k]);
          if (hit) return hit;
        }
      }
    }
    const urlMatch = String(G.location?.pathname || '').match(/\/c\/([0-9a-f-]{36})/i);
    return urlMatch && GUID_RE.test(urlMatch[1]) ? urlMatch[1].toLowerCase() : '';
  }

  function inspectCandidate(val, found) {
    if (!val || typeof val !== 'object') return;
    if (!found.ls && typeof val.sendUserCascadeMessage === 'function') found.ls = val;
    if (!found.ls && typeof val.languageServerClient?.sendUserCascadeMessage === 'function') found.ls = val.languageServerClient;
    if (!found.store && typeof val.getState === 'function' && typeof val.dispatch === 'function') found.store = val;
    const cfgMod = val.currentModelConfig?.model ?? val.currentModelConfig?.value ?? val.currentModelConfig?.choice?.value;
    if (found.inputModelValue === undefined && cfgMod !== undefined && cfgMod !== null && cfgMod !== '') {
      found.inputModelValue = cfgMod;
    }
    if (!found.handoffInfo && Array.isArray(val.slashCommandItems)) {
      const hit = val.slashCommandItems.find((item) => item?.title === 'handoff' || item?.info?.name === 'handoff');
      if (hit?.info && typeof hit.info === 'object') found.handoffInfo = hit.info;
    }
  }

  function inspectFiber(fiber, found) {
    const p = fiber?.memoizedProps;
    if (p && typeof p === 'object') {
      for (const c of [p, p.value, p.client, p.store, p.manager, p.agentManager]) inspectCandidate(c, found);
    }
    if (fiber?.stateNode && typeof fiber.stateNode === 'object') {
      inspectCandidate(fiber.stateNode, found);
      inspectCandidate(fiber.stateNode.store, found);
    }
    let dep = fiber?.dependencies?.firstContext;
    for (let i = 0; dep && i < 24; dep = dep.next, i += 1) {
      inspectCandidate(dep.memoizedValue, found);
      inspectCandidate(dep.context?._currentValue, found);
    }
  }

  function pickModelFromStore(store, cascadeId) {
    const state = safe(() => store?.getState?.());
    const byConvObj = cascadeId ? state?.modelSelection?.byConversation?.[cascadeId] : undefined;
    const byConv = byConvObj?.model ?? byConvObj?.value;
    const defVal = state?.modelSelection?.default?.model ?? state?.modelSelection?.default?.value;
    const firstAlias = state?.userStatus?.cascadeModelConfigData?.clientModelConfigs?.[0]?.modelOrAlias;
    const firstCfg = firstAlias?.choice?.value ?? firstAlias?.model;
    return byConv ?? defVal ?? firstCfg ?? state?.userStatus?.defaultModelConfig?.model ?? state?.userStatus?.defaultModelConfig?.value;
  }

  function findHostServices(cascadeId) {
    const found = { ls: null, store: null, inputModelValue: undefined, handoffInfo: null };
    const isComplete = () => Boolean(found.ls && found.store && found.handoffInfo && found.inputModelValue !== undefined);
    const cv = getActiveConvView();
    const anchors = [cv, doc.querySelector(BOX_SEL), doc.getElementById('root')].filter(Boolean);
    const visited = new Set();
    const starts = [];
    for (const a of anchors) {
      for (const k in a) {
        if (!k.startsWith('__reactFiber') && !k.startsWith('__reactContainer')) continue;
        const f = safe(() => a[k]);
        if (f && typeof f === 'object') {
          if (f.current && typeof f.current === 'object') starts.push(f.current);
          starts.push(f);
        }
      }
    }
    for (const s of starts) {
      for (let f = s, h = 0; f && h < 64; f = f.return, h += 1) {
        if (visited.has(f)) continue;
        visited.add(f);
        inspectFiber(f, found);
      }
      if (isComplete()) break;
    }
    if (!isComplete()) {
      const q = starts.map((f) => f.child).filter(Boolean);
      for (let i = 0; i < q.length && visited.size < 450; i += 1) {
        const f = q[i];
        if (!f || visited.has(f)) continue;
        visited.add(f);
        inspectFiber(f, found);
        if (f.child && !visited.has(f.child)) q.push(f.child);
        if (f.sibling && !visited.has(f.sibling)) q.push(f.sibling);
        if (isComplete()) break;
      }
    }
    const storeModel = pickModelFromStore(found.store, cascadeId);
    return {
      ls: found.ls,
      store: found.store,
      modelValue: storeModel ?? found.inputModelValue,
      handoffInfo: found.handoffInfo,
    };
  }

  function isConversationRunning(services, cascadeId) {
    if (!cascadeId) return false;
    const sum = safe(() => services?.store?.getState?.()?.trajectorySummaries?.summaries?.[cascadeId]);
    if (sum && sum.status === 2) return true;
    const cv = getActiveConvView() || doc;
    const cancelBtn = cv.querySelector?.('[data-testid="input-cancel-button"]');
    return Boolean(cancelBtn && isVisible(cancelBtn) && !cancelBtn.disabled);
  }

  const MAX_CAPTURED_CONFIGS = 32;
  const capturedConfigs = new Map();
  const patchedSendTargets = new Map();
  let lastKnownHostConfig = null;

  function isCompleteCascadeConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    const planner = cfg.plannerConfig;
    if (!planner || typeof planner !== 'object') return false;
    if (cfg.checkpointConfig && typeof cfg.checkpointConfig === 'object') return true;
    if (cfg.executorConfig && typeof cfg.executorConfig === 'object' && Object.keys(cfg.executorConfig).length > 0) return true;
    for (const k of Object.keys(planner)) {
      if (k === 'planModel') continue;
      const v = planner[k];
      if (v !== undefined && v !== null) return true;
    }
    return false;
  }

  function isValidCustomAgentSpec(spec) {
    if (!spec || typeof spec !== 'object') return false;
    if (spec.config && typeof spec.config === 'object' && spec.config.case === 'builtinAgent') {
      const agentType = spec.config.value?.agentType;
      if (agentType && agentType.case === 'defaultAgent') {
        const surface = Number(agentType.value?.surface ?? 0);
        if (!Number.isFinite(surface) || surface <= 0) return false;
      }
    }
    return Object.keys(spec).length > 0;
  }

  function rememberLastKnownHostConfig(cascadeConfig, customAgentSpec) {
    if (!isCompleteCascadeConfig(cascadeConfig)) return;
    const validSpec = isValidCustomAgentSpec(customAgentSpec)
      ? customAgentSpec
      : (isValidCustomAgentSpec(lastKnownHostConfig?.customAgentSpec) ? lastKnownHostConfig.customAgentSpec : null);
    lastKnownHostConfig = {
      cascadeConfig,
      customAgentSpec: validSpec,
      capturedAt: Date.now(),
    };
  }

  function rememberCapturedConfig(cascadeId, cascadeConfig, customAgentSpec) {
    const key = String(cascadeId || '').trim().toLowerCase();
    if (!key || !isCompleteCascadeConfig(cascadeConfig)) return;
    const validSpec = isValidCustomAgentSpec(customAgentSpec) ? customAgentSpec : null;
    if (capturedConfigs.has(key)) capturedConfigs.delete(key);
    capturedConfigs.set(key, {
      cascadeConfig,
      customAgentSpec: validSpec,
      capturedAt: Date.now(),
    });
    rememberLastKnownHostConfig(cascadeConfig, validSpec);
    while (capturedConfigs.size > MAX_CAPTURED_CONFIGS) {
      const oldest = capturedConfigs.keys().next().value;
      if (oldest === undefined) break;
      capturedConfigs.delete(oldest);
    }
  }

  function findLiveHostConfig() {
    const anchors = [doc.querySelector(BOX_SEL), getActiveConvView()].filter(Boolean);
    if (!anchors.length) return null;

    let resolveConfigFn = null;
    let directCascadeConfig = null;
    let liveAgentSpec = null;
    const visited = new Set();

    for (const a of anchors) {
      for (const k in a) {
        if (!k.startsWith('__reactFiber') && !k.startsWith('__reactContainer')) continue;
        let f = safe(() => a[k]);
        if (f?.current && typeof f.current === 'object') f = f.current;
        for (let h = 0; f && h < 45; f = f.return, h += 1) {
          if (visited.has(f)) continue;
          visited.add(f);
          let st = f.memoizedState;
          for (let idx = 0; st && idx < 6000; st = st.next, idx += 1) {
            const m = st.memoizedState;
            const val = Array.isArray(m) ? m[0] : m;
            if (!val || typeof val !== 'object') continue;
            if (!resolveConfigFn && typeof val.resolveConfig === 'function') {
              resolveConfigFn = val.resolveConfig;
            }
            if (!directCascadeConfig) {
              if (val.$typeName === 'exa.cortex_pb.CascadeConfig' && isCompleteCascadeConfig(val)) {
                directCascadeConfig = val;
              } else if (val.config?.$typeName === 'exa.cortex_pb.CascadeConfig' && isCompleteCascadeConfig(val.config)) {
                directCascadeConfig = val.config;
              }
            }
            if (!liveAgentSpec) {
              if (val.customAgentSpec && isValidCustomAgentSpec(val.customAgentSpec) && val.customAgentSpec.config?.case === 'builtinAgent') {
                liveAgentSpec = val.customAgentSpec;
              } else if (val.$typeName === 'exa.cortex_pb.CustomAgentSpec' && isValidCustomAgentSpec(val)) {
                liveAgentSpec = val;
              } else if (val.config?.case === 'builtinAgent' && isValidCustomAgentSpec(val)) {
                liveAgentSpec = val;
              }
            }
            if (resolveConfigFn && liveAgentSpec) break;
          }
          if (resolveConfigFn && liveAgentSpec) break;
        }
        if (resolveConfigFn && liveAgentSpec) break;
      }
      if (resolveConfigFn && liveAgentSpec) break;
    }

    let cascadeConfig = null;
    if (resolveConfigFn) {
      const resolved = safe(() => resolveConfigFn({}));
      if (isCompleteCascadeConfig(resolved)) cascadeConfig = resolved;
    }
    if (!cascadeConfig && isCompleteCascadeConfig(directCascadeConfig)) {
      cascadeConfig = directCascadeConfig;
    }
    if (!cascadeConfig) return null;

    const validSpec = isValidCustomAgentSpec(liveAgentSpec)
      ? liveAgentSpec
      : (isValidCustomAgentSpec(lastKnownHostConfig?.customAgentSpec) ? lastKnownHostConfig.customAgentSpec : null);
    rememberLastKnownHostConfig(cascadeConfig, validSpec);
    return {
      cascadeConfig,
      customAgentSpec: validSpec,
      source: 'fiber-live',
    };
  }

  function ensureSendTap(ls) {
    if (!ls || typeof ls !== 'object' || typeof ls.sendUserCascadeMessage !== 'function') return;
    if (patchedSendTargets.has(ls)) return;
    const orig = ls.sendUserCascadeMessage;
    const wrapper = function ccgPassiveSendTap(...args) {
      safe(() => {
        const req = args[0];
        const cid = typeof req?.cascadeId === 'string' ? req.cascadeId.trim().toLowerCase() : '';
        if (cid && isCompleteCascadeConfig(req?.cascadeConfig)) {
          rememberCapturedConfig(cid, req.cascadeConfig, req.customAgentSpec ?? null);
        } else if (isCompleteCascadeConfig(req?.cascadeConfig)) {
          rememberLastKnownHostConfig(req.cascadeConfig, req.customAgentSpec ?? null);
        }
      });
      return orig.apply(this, args);
    };
    try {
      ls.sendUserCascadeMessage = wrapper;
      patchedSendTargets.set(ls, { orig, wrapper });
    } catch {}
  }

  function restoreSendTaps() {
    for (const [target, rec] of patchedSendTargets.entries()) {
      try {
        if (target && target.sendUserCascadeMessage === rec.wrapper) {
          target.sendUserCascadeMessage = rec.orig;
        }
      } catch {}
    }
    patchedSendTargets.clear();
  }

  function extractUserInputFromStep(st) {
    if (!st || typeof st !== 'object') return null;
    const statusStr = String(st.status ?? '').toUpperCase();
    if (statusStr.includes('REVERTED') || st.status === 6) return null;
    let ui = null;
    if (st.step && typeof st.step === 'object' && st.step.case === 'userInput' && st.step.value) {
      ui = st.step.value;
    } else if (st.userInput && typeof st.userInput === 'object') {
      ui = st.userInput;
    }
    if (!ui || typeof ui !== 'object') return null;
    const userConfig = ui.userConfig || ui.lastUserConfig || null;
    const userAgentSpec = ui.userAgentSpec && typeof ui.userAgentSpec === 'object' ? ui.userAgentSpec : null;
    return { userConfig, userAgentSpec };
  }

  async function resolvePreservedConfig(cascadeId, services) {
    const cidKey = String(cascadeId || '').trim().toLowerCase();

    // 1. Prefer authoritative last USER_INPUT config from Language Server trajectory steps (IDE builds).
    if (cidKey && typeof services?.ls?.getCascadeTrajectorySteps === 'function') {
      try {
        const summary = safe(() => services?.store?.getState?.()?.trajectorySummaries?.summaries?.[cascadeId]
          || services?.store?.getState?.()?.trajectorySummaries?.summaries?.[cidKey]);
        const stepCount = Math.max(0, Number(summary?.stepCount || 0));
        const rawLastUi = Number(summary?.lastUserInputStepIndex);
        const stepOffset = Number.isFinite(rawLastUi) && rawLastUi >= 0
          ? Math.floor(rawLastUi)
          : Math.max(0, stepCount - 30);
        const res = await Promise.race([
          services.ls.getCascadeTrajectorySteps({ cascadeId, stepOffset }),
          new Promise((_, rej) => G.setTimeout(() => rej(new Error('steps-timeout')), 3000)),
        ]);
        const steps = Array.isArray(res?.steps) ? res.steps : [];
        for (let i = steps.length - 1; i >= 0; i -= 1) {
          const extracted = extractUserInputFromStep(steps[i]);
          if (extracted && isCompleteCascadeConfig(extracted.userConfig)) {
            rememberCapturedConfig(cidKey, extracted.userConfig, extracted.userAgentSpec);
            return {
              cascadeConfig: extracted.userConfig,
              customAgentSpec: isValidCustomAgentSpec(extracted.userAgentSpec) ? extracted.userAgentSpec : null,
              source: 'ls-steps',
            };
          }
        }
      } catch {}
    }

    // 2. Passively captured complete host config from recent normal send in this exact session.
    if (cidKey) {
      const cached = capturedConfigs.get(cidKey);
      if (cached && isCompleteCascadeConfig(cached.cascadeConfig)) {
        const live = (!isValidCustomAgentSpec(cached.customAgentSpec)) ? findLiveHostConfig() : null;
        return {
          cascadeConfig: cached.cascadeConfig,
          customAgentSpec: isValidCustomAgentSpec(cached.customAgentSpec)
            ? cached.customAgentSpec
            : (live?.customAgentSpec ?? lastKnownHostConfig?.customAgentSpec ?? null),
          source: 'captured-send',
        };
      }
    }

    // 3. Antigravity App trajectory (`getCascadeTrajectory`): carries authoritative `userAgentSpec`
    //    (and optionally `userConfig`), which pairs with the live Fiber `CascadeConfig`.
    let trajAgentSpec = null;
    if (cidKey && typeof services?.ls?.getCascadeTrajectory === 'function') {
      try {
        const res = await Promise.race([
          services.ls.getCascadeTrajectory({ cascadeId }),
          new Promise((_, rej) => G.setTimeout(() => rej(new Error('traj-timeout')), 3000)),
        ]);
        const steps = Array.isArray(res?.trajectory?.steps)
          ? res.trajectory.steps
          : (Array.isArray(res?.steps) ? res.steps : []);
        for (let i = steps.length - 1; i >= 0; i -= 1) {
          const extracted = extractUserInputFromStep(steps[i]);
          if (!extracted) continue;
          if (!trajAgentSpec && isValidCustomAgentSpec(extracted.userAgentSpec)) {
            trajAgentSpec = extracted.userAgentSpec;
          }
          if (isCompleteCascadeConfig(extracted.userConfig)) {
            rememberCapturedConfig(cidKey, extracted.userConfig, extracted.userAgentSpec);
            return {
              cascadeConfig: extracted.userConfig,
              customAgentSpec: isValidCustomAgentSpec(extracted.userAgentSpec) ? extracted.userAgentSpec : trajAgentSpec,
              source: 'ls-trajectory',
            };
          }
          if (trajAgentSpec) break;
        }
      } catch {}
    }

    // 4. Live Antigravity host Fiber config (`bfd().resolveConfig` + `KTc().customAgentSpec`).
    const live = findLiveHostConfig();
    if (live && isCompleteCascadeConfig(live.cascadeConfig)) {
      const mergedSpec = trajAgentSpec || live.customAgentSpec || null;
      return {
        cascadeConfig: live.cascadeConfig,
        customAgentSpec: mergedSpec,
        source: trajAgentSpec ? 'ls-trajectory+fiber-live' : 'fiber-live',
      };
    }

    // 5. Last known host config captured earlier on this page (e.g., if user navigated to Settings).
    if (lastKnownHostConfig && isCompleteCascadeConfig(lastKnownHostConfig.cascadeConfig)) {
      return {
        cascadeConfig: lastKnownHostConfig.cascadeConfig,
        customAgentSpec: trajAgentSpec || lastKnownHostConfig.customAgentSpec || null,
        source: trajAgentSpec ? 'ls-trajectory+cached-host' : 'cached-host',
      };
    }

    return null;
  }

  function parseNumericModel(val) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
      const n = Number(val.trim());
      if (Number.isFinite(n) && n > 0) return n;
    }
    return null;
  }

  function cloneConfigWithModelIfChanged(cascadeConfig, modelValue) {
    const numericModel = parseNumericModel(modelValue);
    if (numericModel === null) return cascadeConfig;
    const prevModel = cascadeConfig?.plannerConfig?.planModel;
    if (prevModel === numericModel) return cascadeConfig;
    const nextPlanner = {
      ...cascadeConfig.plannerConfig,
      planModel: numericModel,
    };
    // Match Antigravity's $ed(): switching model clears incompatible orchestrator/custom overrides.
    delete nextPlanner.planExecuteConfig;
    delete nextPlanner.customModelInfoOverride;
    const nextCfg = {
      ...cascadeConfig,
      plannerConfig: nextPlanner,
    };
    delete nextCfg.checkpointConfig;
    return nextCfg;
  }

  function sanitizeAgentSpecForConfig(customAgentSpec, cascadeConfig) {
    if (!customAgentSpec || typeof customAgentSpec !== 'object') return customAgentSpec;
    const hasPlanExec = Boolean(cascadeConfig?.plannerConfig?.planExecuteConfig?.executionModel);
    const cfg = customAgentSpec.config;
    const agentType = cfg?.case === 'builtinAgent' ? cfg.value?.agentType : null;
    if (!hasPlanExec && agentType?.case === 'defaultAgent' && agentType.value?.planExecute) {
      return {
        ...customAgentSpec,
        config: {
          ...cfg,
          value: {
            ...cfg.value,
            agentType: {
              ...agentType,
              value: {
                ...agentType.value,
                planExecute: false,
              },
            },
          },
        },
      };
    }
    return customAgentSpec;
  }

  async function resolveNumericPlanModel({ model, modelResolvedBy, sourceCascadeId, targetCascadeId, services }) {
    const direct = parseNumericModel(model);
    if (direct !== null) return direct;

    const want = String(model || '').trim().toLowerCase();
    if (want) {
      // 1. Match authoritative Language Server model catalog (modelId / displayName).
      if (typeof services?.ls?.listAvailableModels === 'function') {
        try {
          const res = await Promise.race([
            services.ls.listAvailableModels({}),
            new Promise((_, rej) => G.setTimeout(() => rej(new Error('models-timeout')), 2500)),
          ]);
          const models = Array.isArray(res?.models) ? res.models : [];
          for (const m of models) {
            const mId = String(m?.modelId || '').trim().toLowerCase();
            const dName = String(m?.displayName || '').trim().toLowerCase();
            if ((mId && mId === want) || (dName && dName === want)) {
              const num = parseNumericModel(m?.model);
              if (num !== null) return num;
            }
          }
        } catch {}
      }

      // 2. Match Redux store clientModelConfigs by display label.
      const clientConfigs = safe(() => services?.store?.getState?.()?.userStatus?.cascadeModelConfigData?.clientModelConfigs);
      if (Array.isArray(clientConfigs)) {
        for (const c of clientConfigs) {
          const lbl = String(c?.label || '').trim().toLowerCase();
          if (lbl && lbl === want) {
            const num = parseNumericModel(c?.modelOrAlias?.choice?.value ?? c?.modelOrAlias?.model);
            if (num !== null) return num;
          }
        }
      }
    }

    // 3. Read backend-resolved numeric model from the newly created empty conversation's staticConfig.
    //    This natively resolves tier aliases ("flash", "pro", "flash_lite") and any future aliases.
    if (targetCascadeId && typeof services?.ls?.getCascadeTrajectory === 'function') {
      try {
        const res = await Promise.race([
          services.ls.getCascadeTrajectory({ cascadeId: targetCascadeId }),
          new Promise((_, rej) => G.setTimeout(() => rej(new Error('static-model-timeout')), 2500)),
        ]);
        const staticModel = parseNumericModel(res?.trajectory?.metadata?.staticConfig?.config?.value?.model);
        if (staticModel !== null) return staticModel;
      } catch {}
    }

    // 4. For inherited (non-explicit-override) launches, fall back to source conversation's store selection.
    const isExplicitOverride = modelResolvedBy === 'cli' || modelResolvedBy === 'comment';
    if (!isExplicitOverride && sourceCascadeId) {
      const state = safe(() => services?.store?.getState?.());
      const byConv = state?.modelSelection?.byConversation?.[sourceCascadeId]
        || state?.modelSelection?.byConversation?.[String(sourceCascadeId).toLowerCase()];
      const fromStore = parseNumericModel(byConv?.model ?? byConv?.value);
      if (fromStore !== null) return fromStore;
    }

    return null;
  }

  async function sendHandoffInitialMessage(opts = {}) {
    if (disposed) return { ok: false, reason: 'disposed' };
    const targetCascadeId = String(opts?.targetCascadeId || '').trim();
    const sourceCascadeId = String(opts?.sourceCascadeId || '').trim();
    const text = String(opts?.text || '').trim();
    const model = opts?.model;
    const modelResolvedBy = String(opts?.modelResolvedBy || '').trim();

    if (!GUID_RE.test(targetCascadeId)) return { ok: false, reason: 'invalid-target-id' };
    if (!text) return { ok: false, reason: 'empty-text' };

    const services = findHostServices(sourceCascadeId || targetCascadeId);
    if (services?.ls) ensureSendTap(services.ls);
    if (!services?.ls || typeof services.ls.sendUserCascadeMessage !== 'function') {
      return { ok: false, reason: 'no-ls-client' };
    }

    const preserved = await resolvePreservedConfig(sourceCascadeId || '', services);
    if (!preserved || !isCompleteCascadeConfig(preserved.cascadeConfig)) {
      return { ok: false, reason: 'incomplete-cascade-config' };
    }

    const agentSpec = isValidCustomAgentSpec(preserved.customAgentSpec)
      ? preserved.customAgentSpec
      : (isValidCustomAgentSpec(lastKnownHostConfig?.customAgentSpec) ? lastKnownHostConfig.customAgentSpec : null);

    // On Antigravity App (Hub) hosts, omitting `customAgentSpec` (or passing surface: 0) causes
    // Turn 1 to use the stripped UNSPECIFIED surface prefix and wipe Prompt Cache on Turn 2.
    const requiresAgentSpec = typeof services.ls.getCascadeTrajectory === 'function' || preserved.source !== 'ls-steps';
    if (requiresAgentSpec && !isValidCustomAgentSpec(agentSpec)) {
      return { ok: false, reason: 'missing-valid-agent-spec' };
    }

    const numericModel = await resolveNumericPlanModel({
      model,
      modelResolvedBy,
      sourceCascadeId,
      targetCascadeId,
      services,
    });
    const isExplicitOverride = (modelResolvedBy === 'cli' || modelResolvedBy === 'comment') && Boolean(String(model || '').trim());
    if (isExplicitOverride && numericModel === null) {
      return { ok: false, reason: 'unresolved-model-override' };
    }

    const finalConfig = cloneConfigWithModelIfChanged(preserved.cascadeConfig, numericModel);
    const finalAgentSpec = sanitizeAgentSpecForConfig(agentSpec, finalConfig);

    const payload = {
      cascadeId: targetCascadeId,
      items: [{ chunk: { case: 'text', value: text } }],
      media: [],
      cascadeConfig: finalConfig,
      deliveryStrategy: 1,
    };
    if (finalAgentSpec && typeof finalAgentSpec === 'object') {
      payload.customAgentSpec = finalAgentSpec;
    }

    try {
      await services.ls.sendUserCascadeMessage(payload);
      return {
        ok: true,
        method: 'cdp-host-rpc',
        configSource: preserved.source,
        planModel: finalConfig?.plannerConfig?.planModel ?? null,
        surface: finalAgentSpec?.config?.value?.agentType?.value?.surface ?? null,
      };
    } catch (err) {
      return {
        ok: false,
        reason: 'rpc-error',
        error: String(err?.message || err).slice(0, 240),
      };
    }
  }

  function buildPreservedPayload(cascadeId, services, preserved, useTextFallback = false) {
    if (!preserved || !isCompleteCascadeConfig(preserved.cascadeConfig)) return null;
    const items = (!useTextFallback && services?.handoffInfo)
      ? [{
          chunk: {
            case: 'item',
            value: {
              scopeItem: {
                case: 'slashCommand',
                value: {
                  info: services.handoffInfo,
                  argumentValues: {},
                },
              },
            },
          },
        }]
      : [{ chunk: { case: 'text', value: '/handoff' } }];
    const finalConfig = cloneConfigWithModelIfChanged(preserved.cascadeConfig, services?.modelValue);
    const finalAgentSpec = sanitizeAgentSpecForConfig(preserved.customAgentSpec, finalConfig);
    const payload = {
      cascadeId,
      items,
      media: [],
      cascadeConfig: finalConfig,
      deliveryStrategy: 1,
    };
    if (finalAgentSpec && typeof finalAgentSpec === 'object') {
      payload.customAgentSpec = finalAgentSpec;
    }
    return payload;
  }

  function readEditorText(ed) {
    if (!ed) return '';
    return String(typeof ed.value === 'string' ? ed.value : ed.textContent || '').replace(/\u200B/g, '').trim();
  }

  function inspectComposer() {
    const box = host.closest?.(BOX_SEL) || doc.querySelector(BOX_SEL);
    const ed = box?.querySelector?.(EDITOR_SEL) || doc.querySelector(`${BOX_SEL} ${EDITOR_SEL}`);
    if (!ed || isExcludedComposer(ed)) {
      return { available: false, box: null, ed: null, existing: '', hasDraft: false };
    }
    const existing = readEditorText(ed);
    return { available: true, box, ed, existing, hasDraft: Boolean(existing) };
  }

  function clearInsertedHandoffText(ed) {
    if (!ed) return;
    safe(() => {
      if (typeof ed.value === 'string') {
        ed.value = '';
        ed.dispatchEvent(new Event('input', { bubbles: true }));
        return;
      }
      if (ed.__lexicalEditor?._commands && typeof ed.__lexicalEditor.dispatchCommand === 'function') {
        let clearCmd = null;
        for (const c of ed.__lexicalEditor._commands.keys()) {
          if (c?.type === 'CLEAR_EDITOR_COMMAND') { clearCmd = c; break; }
        }
        if (clearCmd) {
          const exec = () => { ed.__lexicalEditor.dispatchCommand(clearCmd, undefined); };
          if (typeof ed.__lexicalEditor.update === 'function') ed.__lexicalEditor.update(exec, { discrete: true });
          else exec();
          return;
        }
      }
      ed.focus?.();
      doc.execCommand?.('selectAll', false);
      doc.execCommand?.('delete', false);
    });
  }

  async function submitViaComposer(compInfo) {
    const info = compInfo || inspectComposer();
    if (!info.available || !info.ed) return { ok: false, reason: 'no-composer' };
    if (info.hasDraft) return { ok: false, reason: 'draft-not-empty' };

    const { box, ed } = info;
    const wait = (ms) => new Promise((r) => G.setTimeout(r, ms));

    safe(() => ed.focus?.());
    await wait(20);

    let written = false;
    if (typeof ed.value === 'string') {
      ed.value = '/handoff';
      ed.dispatchEvent(new Event('input', { bubbles: true }));
      written = true;
    } else if (ed.__lexicalEditor?._commands && typeof ed.__lexicalEditor.dispatchCommand === 'function') {
      written = Boolean(safe(() => {
        const lex = ed.__lexicalEditor;
        let insCmd = null;
        for (const c of lex._commands.keys()) if (c?.type === 'CONTROLLED_TEXT_INSERTION_COMMAND') { insCmd = c; break; }
        if (!insCmd) return false;
        let handled = false;
        const exec = () => { handled = lex.dispatchCommand(insCmd, '/handoff'); };
        if (typeof lex.update === 'function') lex.update(exec, { discrete: true }); else exec();
        return handled !== false;
      }));
    }
    if (!written) {
      written = Boolean(safe(() => doc.execCommand?.('insertText', false, '/handoff')));
    }
    if (!written) {
      ed.textContent = '/handoff';
      ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: '/handoff' }));
    }

    // Select the native slash-command menu item so Antigravity attaches the native /handoff command.
    for (let i = 0; i < 8; i += 1) {
      await wait(45);
      const opts = [...doc.querySelectorAll(SLASH_OPT_SEL)];
      let match = opts.find((o) => {
        const lbl = (o.querySelector('[data-testid="menu-option-label"]')?.textContent || o.textContent || '').trim();
        return /^\/?handoff$/i.test(lbl);
      });
      if (!match) {
        match = opts.find((o) => {
          const lbl = o.querySelector('[data-testid="menu-option-label"]')?.textContent || o.textContent || '';
          return /\bhandoff\b/i.test(lbl);
        });
      }
      if (match) {
        safe(() => (match.querySelector('[data-testid="menu-option-label"]') || match).click());
        await wait(80);
        break;
      }
    }

    let sendBtn = null;
    for (let i = 0; i < 4; i += 1) {
      const cand = (box || doc).querySelector(SEND_SEL);
      if (cand && !cand.disabled && cand.getAttribute('aria-disabled') !== 'true') {
        sendBtn = cand;
        break;
      }
      await wait(40);
    }

    let method = 'composer-enter';
    if (sendBtn) {
      safe(() => sendBtn.click());
      method = 'composer-click';
    } else {
      ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    }

    // Verify submission actually cleared the editor; otherwise clean up so we can safely fall back.
    await wait(90);
    const after = readEditorText(ed);
    if (!after || !/^\/?handoff$/i.test(after)) {
      return { ok: true, method };
    }
    clearInsertedHandoffText(ed);
    return { ok: false, reason: 'composer-not-submitted' };
  }

  async function executeHandoff() {
    if (inFlight || disposed) return { ok: false, reason: 'busy' };
    inFlight = true;
    triggerBtn.disabled = true;
    try {
      const cascadeId = getActiveCascadeId();
      if (!cascadeId) {
        showToast('请先打开一个会话再执行 Handoff', 'warn');
        return { ok: false, reason: 'no-cid' };
      }

      const compInfo = inspectComposer();

      // Scheme A primary path: empty composer -> native Composer submit (100% lossless cascadeConfig).
      if (compInfo.available && !compInfo.hasDraft) {
        const compRes = await submitViaComposer(compInfo);
        if (compRes.ok) {
          showToast('已触发 /handoff 交接', 'ok');
          return { ok: true, method: compRes.method, cascadeId };
        }
      }

      // Secondary path (draft present or native submit unavailable): lossless RPC with full preserved config.
      const services = findHostServices(cascadeId);
      if (services?.ls) ensureSendTap(services.ls);

      if (services?.ls && typeof services.ls.sendUserCascadeMessage === 'function') {
        const preserved = await resolvePreservedConfig(cascadeId, services);
        const primaryPayload = buildPreservedPayload(cascadeId, services, preserved, false);
        if (primaryPayload) {
          try {
            await services.ls.sendUserCascadeMessage(primaryPayload);
            showToast('已触发 /handoff 交接', 'ok');
            return {
              ok: true,
              method: services.handoffInfo ? 'rpc-preserved-slash' : 'rpc-preserved-text',
              configSource: preserved.source,
              cascadeId,
            };
          } catch (err) {
            const code = err?.code ?? err?.rawCode;
            if (services.handoffInfo && (code === 3 || code === 'invalid_argument' || /invalid/i.test(String(err?.message || '')))) {
              const fallbackPayload = buildPreservedPayload(cascadeId, services, preserved, true);
              if (fallbackPayload) {
                await services.ls.sendUserCascadeMessage(fallbackPayload);
                showToast('已触发 /handoff 交接', 'ok');
                return {
                  ok: true,
                  method: 'rpc-preserved-text-fallback',
                  configSource: preserved.source,
                  cascadeId,
                };
              }
            }
            throw err;
          }
        }
      }

      // Hard safety guard: NEVER send a stripped cascadeConfig that would wipe Prompt Cache.
      if (compInfo.hasDraft) {
        showToast('输入框有草稿且未获取到完整会话配置，为防缓存失效请清空草稿后重试或手动输入 /handoff', 'warn', 4200);
        return { ok: false, reason: 'no-preserved-config-with-draft', cascadeId };
      }
      showToast('未获取到完整会话配置，为防缓存失效已中止；请在输入框输入 /handoff', 'warn', 4200);
      return { ok: false, reason: 'no-preserved-config', cascadeId };
    } catch (err) {
      showToast(`Handoff 触发失败：${String(err?.message || err).slice(0, 80)}`, 'err', 3600);
      return { ok: false, reason: 'error', error: String(err?.message || err) };
    } finally {
      G.setTimeout(() => {
        inFlight = false;
        if (!disposed) triggerBtn.disabled = false;
      }, 600);
    }
  }

  // --- Confirmation Popover ---
  function onOutsidePointerDown(ev) {
    if (!popoverOpen || !popEl) return;
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
    if (path.includes(popEl) || path.includes(host)) return;
    closePopover();
  }

  function onGlobalKeyDown(ev) {
    if (ev.key === 'Escape' && popoverOpen) {
      ev.preventDefault();
      ev.stopPropagation();
      closePopover();
    }
  }

  function closePopover() {
    if (!popoverOpen && !popEl) return;
    popoverOpen = false;
    triggerBtn.setAttribute('aria-expanded', 'false');
    doc.removeEventListener('pointerdown', onOutsidePointerDown, true);
    doc.removeEventListener('keydown', onGlobalKeyDown, true);
    G.removeEventListener('resize', closePopover);
    G.removeEventListener('blur', closePopover);
    if (popEl) { popEl.remove(); popEl = null; }
  }

  function openPopoverAt(clickX, clickY) {
    if (disposed || inFlight) return;
    if (!portal.isConnected && doc.body) doc.body.appendChild(portal);
    applyTheme();
    closePopover();

    const cid = getActiveCascadeId();
    const services = cid ? findHostServices(cid) : null;
    if (services?.ls) ensureSendTap(services.ls);
    const running = cid ? isConversationRunning(services, cid) : false;

    const pop = doc.createElement('div');
    pop.className = 'ccg-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '确认执行 Handoff');
    pop.style.visibility = 'hidden';

    const title = doc.createElement('div');
    title.className = 'ccg-title';
    title.textContent = '执行 /handoff 交接？';

    const sub = doc.createElement('div');
    sub.className = 'ccg-sub';
    sub.textContent = '生成交接文档并在同项目开启新会话';

    pop.append(title, sub);

    if (running) {
      const warn = doc.createElement('div');
      warn.className = 'ccg-warn';
      warn.textContent = '当前会话运行中，将在本轮结束后执行';
      pop.appendChild(warn);
    }

    const actions = doc.createElement('div');
    actions.className = 'ccg-actions';

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ccg-act ccg-cancel';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closePopover();
    });

    const confirmBtn = doc.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'ccg-act ccg-confirm';
    confirmBtn.textContent = '确认交接';
    confirmBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      confirmBtn.textContent = '发送中…';
      closePopover();
      await executeHandoff();
    });

    actions.append(cancelBtn, confirmBtn);
    pop.appendChild(actions);

    pop.addEventListener('mousedown', (e) => e.stopPropagation());
    portalShadow.appendChild(pop);
    popEl = pop;
    popoverOpen = true;
    triggerBtn.setAttribute('aria-expanded', 'true');

    // Measure and clamp strictly inside the viewport right at the click point.
    const r = pop.getBoundingClientRect();
    const vw = G.innerWidth || doc.documentElement.clientWidth || 1280;
    const vh = G.innerHeight || doc.documentElement.clientHeight || 800;
    const margin = 8;
    const w = pop.offsetWidth || r.width || 210;
    const h = pop.offsetHeight || r.height || 86;

    let left = Math.round(clickX - w / 2);
    left = Math.max(margin, Math.min(left, vw - w - margin));

    let placement = 'top';
    const br = triggerBtn.getBoundingClientRect();
    let top = Math.round(Math.min(clickY, br.top) - h - 10);
    if (top < margin) {
      placement = 'bottom';
      top = Math.round(Math.max(clickY, br.bottom) + 10);
      top = Math.min(top, vh - h - margin);
    }
    top = Math.max(margin, top);

    pop.setAttribute('data-placement', placement);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
    pop.style.visibility = 'visible';

    doc.addEventListener('pointerdown', onOutsidePointerDown, true);
    doc.addEventListener('keydown', onGlobalKeyDown, true);
    G.addEventListener('resize', closePopover);
    G.addEventListener('blur', closePopover);
  }

  triggerBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  triggerBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (popoverOpen) {
      closePopover();
      return;
    }
    let cx = e.clientX;
    let cy = e.clientY;
    if (!cx && !cy) {
      const br = triggerBtn.getBoundingClientRect();
      cx = br.left + br.width / 2;
      cy = br.top;
    }
    openPopoverAt(cx, cy);
  });

  // Watch DOM changes so we stay immediately to the left of the quota bar across route/layout updates.
  mutObs = new MutationObserver((records) => {
    if (disposed) return;
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      if (rec.target === host || rec.target === portal || host.contains(rec.target) || portal.contains(rec.target)) continue;
      scheduleSync();
      return;
    }
  });
  mutObs.observe(doc.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-dock', 'data-composer-zone', 'data-active', 'data-focused', 'hidden', 'style'],
  });

  themeObs = new MutationObserver(() => applyTheme());
  themeObs.observe(doc.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-theme', 'data-color-scheme', 'style'],
  });

  syncMount();
  warmPassiveTap();
  if (!host.isConnected) {
    retryTimer = G.setInterval(() => {
      if (disposed) return;
      if (syncMount()) {
        warmPassiveTap();
        G.clearInterval(retryTimer);
        retryTimer = null;
      }
    }, 600);
  }

  function dispose(force = false) {
    if (disposed) return;
    if (!force && G[GLOBAL_KEY] && G[GLOBAL_KEY].owner !== OWNER) return;
    disposed = true;
    closePopover();
    restoreSendTaps();
    capturedConfigs.clear();
    lastKnownHostConfig = null;
    if (syncRaf) { G.cancelAnimationFrame(syncRaf); syncRaf = 0; }
    if (retryTimer) { G.clearInterval(retryTimer); retryTimer = null; }
    if (toastTimer) { G.clearTimeout(toastTimer); toastTimer = null; }
    if (mutObs) { mutObs.disconnect(); mutObs = null; }
    if (themeObs) { themeObs.disconnect(); themeObs = null; }
    host.remove();
    portal.remove();
    if (G[GLOBAL_KEY]?.owner === OWNER) {
      try { delete G[GLOBAL_KEY]; } catch { G[GLOBAL_KEY] = undefined; }
    }
  }

  G[GLOBAL_KEY] = {
    version: VERSION,
    owner: OWNER,
    rev: REV,
    sync: syncMount,
    dispose,
    openPopoverAt,
    closePopover,
    executeHandoff,
    sendHandoffInitialMessage,
    _internal: {
      isCompleteCascadeConfig,
      isValidCustomAgentSpec,
      extractUserInputFromStep,
      cloneConfigWithModelIfChanged,
      sanitizeAgentSpecForConfig,
      resolveNumericPlanModel,
      findLiveHostConfig,
      buildPreservedPayload,
      resolvePreservedConfig,
      rememberCapturedConfig,
      ensureSendTap,
      restoreSendTaps,
      inspectComposer,
    },
    buildDryRun: () => {
      const cid = getActiveCascadeId();
      const svcs = cid ? findHostServices(cid) : findHostServices('');
      if (svcs?.ls) ensureSendTap(svcs.ls);
      const comp = inspectComposer();
      const cached = cid ? capturedConfigs.get(cid.toLowerCase()) || null : null;
      const live = findLiveHostConfig();
      const hasCapturedConfig = Boolean(cached && isCompleteCascadeConfig(cached.cascadeConfig));
      const hasLiveHostConfig = Boolean(live && isCompleteCascadeConfig(live.cascadeConfig));
      const strategy = comp.available && !comp.hasDraft
        ? 'composer-native'
        : (hasCapturedConfig || hasLiveHostConfig || typeof svcs?.ls?.getCascadeTrajectorySteps === 'function' || typeof svcs?.ls?.getCascadeTrajectory === 'function')
          ? 'rpc-preserved'
          : 'blocked-no-config';
      return {
        cascadeId: cid,
        strategy,
        composerAvailable: comp.available,
        hasDraft: comp.hasDraft,
        hasLs: Boolean(svcs?.ls),
        hasStepsRpc: typeof svcs?.ls?.getCascadeTrajectorySteps === 'function',
        hasTrajectoryRpc: typeof svcs?.ls?.getCascadeTrajectory === 'function',
        hasCapturedConfig,
        hasLiveHostConfig,
        hasValidLiveAgentSpec: Boolean(isValidCustomAgentSpec(live?.customAgentSpec)),
        hasStore: Boolean(svcs?.store),
        hasHandoffCmd: Boolean(svcs?.handoffInfo),
        modelValue: svcs?.modelValue ?? null,
        running: cid ? isConversationRunning(svcs, cid) : false,
        anchor: (() => {
          const a = findAnchorTarget();
          return a ? { reason: a.reason, beforeId: a.before?.id || null, beforeTag: a.before?.tagName || null } : null;
        })(),
        payload: cid && (hasCapturedConfig || hasLiveHostConfig)
          ? buildPreservedPayload(cid, svcs, hasCapturedConfig ? cached : live, false)
          : null,
      };
    },
    getStatus: () => ({
      version: VERSION,
      owner: OWNER,
      rev: REV,
      mounted: host.isConnected,
      popoverOpen,
      theme: host.getAttribute('data-theme'),
      hostRect: host.isConnected ? (() => { const r = host.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })() : null,
      nextSiblingId: host.nextElementSibling?.id || null,
      parentClass: host.parentElement?.className?.toString?.().slice(0, 80) || '',
    }),
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
