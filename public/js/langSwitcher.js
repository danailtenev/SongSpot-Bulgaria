import {
  LOCALES,
  SCRIPT_MODES,
  getLocale,
  getScriptMode,
  isValidLang,
  isValidScriptMode
} from './i18n.js?v=20';
import { escapeHtml } from './utils.js?v=1';

/**
 * Modular Language & Script Switcher controller.
 *
 * Renders #langPopover dynamically from the LOCALES and SCRIPT_MODES registries
 * in i18n.js, auto-hides the script section when <= 1 script mode is configured,
 * and keeps corner/rail badges, active buttons, and [data-i18n] nodes in sync.
 */
export function createLangSwitcherController({
  state,
  el,
  onLangChange,
  onScriptChange
}) {
  let popoverRendered = false;

  function renderPopover() {
    if (!el.langPopover) return;
    const activeLoc = getLocale(state.uiLang);
    const activeScript = getScriptMode(state.scriptMode);

    const langButtonsHtml = LOCALES.map((loc) => `
      <button type="button" class="lang-option${loc.code === activeLoc.code ? ' is-active' : ''}" data-ui-lang="${escapeHtml(loc.code)}">
        <span>${escapeHtml(loc.label)}</span>
        <span class="lang-code-pill">${escapeHtml(loc.badge || loc.code.toUpperCase())}</span>
      </button>`).join('');

    const showScriptSection = SCRIPT_MODES.length > 1;
    const scriptSectionHtml = showScriptSection ? `
      <div class="lang-divider"></div>
      <div class="lang-popover-title" data-i18n="songTitlesScript">Song Titles Display</div>
      ${SCRIPT_MODES.map((mode) => `
      <button type="button" class="lang-option${mode.id === activeScript.id ? ' is-active' : ''}" data-script-mode="${escapeHtml(mode.id)}">
        <span>${escapeHtml(mode.label)}</span>
        <span>${escapeHtml(mode.shortLabel)}</span>
      </button>`).join('')}` : '';

    el.langPopover.innerHTML = `
      <div class="lang-popover-title" data-i18n="uiLanguage">UI Language</div>
      ${langButtonsHtml}${scriptSectionHtml}`;
    popoverRendered = true;
  }

  function syncUI() {
    if (!popoverRendered) renderPopover();
    const loc = getLocale(state.uiLang);
    const script = getScriptMode(state.scriptMode);

    el.html.setAttribute('lang', loc.code);
    if (el.langBadgeDot) {
      el.langBadgeDot.textContent = loc.badge || loc.code.toUpperCase();
    }
    if (el.railLangLabel) {
      el.railLangLabel.textContent = SCRIPT_MODES.length > 1
        ? `${loc.shortLabel} · ${script.shortLabel}`
        : loc.shortLabel;
    }
    el.langPopover?.querySelectorAll('[data-ui-lang]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.uiLang === loc.code);
    });
    el.langPopover?.querySelectorAll('[data-script-mode]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.scriptMode === script.id);
    });
  }

  function applyStaticTranslations(dict) {
    if (!popoverRendered) renderPopover();
    document.querySelectorAll('[data-i18n]').forEach((node) => {
      const key = node.dataset.i18n;
      if (typeof dict[key] === 'string') {
        node.textContent = dict[key];
      }
    });
  }

  function isOpen() {
    return Boolean(el.langPopover && !el.langPopover.hidden);
  }

  function close() {
    if (el.langPopover) el.langPopover.hidden = true;
  }

  function toggleFromCorner() {
    if (!el.langPopover) return;
    const willOpen = el.langPopover.hidden;
    el.langPopover.style.top = '';
    el.langPopover.style.right = '';
    el.langPopover.hidden = !willOpen;
  }

  function toggleFromRail() {
    if (!el.langPopover || !el.railLangBtn) return;
    const willOpen = el.langPopover.hidden;
    if (willOpen) {
      const rect = el.railLangBtn.getBoundingClientRect();
      el.langPopover.style.top = `${Math.round(rect.bottom + 8)}px`;
      el.langPopover.style.right = `${Math.max(12, Math.round(window.innerWidth - rect.right))}px`;
    }
    el.langPopover.hidden = !willOpen;
  }

  function wireEvents() {
    if (!popoverRendered) renderPopover();
    el.langBtn?.addEventListener('click', toggleFromCorner);
    el.railLangBtn?.addEventListener('click', toggleFromRail);

    el.langPopover?.addEventListener('click', (e) => {
      const langBtn = e.target.closest('[data-ui-lang]');
      if (langBtn) {
        const nextLang = langBtn.dataset.uiLang;
        if (isValidLang(nextLang) && nextLang !== state.uiLang) {
          state.uiLang = nextLang;
          onLangChange?.(nextLang);
        }
        return;
      }
      const scriptBtn = e.target.closest('[data-script-mode]');
      if (scriptBtn) {
        const nextScript = scriptBtn.dataset.scriptMode;
        if (isValidScriptMode(nextScript) && nextScript !== state.scriptMode) {
          state.scriptMode = nextScript;
          onScriptChange?.(nextScript);
        }
      }
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('#langPopover') && !e.target.closest('#langBtn') && !e.target.closest('#railLangBtn')) {
        close();
      }
    });
  }

  return {
    renderPopover,
    syncUI,
    applyStaticTranslations,
    isOpen,
    close,
    wireEvents
  };
}
