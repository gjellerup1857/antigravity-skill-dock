import {
  App,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import {
  DEFAULT_LOCALE,
  LOCALE_OPTIONS,
  SPONSOR_CHANNELS,
  normalizeLocale,
  getHtmlLang,
  translate,
  translateTag,
  translateSourceLabel,
} from "./i18n.js";

// Feature-detect native HTML <input type="checkbox" switch> per modern-web-guidance/switch
if (typeof HTMLInputElement !== "undefined" && !("switch" in HTMLInputElement.prototype)) {
  document.documentElement.classList.add("no-native-switch");
}

const app = new App({ name: "Skill Dock", version: "1.1.0" }, {});

function readInitialLocale() {
  try {
    const saved = localStorage.getItem("sd-locale");
    if (saved) return normalizeLocale(saved);
  } catch {
    // ignore storage restriction inside opaque iframe
  }
  return DEFAULT_LOCALE;
}

const store = {
  state: null,
  catalog: null,
  locale: readInitialLocale(), // 'en' | 'zh-TW' | 'zh-CN' | 'ja' | 'ko'
  mainTab: "project", // 'project' | 'library'
  activeTab: "skills", // 'skills' | 'rules' | 'agents' | 'mcps'
  activeScopeFilter: "all", // 'all' | 'workspace' | 'global' | 'system'
  activeQuery: "",
  libraryTab: "skills", // 'skills' | 'mcps' | 'plugins'
  mcpLibQuery: "",
  mcpSourceFilter: "all", // 'all' | 'library' | 'global-mcp' | 'global-plugin'
  query: "",
  libraryId: "",
  selectedTag: "",
  page: 1,
  pageSize: 20,
  currentDiff: null,
  currentAudit: null,
  currentMixer: null,
  mixerMode: "all", // 'selected' | 'filtered' | 'all'
  mixerSelected: new Set(), // cross-page selected skill dirNames
  mixerSelectedLibs: new Map(), // dirName -> libraryId for cross-page batch enable
  currentPendingChanges: null,
  changeDecisions: new Map(), // id -> { kind, name, action }
  pendingWorkspaceSwitch: null, // target workspace path waiting after change-review modal
  pendingPluginToggle: null, // { checkboxEl, payload }
  pendingMoveMcp: null, // serverName awaiting offload confirmation
  autoPromptedFingerprint: "",
  editingTagSkill: null,
  editingTagSet: new Set(),
  hostTheme: "", // 'light' | 'dark' | ''
  themePreference: "auto", // 'auto' | 'light' | 'dark'
};

const $ = (id) => document.getElementById(id);
const els = {
  moreMenuBtn: $("more-menu-btn"),
  moreMenuPopover: $("more-menu-popover"),
  localeMenuList: $("locale-menu-list"),
  menuSupportBtn: $("menu-support-btn"),
  sponsorDialog: $("sponsor-dialog"),
  sponsorList: $("sponsor-list"),
  themeSwitch: $("theme-switch"),
  wsSelect: $("ws-select"),
  auditBtn: $("audit-btn"),
  wsCustomInput: $("ws-custom-input"),
  wsApplyBtn: $("ws-apply-btn"),
  refreshProjectBtn: $("refresh-project-btn"),
  refreshLibraryBtn: $("refresh-library-btn"),
  mixerBtn: $("mixer-btn"),
  addMcpBtn: $("add-mcp-btn"),
  mainTabProject: $("main-tab-project"),
  mainTabLibrary: $("main-tab-library"),
  panelProject: $("panel-project"),
  panelLibrary: $("panel-library"),
  unsyncedBanner: $("unsynced-banner"),
  unsyncedText: $("unsynced-text"),
  bannerChangesBtn: $("banner-changes-btn"),
  tabSkills: $("tab-skills"),
  tabRules: $("tab-rules"),
  tabAgents: $("tab-agents"),
  tabMcps: $("tab-mcps"),
  activeSummary: $("active-summary"),
  activeSearchInput: $("active-search-input"),
  activeSearchClear: $("active-search-clear"),
  activeList: $("active-list"),
  libTabSkills: $("lib-tab-skills"),
  libTabMcps: $("lib-tab-mcps"),
  libTabPlugins: $("lib-tab-plugins"),
  skillsSearchBar: $("skills-search-bar"),
  mcpSearchBar: $("mcp-search-bar"),
  mcpSearchInput: $("mcp-search-input"),
  mcpSearchClearBtn: $("mcp-search-clear-btn"),
  mcpSourceChips: $("mcp-source-chips"),
  searchInput: $("search-input"),
  searchClearBtn: $("search-clear-btn"),
  libraryChips: $("library-chips"),
  tagChips: $("tag-chips"),
  mixerPageSelectAll: $("mixer-page-select-all"),
  mixerSelectedInfo: $("mixer-selected-info"),
  mixerClearSelBtn: $("mixer-clear-sel-btn"),
  libraryList: $("library-list"),
  paginationBar: $("pagination-bar"),
  paginationInfo: $("pagination-info"),
  pageSizeSelect: $("page-size-select"),
  paginationControls: $("pagination-controls"),
  diffDialog: $("diff-dialog"),
  diffTitle: $("diff-title"),
  diffMeta: $("diff-meta"),
  diffContent: $("diff-content"),
  diffFooter: $("diff-footer"),
  changesDialog: $("changes-dialog"),
  changesBody: $("changes-body"),
  changesFooter: $("changes-footer"),
  pluginConfirmDialog: $("plugin-confirm-dialog"),
  pluginConfirmBody: $("plugin-confirm-body"),
  pluginConfirmOk: $("plugin-confirm-ok"),
  tagDialog: $("tag-dialog"),
  tagDialogTitle: $("tag-dialog-title"),
  tagDialogSubtitle: $("tag-dialog-subtitle"),
  tagPresetGrid: $("tag-preset-grid"),
  tagCustomInput: $("tag-custom-input"),
  tagCustomAddBtn: $("tag-custom-add-btn"),
  tagResetBtn: $("tag-reset-btn"),
  tagSaveBtn: $("tag-save-btn"),
  auditDialog: $("audit-dialog"),
  auditBody: $("audit-body"),
  auditFooter: $("audit-footer"),
  mixerDialog: $("mixer-dialog"),
  mixerBody: $("mixer-body"),
  mixerFooter: $("mixer-footer"),
  mcpAddDialog: $("mcp-add-dialog"),
  mcpAddHint: $("mcp-add-hint"),
  mcpAddTextarea: $("mcp-add-textarea"),
  mcpAddError: $("mcp-add-error"),
  mcpAddSubmitBtn: $("mcp-add-submit-btn"),
  mcpMoveDialog: $("mcp-move-dialog"),
  mcpMoveBody: $("mcp-move-body"),
  mcpMoveMountChk: $("mcp-move-mount-chk"),
  mcpMoveMountLabel: $("mcp-move-mount-label"),
  mcpMoveConfirmBtn: $("mcp-move-confirm-btn"),
  toast: $("toast"),
};

function t(key, vars = null) {
  return translate(store.locale, key, vars);
}

function tTag(tag) {
  return translateTag(store.locale, tag);
}

function tSource(raw) {
  return translateSourceLabel(store.locale, raw);
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // fallback below when iframe clipboard permission is restricted
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  ta.remove();
}

function renderLocaleMenu() {
  if (!els.localeMenuList) return;
  els.localeMenuList.innerHTML = LOCALE_OPTIONS.map((opt) => {
    const active = store.locale === opt.code;
    return `
      <button type="button" class="locale-menu-item ${active ? "active" : ""}" role="menuitemradio" aria-checked="${active}" data-locale-pick="${escapeHtml(opt.code)}">
        <span>${escapeHtml(opt.label)}</span>
        <svg class="locale-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
      </button>
    `;
  }).join("");
}

function renderSponsorList() {
  if (!els.sponsorList) return;
  els.sponsorList.innerHTML = SPONSOR_CHANNELS.map(
    (ch) => `
      <div class="sponsor-card">
        <span class="sponsor-badge ${escapeHtml(ch.colorClass)}" aria-hidden="true">${escapeHtml(ch.short)}</span>
        <div class="sponsor-info">
          <div class="sponsor-name-row">
            <span class="sponsor-name">${escapeHtml(ch.name)}</span>
            <span class="sponsor-network">${escapeHtml(ch.network)}</span>
          </div>
          <div class="sponsor-value">${escapeHtml(ch.value)}</div>
        </div>
        <button type="button" class="btn btn-xs sponsor-copy-btn" data-sponsor-copy="${escapeHtml(ch.id)}">${escapeHtml(t("sponsorCopy"))}</button>
      </div>
    `
  ).join("");
}

function applyStaticI18n() {
  document.documentElement.lang = getHtmlLang(store.locale);
  for (const el of document.querySelectorAll("[data-i18n]")) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of document.querySelectorAll("[data-i18n-placeholder]")) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
  for (const el of document.querySelectorAll("[data-i18n-title]")) {
    el.title = t(el.dataset.i18nTitle);
  }
  for (const el of document.querySelectorAll("[data-i18n-aria]")) {
    el.setAttribute("aria-label", t(el.dataset.i18nAria));
  }
  for (const el of document.querySelectorAll("[data-i18n-pagesize]")) {
    el.textContent = t("pageSizeOption", { size: el.dataset.i18nPagesize });
  }
  renderLocaleMenu();
  renderSponsorList();
}

function setMoreMenuOpen(open) {
  if (!els.moreMenuPopover || !els.moreMenuBtn) return;
  const next = Boolean(open);
  els.moreMenuPopover.hidden = !next;
  els.moreMenuBtn.setAttribute("aria-expanded", String(next));
}

async function applyLocale(nextLocale, { persist = false } = {}) {
  const normalized = normalizeLocale(nextLocale);
  store.locale = normalized;
  applyStaticI18n();
  if (store.state) {
    renderAll();
  } else {
    els.activeSummary.textContent = t("totalTokensEst", { tokens: 0 });
    updateMixerSelectionUi();
  }
  if (els.tagDialog?.open && store.editingTagSkill) {
    els.tagDialogTitle.textContent = t("tagDialogTitleWithSkill", { name: store.editingTagSkill });
    renderTagPresetGrid();
  }
  try {
    localStorage.setItem("sd-locale", normalized);
  } catch {
    // ignore opaque iframe storage error
  }
  if (persist) {
    try {
      await callTool("dock_set_locale", { locale: normalized });
    } catch {
      // keep visual locale even if persistence fails
    }
  }
}

let toastTimer = null;
function showToast(msg, isError = false) {
  els.toast.textContent = msg;
  els.toast.classList.toggle("error", Boolean(isError));
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, 3600);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toFileUri(absPath) {
  const normalized = String(absPath || "").replace(/\\/g, "/");
  return normalized.startsWith("/")
    ? `file://${encodeURI(normalized)}`
    : `file:///${encodeURI(normalized)}`;
}

async function openFileInHost(absPath) {
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri: toFileUri(absPath) },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (res?.isError) {
      showToast(t("toastFilePath", { path: absPath }));
    }
  } catch {
    showToast(t("toastFilePath", { path: absPath }));
  }
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  const sc = res?.structuredContent;
  if (res?.isError || sc?.ok === false) {
    throw new Error(sc?.error || res?.content?.[0]?.text || `Tool ${name} failed`);
  }
  return sc;
}

async function refreshStateAndCatalog(forceRefresh = false, { checkAutoPrompt = false, resetPage = false } = {}) {
  try {
    if (resetPage) store.page = 1;
    const offset = (store.page - 1) * store.pageSize;
    const [stRes, catRes] = await Promise.all([
      callTool("dock_get_state", { workspace: store.state?.workspace, forceRefresh }),
      callTool("dock_search_library", {
        query: store.query,
        libraryId: store.libraryId,
        tag: store.selectedTag,
        workspace: store.state?.workspace,
        limit: store.pageSize,
        offset,
        forceRefresh,
      }),
    ]);
    store.state = stRes.state;
    store.catalog = catRes.catalog;
    const totalPages = Math.max(1, Math.ceil((store.catalog?.totalMatched || 0) / store.pageSize));
    if (store.page > totalPages) {
      store.page = totalPages;
      await searchCatalog({ resetPage: false, scrollTop: false });
      return;
    }
    renderAll();
    if (checkAutoPrompt) {
      await maybeAutoOpenPendingChanges();
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

async function searchCatalog({ resetPage = false, scrollTop = true } = {}) {
  try {
    if (resetPage) store.page = 1;
    const offset = Math.max(0, (store.page - 1) * store.pageSize);
    const res = await callTool("dock_search_library", {
      query: store.query,
      libraryId: store.libraryId,
      tag: store.selectedTag,
      workspace: store.state?.workspace,
      limit: store.pageSize,
      offset,
    });
    store.catalog = res.catalog;
    const totalPages = Math.max(1, Math.ceil((store.catalog?.totalMatched || 0) / store.pageSize));
    if (store.page > totalPages) {
      store.page = totalPages;
      const retry = await callTool("dock_search_library", {
        query: store.query,
        libraryId: store.libraryId,
        tag: store.selectedTag,
        workspace: store.state?.workspace,
        limit: store.pageSize,
        offset: (store.page - 1) * store.pageSize,
      });
      store.catalog = retry.catalog;
    }
    renderLibrarySection();
    if (scrollTop) {
      els.libraryList.scrollTop = 0;
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

function setMainTab(tab) {
  store.mainTab = tab === "library" ? "library" : "project";
  els.mainTabProject.setAttribute("aria-selected", String(store.mainTab === "project"));
  els.mainTabLibrary.setAttribute("aria-selected", String(store.mainTab === "library"));
  els.panelProject.hidden = store.mainTab !== "project";
  els.panelLibrary.hidden = store.mainTab !== "library";
}

function tagClassFor(tag) {
  const colorKey = store.catalog?.tagColors?.[tag] || "custom";
  return `tag-pill tag-${colorKey}`;
}

function renderTagsRowHtml(item, { editable = false } = {}) {
  const tags = Array.isArray(item.tags) && item.tags.length ? item.tags : ["其他"];
  const pills = tags
    .map((tg) => {
      const display = tTag(tg);
      return `<button type="button" class="${tagClassFor(tg)}" data-tag-click="${escapeHtml(tg)}" title="${escapeHtml(t("filterTagTitle", { tag: display }))}">#${escapeHtml(display)}</button>`;
    })
    .join("");
  const editBtn = editable
    ? `<button type="button" class="btn btn-xs btn-ghost" style="padding:1px 6px;font-size:10.5px;" data-action="edit-tags" data-skill="${escapeHtml(item.dirName)}" data-tags="${escapeHtml(JSON.stringify(tags))}" data-autotags="${escapeHtml(JSON.stringify(item.autoTags || tags))}" title="${escapeHtml(t("btnEditTagsTitle"))}">${escapeHtml(t("btnEditTags"))}</button>`
    : "";
  return `<div class="tag-row">${pills}${editBtn}</div>`;
}

function syncBadgeHtml(status, changedCount) {
  if (status === "synced") return "";
  if (status === "modified")
    return `<span class="badge badge-modified">${escapeHtml(t("badgeModified", { count: changedCount }))}</span>`;
  if (status === "local-only") return `<span class="badge badge-local">${escapeHtml(t("badgeLocalOnly"))}</span>`;
  return `<span class="badge badge-danger">${escapeHtml(t("badgeSourceMissing"))}</span>`;
}

function formatWorkspaceLabel(entry) {
  const absPath = typeof entry === "string" ? entry : entry.path;
  const projectLabel = typeof entry === "string" ? "" : entry.label;
  const clean = String(absPath || "").replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  const base = parts[parts.length - 1] || clean;
  const parent = parts[parts.length - 2] || "";
  const title = projectLabel || base;
  return parent ? `${title}  (${parent}/${base})` : title;
}

function renderWorkspaceHeader() {
  const st = store.state;
  if (!st) return;

  const opts = st.candidateWorkspaces || [{ path: st.workspace, label: "" }];
  els.wsSelect.innerHTML = opts
    .map((entry) => {
      const p = typeof entry === "string" ? entry : entry.path;
      const sel = p === st.workspace ? "selected" : "";
      return `<option value="${escapeHtml(p)}" title="${escapeHtml(p)}" ${sel}>${escapeHtml(formatWorkspaceLabel(entry))}</option>`;
    })
    .join("");
  els.wsSelect.title = st.workspace;
  els.wsCustomInput.value = "";

  const pendingCount = st.pendingChangesSummary?.count ?? st.summary.unsyncedSkillsCount ?? 0;
  if (pendingCount > 0) {
    els.unsyncedBanner.hidden = false;
    els.unsyncedText.innerHTML = t("bannerUnsyncedHtml", { count: pendingCount });
  } else {
    els.unsyncedBanner.hidden = true;
  }
}

function matchesActiveSearch(item, q) {
  if (!q) return true;
  const rawTags = Array.isArray(item.tags) ? item.tags : [];
  const localizedTags = rawTags.map((tg) => tTag(tg));
  const hay = [
    item.name,
    item.displayName,
    item.serverName,
    item.dirName,
    item.shortDescription,
    item.summary,
    item.endpointPreview,
    item.transport,
    item.sourceLabel,
    item.sourcePluginDir,
    item.sourcePluginName,
    item.relPath,
    item.pluginDir,
    ...(Array.isArray(item.envKeys) ? item.envKeys : []),
    ...(Array.isArray(item.headerKeys) ? item.headerKeys : []),
    ...rawTags,
    ...localizedTags,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return q
    .split(/\s+/)
    .filter(Boolean)
    .every((tok) => hay.includes(tok));
}

function renderMcpSecretsMetaHtml(m) {
  const parts = [];
  if (Array.isArray(m.envKeys) && m.envKeys.length) {
    parts.push(t("mcpEnvKeys", { keys: m.envKeys.join(", ") }));
  }
  if (Array.isArray(m.headerKeys) && m.headerKeys.length) {
    parts.push(t("mcpHeaderKeys", { keys: m.headerKeys.join(", ") }));
  }
  if (!parts.length) return "";
  return `<span class="mcp-secret-keys" title="${escapeHtml(t("mcpSecretsMaskedTip"))}">🔒 ${escapeHtml(parts.join(" · "))}</span>`;
}

function renderSwitchHtml({
  kind,
  scope,
  sourceKind = "",
  itemPath = "",
  dirName = "",
  pluginDir = "",
  pluginItemCount = 1,
  sourceLabel = "",
  toggleId = "",
  enabled = true,
  canToggle = true,
  labelText = "",
}) {
  const checkedAttr = enabled ? "checked" : "";
  const disabledAttr = canToggle ? "" : "disabled";
  const labelCls = canToggle ? "sd-switch-label" : "sd-switch-label is-disabled";
  let title = enabled ? t("switchDisableTip") : t("switchEnableTip");
  if (!canToggle) {
    title =
      scope === "builtin"
        ? t("switchBuiltinLocked")
        : pluginDir === "skill-dock"
        ? t("switchSelfLocked")
        : t("switchCannotToggle");
  } else if (pluginDir && pluginItemCount > 1) {
    title = t("switchTogglePluginTip", {
      verb: enabled ? t("verbDisable") : t("verbEnable"),
      name: sourceLabel.replace(/^(專案)?外掛:\s*/, ""),
      count: pluginItemCount,
    });
  }
  const ariaRole = !("switch" in HTMLInputElement.prototype) ? `role="switch"` : "";
  return `
    <label class="${labelCls}" title="${escapeHtml(title)}">
      <input
        type="checkbox"
        switch
        ${ariaRole}
        class="sd-switch"
        ${checkedAttr}
        ${disabledAttr}
        data-toggle-switch="1"
        data-kind="${escapeHtml(kind)}"
        data-scope="${escapeHtml(scope)}"
        data-source-kind="${escapeHtml(sourceKind)}"
        data-path="${escapeHtml(itemPath)}"
        data-dirname="${escapeHtml(dirName)}"
        data-plugindir="${escapeHtml(pluginDir)}"
        data-plugincount="${Number(pluginItemCount || 1)}"
        data-sourcelabel="${escapeHtml(sourceLabel)}"
        data-toggleid="${escapeHtml(toggleId)}"
        aria-label="${escapeHtml(labelText || title)}"
      >
    </label>
  `;
}

function scopeItemsFor(listWs, listGl, listSys = []) {
  const f = store.activeScopeFilter;
  const out = [];
  if (f === "all" || f === "workspace") out.push(...listWs);
  if (f === "all" || f === "global") out.push(...listGl);
  if (f === "all" || f === "system") out.push(...listSys);
  return out;
}

function renderActiveSection() {
  const st = store.state;
  if (!st) return;

  const wsSkills = st.activeSkills || [];
  const glSkills = st.globalSkills || [];
  const sysSkills = st.builtinSkills || [];
  const wsRules = st.activeRules || [];
  const glRules = st.globalRules || [];
  const wsAgents = st.activeAgents || [];
  const glAgents = st.globalAgents || [];
  const wsMcps = st.activeMcps || [];
  const glMcps = st.globalMcps || [];

  const scopedSkills = scopeItemsFor(wsSkills, glSkills, sysSkills);
  const scopedRules = scopeItemsFor(wsRules, glRules, []);
  const scopedAgents = scopeItemsFor(wsAgents, glAgents, []);
  const scopedMcps = scopeItemsFor(wsMcps, glMcps, []);

  const enabledSkillsCount = scopedSkills.filter((x) => x.enabled !== false).length;
  const enabledRulesCount = scopedRules.filter((x) => x.enabled !== false).length;
  const enabledAgentsCount = scopedAgents.filter((x) => x.enabled !== false).length;
  const enabledMcpsCount = scopedMcps.filter((x) => x.enabled !== false).length;

  els.tabSkills.setAttribute("aria-selected", String(store.activeTab === "skills"));
  els.tabRules.setAttribute("aria-selected", String(store.activeTab === "rules"));
  els.tabAgents.setAttribute("aria-selected", String(store.activeTab === "agents"));
  els.tabMcps.setAttribute("aria-selected", String(store.activeTab === "mcps"));
  els.tabSkills.textContent = `Skills(${enabledSkillsCount})`;
  els.tabRules.textContent = `Rules(${enabledRulesCount})`;
  els.tabAgents.textContent = `Agents(${enabledAgentsCount})`;
  els.tabMcps.textContent = `MCP(${enabledMcpsCount})`;

  // Total effective token pill pinned at bottom-right of Current Project panel
  const scopedEnabledTokens = [...scopedSkills, ...scopedRules, ...scopedAgents, ...scopedMcps]
    .filter((x) => x.enabled !== false && !x.isBuiltin)
    .reduce((acc, x) => acc + (x.tokensEst || 0), 0);
  els.activeSummary.textContent =
    store.activeScopeFilter === "system"
      ? t("totalTokensFree")
      : t("totalTokensEst", { tokens: scopedEnabledTokens.toLocaleString() });

  for (const btn of document.querySelectorAll("[data-scope-filter]")) {
    btn.classList.toggle("active", btn.dataset.scopeFilter === store.activeScopeFilter);
  }

  const q = store.activeQuery.trim().toLowerCase();
  els.activeSearchClear.hidden = !q;

  if (store.activeTab === "skills") {
    const filtered = scopedSkills.filter((x) => matchesActiveSearch(x, q));
    if (!filtered.length) {
      els.activeList.innerHTML = q
        ? `<div class="empty-state">${escapeHtml(t("emptyActiveSkillsSearch", { query: store.activeQuery }))}</div>`
        : `<div class="empty-state">${escapeHtml(t("emptyActiveSkills"))}</div>`;
      return;
    }

    els.activeList.innerHTML = filtered
      .map((sk) => {
        const isEnabled = sk.enabled !== false;
        const isWs = sk.scope === "workspace";
        const isSys = sk.scope === "builtin" || sk.isBuiltin;
        const cardCls = !isEnabled
          ? "item-card item-card-disabled"
          : isWs
          ? "item-card"
          : "item-card item-card-readonly";
        const scopeBadge = isWs
          ? `<span class="badge badge-scope-project">${escapeHtml(t("badgeProject"))}</span>`
          : isSys
          ? `<span class="badge badge-scope-system">${escapeHtml(t("badgeSystem"))}</span>`
          : `<span class="badge badge-readonly">${escapeHtml(t("badgeGlobal"))}</span>`;
        const srcBadge =
          !isSys && sk.sourceLabel
            ? `<span class="badge badge-local">${escapeHtml(tSource(sk.sourceLabel))}</span>`
            : "";
        const isStandaloneWs = isWs && sk.sourceKind !== "workspace-plugin";
        const statusBadge = isEnabled && isStandaloneWs ? syncBadgeHtml(sk.syncStatus, sk.changedFileCount) : "";
        const disabledBadge = !isEnabled ? `<span class="badge badge-neutral">${escapeHtml(t("badgeDisabled"))}</span>` : "";
        const diffBtn =
          isEnabled && isStandaloneWs && sk.syncStatus !== "synced"
            ? `<button type="button" class="btn btn-xs btn-warning" data-action="diff-skill" data-skill="${escapeHtml(sk.dirName)}">${escapeHtml(t("btnDiff"))}</button>`
            : "";
        const tokenText = isSys ? t("itemTokensFree") : `~${sk.tokensEst} tok`;
        const switchHtml = renderSwitchHtml({
          kind: "skill",
          scope: isSys ? "builtin" : isWs ? "workspace" : "global",
          sourceKind: sk.sourceKind || "",
          itemPath: sk.path,
          dirName: sk.dirName,
          pluginDir: sk.pluginDir || "",
          pluginItemCount: sk.pluginItemCount || 1,
          sourceLabel: sk.sourceLabel || "",
          toggleId: sk.toggleId || "",
          enabled: isEnabled,
          canToggle: sk.canToggle !== false,
          labelText: t("toggleItemAria", { name: sk.name }),
        });

        return `
          <div class="${cardCls}">
            <div class="item-top">
              <div class="item-name-group">
                <span class="item-name">${escapeHtml(sk.name)}</span>
                ${scopeBadge}
                ${srcBadge}
                ${statusBadge}
                ${disabledBadge}
              </div>
              <div class="item-actions">
                ${diffBtn}
                <button type="button" class="btn btn-xs btn-ghost" data-action="open-file" data-path="${escapeHtml(sk.skillMdPath)}" title="${escapeHtml(t("viewSkillTitle"))}">${escapeHtml(t("btnView"))}</button>
                ${switchHtml}
              </div>
            </div>
            <div class="item-desc">${escapeHtml(sk.shortDescription || t("noDescription"))}</div>
            <div class="item-footer">
              <div class="item-footer-left">
                ${renderTagsRowHtml(sk, { editable: isStandaloneWs && isEnabled })}
              </div>
              <span class="item-token">${escapeHtml(tokenText)}</span>
            </div>
          </div>
        `;
      })
      .join("");
  } else if (store.activeTab === "rules") {
    const filtered = scopedRules.filter((x) => matchesActiveSearch(x, q));
    if (!filtered.length) {
      els.activeList.innerHTML = q
        ? `<div class="empty-state">${escapeHtml(t("emptyActiveRulesSearch", { query: store.activeQuery }))}</div>`
        : store.activeScopeFilter === "system"
        ? `<div class="empty-state">${escapeHtml(t("emptyActiveRulesSystem"))}</div>`
        : `<div class="empty-state">${escapeHtml(t("emptyActiveRules"))}</div>`;
      return;
    }

    els.activeList.innerHTML = filtered
      .map((r) => {
        const isEnabled = r.enabled !== false;
        const isWs = r.scope === "workspace";
        const cardCls = !isEnabled
          ? "item-card item-card-disabled"
          : isWs
          ? "item-card"
          : "item-card item-card-readonly";
        const scopeBadge = isWs
          ? `<span class="badge badge-scope-project">${escapeHtml(t("badgeProject"))}</span>`
          : `<span class="badge badge-readonly">${escapeHtml(t("badgeGlobal"))}</span>`;
        const srcBadge =
          r.sourceLabel ? `<span class="badge badge-local">${escapeHtml(tSource(r.sourceLabel))}</span>` : "";
        const capBadge = r.over24KbCap ? `<span class="badge badge-danger">${escapeHtml(t("badgeOver24Kb"))}</span>` : "";
        const disabledBadge = !isEnabled ? `<span class="badge badge-neutral">${escapeHtml(t("badgeDisabled"))}</span>` : "";
        const switchHtml = renderSwitchHtml({
          kind: "rule",
          scope: isWs ? "workspace" : "global",
          sourceKind: r.sourceKind || "",
          itemPath: r.path,
          dirName: r.name,
          pluginDir: r.pluginDir || "",
          pluginItemCount: r.pluginItemCount || 1,
          sourceLabel: r.sourceLabel || "",
          toggleId: r.toggleId || "",
          enabled: isEnabled,
          canToggle: r.canToggle !== false,
          labelText: t("toggleItemAria", { name: r.name }),
        });

        return `
          <div class="${cardCls}">
            <div class="item-top">
              <div class="item-name-group">
                <span class="item-name">${escapeHtml(r.name)}</span>
                ${scopeBadge}
                ${srcBadge}
                ${disabledBadge}
                ${capBadge}
              </div>
              <div class="item-actions">
                <button type="button" class="btn btn-xs btn-ghost" data-action="open-file" data-path="${escapeHtml(r.path)}" title="${escapeHtml(t("viewRuleTitle"))}">${escapeHtml(t("btnView"))}</button>
                ${switchHtml}
              </div>
            </div>
            <div class="item-desc">${escapeHtml(r.summary || t("emptyFile"))}</div>
            <div class="item-footer">
              <div class="item-footer-left">
                <div class="item-meta"><span>${(r.bytes || 0).toLocaleString()} bytes</span></div>
              </div>
              <span class="item-token">~${r.tokensEst} tok</span>
            </div>
          </div>
        `;
      })
      .join("");
  } else if (store.activeTab === "agents") {
    const filtered = scopedAgents.filter((x) => matchesActiveSearch(x, q));
    if (!filtered.length) {
      els.activeList.innerHTML = q
        ? `<div class="empty-state">${escapeHtml(t("emptyActiveAgentsSearch", { query: store.activeQuery }))}</div>`
        : store.activeScopeFilter === "system"
        ? `<div class="empty-state">${escapeHtml(t("emptyActiveAgentsSystem"))}</div>`
        : `<div class="empty-state">${escapeHtml(t("emptyActiveAgents"))}</div>`;
      return;
    }

    els.activeList.innerHTML = filtered
      .map((ag) => {
        const isEnabled = ag.enabled !== false;
        const isWs = ag.scope === "workspace";
        const cardCls = !isEnabled
          ? "item-card item-card-disabled"
          : isWs
          ? "item-card"
          : "item-card item-card-readonly";
        const scopeBadge = isWs
          ? `<span class="badge badge-scope-project">${escapeHtml(t("badgeProject"))}</span>`
          : `<span class="badge badge-readonly">${escapeHtml(t("badgeGlobal"))}</span>`;
        const srcBadge =
          ag.sourceLabel ? `<span class="badge badge-local">${escapeHtml(tSource(ag.sourceLabel))}</span>` : "";
        const disabledBadge = !isEnabled ? `<span class="badge badge-neutral">${escapeHtml(t("badgeDisabled"))}</span>` : "";
        const switchHtml = renderSwitchHtml({
          kind: "agent",
          scope: isWs ? "workspace" : "global",
          sourceKind: ag.sourceKind || "",
          itemPath: ag.path,
          dirName: ag.name,
          pluginDir: ag.pluginDir || "",
          pluginItemCount: ag.pluginItemCount || 1,
          sourceLabel: ag.sourceLabel || "",
          toggleId: ag.toggleId || "",
          enabled: isEnabled,
          canToggle: ag.canToggle !== false,
          labelText: t("toggleItemAria", { name: ag.name }),
        });

        return `
          <div class="${cardCls}">
            <div class="item-top">
              <div class="item-name-group">
                <span class="item-name">${escapeHtml(ag.name)}</span>
                ${scopeBadge}
                ${srcBadge}
                ${disabledBadge}
              </div>
              <div class="item-actions">
                <button type="button" class="btn btn-xs btn-ghost" data-action="open-file" data-path="${escapeHtml(ag.path)}" title="${escapeHtml(t("viewAgentTitle"))}">${escapeHtml(t("btnView"))}</button>
                ${switchHtml}
              </div>
            </div>
            <div class="item-desc">${escapeHtml(ag.shortDescription || t("noDescription"))}</div>
            <div class="item-footer">
              <div class="item-footer-left">
                <div class="item-meta"><span>${escapeHtml(ag.relPath || "")}</span></div>
              </div>
              <span class="item-token">~${ag.tokensEst} tok</span>
            </div>
          </div>
        `;
      })
      .join("");
  } else {
    const filtered = scopedMcps.filter((x) => matchesActiveSearch(x, q));
    if (!filtered.length) {
      els.activeList.innerHTML = q
        ? `<div class="empty-state">${escapeHtml(t("emptyActiveMcpsSearch", { query: store.activeQuery }))}</div>`
        : store.activeScopeFilter === "system"
        ? `<div class="empty-state">${escapeHtml(t("emptyActiveMcpsSystem"))}</div>`
        : `<div class="empty-state">${escapeHtml(t("emptyActiveMcps"))}</div>`;
      return;
    }

    els.activeList.innerHTML = filtered
      .map((m) => {
        const isEnabled = m.enabled !== false;
        const isWs = m.scope === "workspace";
        const cardCls = !isEnabled
          ? "item-card item-card-disabled"
          : isWs
          ? "item-card"
          : "item-card item-card-readonly";
        const scopeBadge = isWs
          ? `<span class="badge badge-scope-project">${escapeHtml(t("badgeProject"))}</span>`
          : `<span class="badge badge-readonly">${escapeHtml(t("badgeGlobal"))}</span>`;
        const transportBadge =
          m.transport === "http"
            ? `<span class="badge badge-mcp-http">${escapeHtml(t("mcpTransportHttp"))}</span>`
            : `<span class="badge badge-mcp-stdio">${escapeHtml(t("mcpTransportStdio"))}</span>`;
        const srcBadge = m.sourceLabel
          ? `<span class="badge badge-local">${escapeHtml(tSource(m.sourceLabel))}</span>`
          : "";
        const toolsBadge =
          typeof m.toolsCount === "number"
            ? `<span class="badge badge-neutral">${escapeHtml(t("mcpToolsCount", { count: m.toolsCount }))}</span>`
            : "";
        const disabledBadge = !isEnabled
          ? `<span class="badge badge-neutral">${escapeHtml(t("badgeDisabled"))}</span>`
          : "";
        const offloadBtn = m.canMoveToLibrary
          ? `<button type="button" class="btn btn-xs" data-action="move-global-mcp" data-mcp="${escapeHtml(m.serverName || m.name)}" title="${escapeHtml(t("btnMoveToLibraryTitle"))}">${escapeHtml(t("btnMoveToLibrary"))}</button>`
          : "";
        const viewBtn = m.path
          ? `<button type="button" class="btn btn-xs btn-ghost" data-action="open-file" data-path="${escapeHtml(m.path)}" title="${escapeHtml(t("viewMcpConfigTitle"))}">${escapeHtml(t("btnView"))}</button>`
          : "";
        const switchHtml = renderSwitchHtml({
          kind: "mcp",
          scope: isWs ? "workspace" : "global",
          sourceKind: m.sourceKind || "",
          itemPath: m.path || "",
          dirName: m.serverName || m.name,
          pluginDir: m.pluginDir || "",
          pluginItemCount: m.pluginItemCount || 1,
          sourceLabel: m.sourceLabel || "",
          toggleId: m.toggleId || "",
          enabled: isEnabled,
          canToggle: m.canToggle !== false,
          labelText: t("toggleItemAria", { name: m.name }),
        });
        const secretsMeta = renderMcpSecretsMetaHtml(m);

        return `
          <div class="${cardCls}">
            <div class="item-top">
              <div class="item-name-group">
                <span class="item-name">${escapeHtml(m.name)}</span>
                ${scopeBadge}
                ${transportBadge}
                ${srcBadge}
                ${toolsBadge}
                ${disabledBadge}
              </div>
              <div class="item-actions">
                ${offloadBtn}
                ${viewBtn}
                ${switchHtml}
              </div>
            </div>
            <div class="item-desc mcp-endpoint">${escapeHtml(m.endpointPreview || t("noDescription"))}</div>
            <div class="item-footer">
              <div class="item-footer-left">
                ${secretsMeta}
              </div>
              <span class="item-token">~${m.tokensEst} tok</span>
            </div>
          </div>
        `;
      })
      .join("");
  }
}

function buildPageNumbers(current, total) {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) pages.push("…");
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < total - 1) pages.push("…");
  pages.push(total);
  return pages;
}

function renderPagination(totalMatched) {
  if (store.libraryTab !== "skills" || totalMatched <= 0) {
    els.paginationBar.hidden = true;
    return;
  }

  const totalPages = Math.max(1, Math.ceil(totalMatched / store.pageSize));
  const cur = Math.min(Math.max(1, store.page), totalPages);
  store.page = cur;

  els.paginationBar.hidden = false;
  els.pageSizeSelect.value = String(store.pageSize);
  els.paginationInfo.textContent = t("paginationInfo", {
    cur,
    total: totalPages,
    count: totalMatched.toLocaleString(),
  });

  const nums = buildPageNumbers(cur, totalPages);
  const prevLbl = escapeHtml(t("pagePrev"));
  const nextLbl = escapeHtml(t("pageNext"));
  const parts = [
    `<button type="button" class="page-btn" data-page="${cur - 1}" ${cur <= 1 ? "disabled" : ""} aria-label="${prevLbl}">${prevLbl}</button>`,
  ];
  for (const n of nums) {
    if (n === "…") {
      parts.push(`<span class="page-ellipsis" aria-hidden="true">…</span>`);
    } else {
      const isCur = n === cur;
      parts.push(
        `<button type="button" class="page-btn ${isCur ? "active" : ""}" data-page="${n}" ${isCur ? 'aria-current="page"' : ""}>${n}</button>`
      );
    }
  }
  parts.push(
    `<button type="button" class="page-btn" data-page="${cur + 1}" ${cur >= totalPages ? "disabled" : ""} aria-label="${nextLbl}">${nextLbl}</button>`
  );
  els.paginationControls.innerHTML = parts.join("");
}

function updateMixerSelectionUi() {
  const selCount = store.mixerSelected.size;
  els.mixerBtn.textContent = selCount > 0 ? t("btnMixerCount", { count: selCount }) : t("btnMixer");
  els.mixerClearSelBtn.hidden = selCount === 0;
  els.mixerSelectedInfo.textContent =
    selCount > 0 ? t("mixerSelectedHint", { count: selCount }) : t("mixerDefaultHint");

  // Sync visible enable buttons so any checked skill clearly offers batch-enable when >=2 items are selected
  if (els.libraryList) {
    for (const btn of els.libraryList.querySelectorAll('[data-action="enable-skill"]')) {
      const dir = btn.dataset.skill || "";
      const isBatchTarget = selCount > 1 && store.mixerSelected.has(dir);
      btn.textContent = isBatchTarget
        ? t("btnEnableSelectedToProject", { count: selCount })
        : t("btnEnableToProject");
      btn.title = isBatchTarget ? t("btnEnableSelectedTitle", { count: selCount }) : "";
    }
  }

  const pageItems = store.catalog?.items || [];
  if (!pageItems.length) {
    els.mixerPageSelectAll.checked = false;
    els.mixerPageSelectAll.indeterminate = false;
    return;
  }
  const checkedOnPage = pageItems.filter((it) => store.mixerSelected.has(it.dirName)).length;
  els.mixerPageSelectAll.checked = checkedOnPage === pageItems.length;
  els.mixerPageSelectAll.indeterminate = checkedOnPage > 0 && checkedOnPage < pageItems.length;
}

function renderLibrarySection() {
  const st = store.state;
  const cat = store.catalog;
  if (!st || !cat) return;

  const pluginCatalog = st.pluginCatalog || [];
  const mcpCatalog = st.mcpCatalog || [];
  els.libTabSkills.setAttribute("aria-selected", String(store.libraryTab === "skills"));
  els.libTabMcps.setAttribute("aria-selected", String(store.libraryTab === "mcps"));
  els.libTabPlugins.setAttribute("aria-selected", String(store.libraryTab === "plugins"));
  els.libTabSkills.textContent = `Skills(${cat.totalInLibraries})`;
  els.libTabMcps.textContent = t("libTabMcps", { count: mcpCatalog.length });
  els.libTabPlugins.textContent = t("libTabPlugins", { count: pluginCatalog.length });

  els.mixerBtn.hidden = store.libraryTab !== "skills";
  els.addMcpBtn.hidden = store.libraryTab !== "mcps";
  els.skillsSearchBar.hidden = store.libraryTab !== "skills";
  els.mcpSearchBar.hidden = store.libraryTab !== "mcps";
  updateMixerSelectionUi();

  if (store.libraryTab === "mcps") {
    els.paginationBar.hidden = true;
    const libCount = mcpCatalog.filter((m) => m.sourceType === "library").length;
    const globMcpCount = mcpCatalog.filter((m) => m.sourceType === "global-mcp").length;
    const globPlugCount = mcpCatalog.filter((m) => m.sourceType === "global-plugin").length;
    if (els.mcpSourceChips) {
      const chips = [
        { key: "all", label: t("mcpSrcAll", { count: mcpCatalog.length }) },
        { key: "library", label: t("mcpSrcLibrary", { count: libCount }) },
        { key: "global-mcp", label: t("mcpSrcGlobal", { count: globMcpCount }) },
        { key: "global-plugin", label: t("mcpSrcPlugins", { count: globPlugCount }) },
      ];
      els.mcpSourceChips.innerHTML = chips
        .map((c) => {
          const active = store.mcpSourceFilter === c.key ? "active" : "";
          return `<button type="button" class="chip ${active}" data-mcp-source-filter="${escapeHtml(c.key)}">${escapeHtml(c.label)}</button>`;
        })
        .join("");
    }

    const mq = store.mcpLibQuery.trim().toLowerCase();
    const scopedBySrc =
      store.mcpSourceFilter === "all"
        ? mcpCatalog
        : mcpCatalog.filter((m) => m.sourceType === store.mcpSourceFilter);
    const filtered = scopedBySrc.filter((m) => matchesActiveSearch(m, mq));

    if (!filtered.length) {
      els.libraryList.innerHTML =
        mcpCatalog.length === 0
          ? `<div class="empty-state">${t("emptyMcpLibrary")}</div>`
          : mq
          ? `<div class="empty-state">${escapeHtml(t("emptyMcpLibrarySearch", { query: store.mcpLibQuery }))}</div>`
          : `<div class="empty-state">${escapeHtml(t("emptyMcpSourceScope"))}</div>`;
      return;
    }

    els.libraryList.innerHTML = filtered
      .map((m) => {
        const transportBadge =
          m.transport === "http"
            ? `<span class="badge badge-mcp-http">${escapeHtml(t("mcpTransportHttp"))}</span>`
            : `<span class="badge badge-mcp-stdio">${escapeHtml(t("mcpTransportStdio"))}</span>`;
        const srcBadge = m.sourceLabel
          ? `<span class="badge badge-local">${escapeHtml(tSource(m.sourceLabel))}</span>`
          : "";
        const globalStateBadge =
          m.globalEnabled === true
            ? `<span class="badge badge-synced">${escapeHtml(t("badgeGlobalActive"))}</span>`
            : m.globalEnabled === false
            ? `<span class="badge badge-neutral">${escapeHtml(t("badgeGlobalInactive"))}</span>`
            : "";
        const toolsBadge =
          typeof m.toolsCount === "number"
            ? `<span class="badge badge-neutral">${escapeHtml(t("mcpToolsCount", { count: m.toolsCount }))}</span>`
            : "";
        let actionArea = "";
        if (m.isMountedInWorkspace) {
          const statusLbl = m.isEnabledInWorkspace ? t("badgeMounted") : t("badgeProjectDisabled");
          if (m.isManagedMount) {
            actionArea = `
              <span class="badge badge-synced">${escapeHtml(statusLbl)}</span>
              <button type="button" class="btn btn-xs btn-danger" data-action="unmount-mcp" data-mcp="${escapeHtml(m.serverName)}" data-plugindir="${escapeHtml(m.mountedPluginDir || "")}" data-sourceplugindir="${escapeHtml(m.sourcePluginDir || "")}">${escapeHtml(t("btnUnmount"))}</button>
            `;
          } else {
            actionArea = `
              <span class="badge badge-synced">${escapeHtml(statusLbl)}</span>
              <span class="badge badge-neutral">${escapeHtml(t("badgeViaPlugin", { plugin: m.mountedPluginDir }))}</span>
            `;
          }
        } else {
          actionArea = `<button type="button" class="btn btn-xs btn-primary" data-action="mount-mcp" data-mcp="${escapeHtml(m.serverName)}" data-sourcetype="${escapeHtml(m.sourceType || "library")}" data-sourceplugindir="${escapeHtml(m.sourcePluginDir || "")}">${escapeHtml(t("btnEnableToProject"))}</button>`;
        }
        const offloadBtn = m.canMoveToLibrary
          ? `<button type="button" class="btn btn-xs" data-action="move-global-mcp" data-mcp="${escapeHtml(m.serverName)}" title="${escapeHtml(t("btnMoveToLibraryTitle"))}">${escapeHtml(t("btnMoveToLibrary"))}</button>`
          : "";
        const viewBtn = m.configPath
          ? `<button type="button" class="btn btn-xs btn-ghost" data-action="open-file" data-path="${escapeHtml(m.configPath)}" title="${escapeHtml(t("viewMcpConfigTitle"))}">${escapeHtml(t("btnView"))}</button>`
          : "";
        const delBtn = m.canDeleteFromLibrary
          ? `<button type="button" class="btn btn-xs btn-ghost" data-action="remove-mcp-lib" data-mcp="${escapeHtml(m.serverName)}" title="${escapeHtml(t("btnDeleteMcpTitle"))}">${escapeHtml(t("btnDeleteMcp"))}</button>`
          : "";
        const secretsMeta = renderMcpSecretsMetaHtml(m);
        const fallbackFooter =
          m.sourceType === "library"
            ? "~/.skill-dock/mcp-library/mcp_library.json"
            : m.sourceType === "global-mcp"
            ? "~/.gemini/config/mcp_config.json"
            : `~/.gemini/config/plugins/${m.sourcePluginDir}/mcp_config.json`;

        return `
          <div class="item-card">
            <div class="item-top">
              <div class="item-name-group">
                <span class="item-name">${escapeHtml(m.displayName || m.name)}</span>
                ${transportBadge}
                ${srcBadge}
                ${globalStateBadge}
                ${toolsBadge}
              </div>
              <div class="item-actions">
                ${actionArea}
                ${offloadBtn}
                ${viewBtn}
                ${delBtn}
              </div>
            </div>
            <div class="item-desc mcp-endpoint">${escapeHtml(m.endpointPreview || t("noDescription"))}</div>
            <div class="item-footer">
              <div class="item-footer-left">
                ${secretsMeta || `<div class="item-meta"><span>${escapeHtml(fallbackFooter)}</span></div>`}
              </div>
              <span class="item-token">~${m.tokensEst} tok</span>
            </div>
          </div>
        `;
      })
      .join("");
    return;
  }

  if (store.libraryTab === "plugins") {
    els.paginationBar.hidden = true;

    if (!pluginCatalog.length) {
      els.libraryList.innerHTML = `<div class="empty-state">${escapeHtml(t("emptyPluginLibrary"))}</div>`;
      return;
    }

    els.libraryList.innerHTML = pluginCatalog
      .map((pl) => {
        const mcpBadge = pl.hasMcp
          ? `<span class="badge badge-local">${escapeHtml(t("badgeWithMcp", { servers: (pl.mcpServers || []).join(", ") }))}</span>`
          : "";
        const countParts = [];
        if (pl.skillsCount) countParts.push(`${pl.skillsCount} Skills`);
        if (pl.rulesCount) countParts.push(`${pl.rulesCount} Rules`);
        if (pl.agentsCount) countParts.push(`${pl.agentsCount} Agents`);
        const preview = (pl.skillsPreview || []).length
          ? t("pluginIncludes", {
              items: pl.skillsPreview.join(", "),
              more: pl.skillsCount > pl.skillsPreview.length ? t("pluginIncludesMore") : "",
            })
          : "";
        const actionArea = pl.isMountedInWorkspace
          ? `<span class="badge badge-synced">${escapeHtml(pl.isEnabledInWorkspace ? t("badgeMounted") : t("badgeProjectDisabled"))}</span>
             <button type="button" class="btn btn-xs btn-danger" data-action="unmount-plugin" data-plugin="${escapeHtml(pl.dirName)}">${escapeHtml(t("btnUnmount"))}</button>`
          : `<button type="button" class="btn btn-xs btn-primary" data-action="mount-plugin" data-plugin="${escapeHtml(pl.dirName)}">${escapeHtml(t("btnMountToProject"))}</button>`;

        return `
          <div class="item-card">
            <div class="item-top">
              <div class="item-name-group">
                <span class="item-name">${escapeHtml(pl.displayName)}</span>
                ${mcpBadge}
                <span class="badge badge-neutral">${escapeHtml(countParts.join(" · ") || t("badgePluginFallback"))}</span>
              </div>
              <div class="item-actions">${actionArea}</div>
            </div>
            <div class="item-desc">${escapeHtml(pl.description || preview || t("noDescription"))}</div>
            <div class="item-footer">
              <div class="item-footer-left">
                ${preview ? `<div class="item-meta"><span>${escapeHtml(preview)}</span></div>` : ""}
              </div>
              <span class="item-token">~${pl.tokensEst} tok</span>
            </div>
          </div>
        `;
      })
      .join("");
    return;
  }

  els.skillsSearchBar.hidden = false;
  const enabledLibs = (st.libraries || []).filter((l) => l.enabled);
  const chipAllActive = store.libraryId === "" ? "active" : "";
  els.libraryChips.innerHTML =
    `<button type="button" class="chip ${chipAllActive}" data-lib-filter="">${escapeHtml(t("allLibrariesChip", { count: cat.totalInLibraries }))}</button>` +
    enabledLibs
      .map((l) => {
        const active = store.libraryId === l.id ? "active" : "";
        return `<button type="button" class="chip ${active}" data-lib-filter="${escapeHtml(l.id)}">${escapeHtml(l.name)}</button>`;
      })
      .join("");

  const tagCounts = cat.tagCounts || [];
  const allTagActive = store.selectedTag === "" ? "active" : "";
  els.tagChips.innerHTML =
    `<button type="button" class="tag-chip ${allTagActive}" data-tag-filter="">${escapeHtml(t("allTagsChip"))}</button>` +
    tagCounts
      .map((tc) => {
        const active = store.selectedTag === tc.tag ? "active" : "";
        return `<button type="button" class="tag-chip ${active}" data-tag-filter="${escapeHtml(tc.tag)}">#${escapeHtml(tTag(tc.tag))} <span>${tc.count}</span></button>`;
      })
      .join("");

  if (!cat.items.length) {
    els.libraryList.innerHTML =
      cat.totalInLibraries === 0
        ? `<div class="empty-state">${t("emptyLibraryOnboarding")}</div>`
        : `<div class="empty-state">${escapeHtml(t("emptyLibraryNoMatch"))}</div>`;
    renderPagination(0);
    return;
  }

  els.libraryList.innerHTML = cat.items
    .map((it) => {
      const comps = (it.companions || [])
        .map((c) => `<span class="badge badge-neutral">${escapeHtml(c)}/</span>`)
        .join("");
      const isSelected = store.mixerSelected.has(it.dirName);
      const selCount = store.mixerSelected.size;
      const isBatchBtn = isSelected && selCount > 1;
      const enableBtnLabel = isBatchBtn
        ? t("btnEnableSelectedToProject", { count: selCount })
        : t("btnEnableToProject");
      const enableBtnTitle = isBatchBtn
        ? ` title="${escapeHtml(t("btnEnableSelectedTitle", { count: selCount }))}"`
        : "";
      const actionBtn = it.isEnabledInWorkspace
        ? `<span class="badge badge-synced">${escapeHtml(t("badgeEnabled"))}</span>`
        : `<button type="button" class="btn btn-xs btn-primary" data-action="enable-skill" data-skill="${escapeHtml(it.dirName)}" data-lib="${escapeHtml(it.libraryId)}"${enableBtnTitle}>${escapeHtml(enableBtnLabel)}</button>`;
      const alsoText = it.alsoIn?.length ? t("alsoInLibraries", { libs: it.alsoIn.join(", ") }) : "";
      const scoreHtml =
        store.query && it.score
          ? `<span class="badge badge-local">${escapeHtml(t("badgeRelevance", { score: it.score }))}</span>`
          : "";

      return `
        <div class="item-card library-card-deferred ${isSelected ? "item-card-selected" : ""}">
          <div class="item-top">
            <div class="item-name-group">
              <input type="checkbox" class="lib-select-chk" data-mixer-select="${escapeHtml(it.dirName)}" data-lib="${escapeHtml(it.libraryId)}" ${isSelected ? "checked" : ""} aria-label="${escapeHtml(t("selectForMixerAria", { name: it.name }))}">
              <span class="item-name">${escapeHtml(it.name)}</span>
              ${comps}
              ${it.manualOnly ? `<span class="badge badge-neutral">${escapeHtml(t("badgeManual"))}</span>` : ""}
            </div>
            <div class="item-actions">
              <button type="button" class="btn btn-xs btn-ghost" data-action="open-file" data-path="${escapeHtml(it.skillMdPath)}" title="${escapeHtml(t("previewSkillTitle"))}">${escapeHtml(t("btnPreview"))}</button>
              ${actionBtn}
            </div>
          </div>
          <div class="item-desc">${escapeHtml(it.shortDescription || t("noDescription"))}</div>
          <div class="item-footer">
            <div class="item-footer-left">
              ${renderTagsRowHtml(it, { editable: true })}
              <div class="item-meta">
                ${scoreHtml}
                <span>${escapeHtml(it.libraryName)}${escapeHtml(alsoText)}</span>
              </div>
            </div>
            <span class="item-token">~${it.tokensEst} tok</span>
          </div>
        </div>
      `;
    })
    .join("");

  renderPagination(cat.totalMatched);
}

function renderAll() {
  setMainTab(store.mainTab);
  renderWorkspaceHeader();
  renderActiveSection();
  renderLibrarySection();
}

function formatPatchHtml(patchText) {
  return escapeHtml(patchText || "")
    .split("\n")
    .map((ln) => {
      if (ln.startsWith("+") && !ln.startsWith("+++")) return `<span class="diff-line-add">${ln}</span>`;
      if (ln.startsWith("-") && !ln.startsWith("---")) return `<span class="diff-line-del">${ln}</span>`;
      if (ln.startsWith("@@")) return `<span class="diff-line-hunk">${ln}</span>`;
      return `<span>${ln}</span>\n`;
    })
    .join("");
}

function openDiffDialog(diff) {
  store.currentDiff = diff;
  els.diffTitle.textContent = t("diffTitleWithSkill", { name: diff.skillName });
  const libInfo = diff.libraryPath
    ? t("diffLibraryPath", { path: escapeHtml(diff.libraryPath) })
    : t("diffLocalOnlyNote");

  els.diffMeta.innerHTML = `
    <div style="font-size:12px;color:var(--sd-text-muted);display:flex;flex-direction:column;gap:4px;">
      <div>${t("diffWorkspacePath", { path: escapeHtml(diff.workspacePath) })}</div>
      <div>${libInfo}</div>
    </div>
  `;

  if (!diff.changes.length && diff.libraryPath) {
    els.diffContent.innerHTML = `<div class="empty-state">${escapeHtml(t("diffIdentical"))}</div>`;
  } else {
    els.diffContent.innerHTML = diff.changes
      .map((ch) => {
        const badgeCls =
          ch.status === "added" ? "badge-synced" : ch.status === "deleted" ? "badge-danger" : "badge-modified";
        return `
          <div class="diff-file">
            <div class="diff-file-head">
              <span>${escapeHtml(ch.file)}</span>
              <span class="badge ${badgeCls}">${escapeHtml(ch.status)}</span>
            </div>
            <pre class="diff-pre">${formatPatchHtml(ch.patch)}</pre>
          </div>
        `;
      })
      .join("");
  }

  const syncLabel = diff.libraryPath ? t("diffSyncOverwrite") : t("diffSyncAdd");
  const syncAndDelLabel = diff.libraryPath ? t("diffSyncOverwriteRemove") : t("diffSyncAddRemove");

  els.diffFooter.innerHTML = `
    <button type="button" class="btn btn-danger" data-diff-action="delete_only">${escapeHtml(t("diffDeleteOnly"))}</button>
    <span class="spacer"></span>
    <button type="button" class="btn" data-diff-action="cancel" autofocus>${escapeHtml(t("diffKeepProject"))}</button>
    ${
      diff.hasDifferences
        ? `<button type="button" class="btn btn-success" data-diff-action="sync_only">${escapeHtml(syncLabel)}</button>
           <button type="button" class="btn btn-primary" data-diff-action="sync_and_remove">${escapeHtml(syncAndDelLabel)}</button>`
        : ""
    }
  `;

  els.diffDialog.returnValue = "";
  els.diffDialog.showModal();
}

async function openPendingChangesDialog({ pendingSwitchTo = null } = {}) {
  if (!store.state?.workspace) return;
  try {
    const res = await callTool("dock_get_pending_changes", { workspace: store.state.workspace });
    const pending = res.pending;
    store.currentPendingChanges = pending;
    store.pendingWorkspaceSwitch = pendingSwitchTo;
    store.changeDecisions.clear();

    if (!pending.items.length) {
      if (pendingSwitchTo) {
        await performWorkspaceSwitch(pendingSwitchTo);
      } else {
        showToast(t("changesEmptyToast"));
      }
      return;
    }

    const headerNotice = pendingSwitchTo
      ? `<div style="font-size:12px;color:var(--sd-text-muted);">${t("changesNoticeSwitch", { count: pending.items.length })}</div>`
      : `<div style="font-size:12px;color:var(--sd-text-muted);">${t("changesNoticeDefault", { count: pending.items.length })}</div>`;

    const kindLabel = (k) => (k === "skill" ? "Skill" : k === "rule" ? "Rule" : "Agent");

    els.changesBody.innerHTML =
      headerNotice +
      pending.items
        .map((item, idx) => {
          const defaultAct = "overwrite_library";
          store.changeDecisions.set(item.id, { kind: item.kind, name: item.name, action: defaultAct });
          const statusText =
            item.status === "local-only"
              ? t("changeStatusLocalOnly")
              : item.hasLibraryOriginal
              ? t("changeStatusDiffLib")
              : t("changeStatusDiffSession");
          const diffHtml = (item.changes || [])
            .map(
              (ch) => `
              <div class="diff-file">
                <div class="diff-file-head">
                  <span>${escapeHtml(ch.file)}</span>
                  <span class="badge badge-modified">${escapeHtml(ch.status)}</span>
                </div>
                <pre class="diff-pre">${formatPatchHtml(ch.patch)}</pre>
              </div>
            `
            )
            .join("");

          return `
            <div class="change-card">
              <div class="change-card-head">
                <div class="item-name-group">
                  <span class="badge badge-scope-project">${kindLabel(item.kind)}</span>
                  <span class="item-name">${escapeHtml(item.displayName || item.name)}</span>
                  <span class="badge badge-modified">${escapeHtml(statusText)}</span>
                </div>
                <select class="select-sm" data-change-select="${escapeHtml(item.id)}" aria-label="${escapeHtml(t("changeActionAria", { name: item.name }))}">
                  <option value="overwrite_library" selected>${escapeHtml(t("changeOptOverwrite"))}</option>
                  <option value="overwrite_and_remove">${escapeHtml(t("changeOptOverwriteRemove"))}</option>
                  ${
                    item.hasLibraryOriginal || item.status === "modified-local"
                      ? `<option value="revert_to_original">${escapeHtml(t("changeOptRevert"))}</option>`
                      : ""
                  }
                  <option value="keep_project">${escapeHtml(t("changeOptKeep"))}</option>
                </select>
              </div>
              <div class="item-meta">
                <span>${escapeHtml(t("changeMetaProject", { path: item.workspacePath }))}</span>
                ${item.libraryPath ? `<span>${escapeHtml(t("changeMetaLibrary", { path: item.libraryPath }))}</span>` : ""}
              </div>
              <details class="change-diff-details" ${idx === 0 ? "open" : ""}>
                <summary>${escapeHtml(t("changeDetailsSummary", { count: item.changesCount }))}</summary>
                <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">${diffHtml}</div>
              </details>
            </div>
          `;
        })
        .join("");

    els.changesFooter.innerHTML = `
      <button type="button" class="btn btn-xs" data-changes-action="dismiss">${escapeHtml(pendingSwitchTo ? t("changeBtnSkipSwitch") : t("changeBtnSkip"))}</button>
      <span class="spacer"></span>
      <form method="dialog"><button type="submit" class="btn" autofocus>${escapeHtml(t("btnCancel"))}</button></form>
      <button type="button" class="btn btn-primary" data-changes-action="apply">${escapeHtml(pendingSwitchTo ? t("changeBtnApplySwitch") : t("changeBtnApply"))}</button>
    `;

    els.changesDialog.returnValue = "";
    els.changesDialog.showModal();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function maybeAutoOpenPendingChanges() {
  const summary = store.state?.pendingChangesSummary;
  if (!summary || summary.count <= 0 || summary.dismissed) return;
  if (!summary.fingerprint || summary.fingerprint === store.autoPromptedFingerprint) return;
  if (
    els.changesDialog.open ||
    els.auditDialog.open ||
    els.diffDialog.open ||
    els.sponsorDialog.open ||
    els.mcpAddDialog?.open ||
    els.mcpMoveDialog?.open
  ) return;
  store.autoPromptedFingerprint = summary.fingerprint;
  await openPendingChangesDialog({ pendingSwitchTo: null });
}

async function performWorkspaceSwitch(targetWs) {
  const res = await callTool("dock_get_state", { workspace: targetWs, forceRefresh: true });
  store.state = res.state;
  store.activeQuery = "";
  els.activeSearchInput.value = "";
  await searchCatalog({ resetPage: true, scrollTop: true });
  renderAll();
  showToast(t("toastSwitchedWs", { path: res.state.workspace }));
  await maybeAutoOpenPendingChanges();
}

async function requestWorkspaceSwitch(targetWs) {
  if (!targetWs || targetWs === store.state?.workspace) return;
  const pendingCount = store.state?.pendingChangesSummary?.count ?? 0;
  if (pendingCount > 0) {
    await openPendingChangesDialog({ pendingSwitchTo: targetWs });
  } else {
    await performWorkspaceSwitch(targetWs);
  }
}

async function executeToggleSwitch(checkboxEl, payload) {
  try {
    checkboxEl.disabled = true;
    const res = await callTool("dock_toggle_item", {
      workspace: store.state?.workspace,
      ...payload,
    });
    store.state = res.state;
    await searchCatalog({ resetPage: false, scrollTop: false });
    renderAll();
    const stateLabel = payload.enable ? t("toastStateOn") : t("toastStateOff");
    showToast(
      payload.kind === "mcp" || res.toggled === "global-mcp"
        ? t("toastMcpToggled", {
            state: stateLabel,
            name: payload.dirName || payload.pluginDir || payload.toggleId,
          })
        : res.toggled === "plugin" || res.toggled === "workspace-plugin"
        ? t("toastToggledPlugin", {
            state: stateLabel,
            name: payload.sourceLabel.replace(/^(專案)?外掛:\s*/, "") || payload.pluginDir,
          })
        : t("toastToggledItem", { state: stateLabel, name: payload.dirName || payload.toggleId })
    );
  } catch (err) {
    checkboxEl.checked = !payload.enable;
    checkboxEl.disabled = false;
    showToast(err.message, true);
  }
}

function openAuditDialog(audit) {
  store.currentAudit = audit;
  const s = audit.summary;
  const caps = app.getHostCapabilities() || {};
  const canSendMessage = Boolean(caps.message);
  const canUpdateContext = Boolean(caps.updateModelContext);

  const findingsHtml = audit.findings.length
    ? audit.findings
        .map((f) => {
          const sevCls = f.severity === "high" ? "badge-danger" : f.severity === "medium" ? "badge-modified" : "badge-local";
          const sevLbl = f.severity === "high" ? t("auditSevHigh") : f.severity === "medium" ? t("auditSevMedium") : t("auditSevLow");
          return `
            <div class="audit-finding sev-${escapeHtml(f.severity)}">
              <div class="item-top">
                <div class="item-name-group">
                  <span class="badge ${sevCls}">${escapeHtml(sevLbl)}</span>
                  <span class="item-name">${escapeHtml(f.target)}</span>
                </div>
                ${
                  f.path
                    ? `<button type="button" class="btn btn-xs btn-ghost" data-action="open-file" data-path="${escapeHtml(f.path)}">${escapeHtml(t("btnViewFile"))}</button>`
                    : ""
                }
              </div>
              <div style="font-weight:600;font-size:12px;">${escapeHtml(f.title)}</div>
              <div style="font-size:11.5px;color:var(--sd-text-muted);">${escapeHtml(f.detail)}</div>
            </div>
          `;
        })
        .join("")
    : `<div class="empty-state">${escapeHtml(t("auditNoFindings"))}</div>`;

  const surfaceHint = !canSendMessage
    ? `<div class="unsynced-banner" style="padding:7px 10px;"><div>${t("auditSurfaceHint")}</div></div>`
    : "";

  els.auditBody.innerHTML = `
    <div style="font-size:12px;color:var(--sd-text-muted);">${t("auditProjectLabel", { path: escapeHtml(s.workspace) })}</div>
    ${surfaceHint}
    <div class="audit-kpi-grid">
      <div class="audit-kpi"><span class="audit-kpi-label">${escapeHtml(t("auditKpiSkills"))}</span><span class="audit-kpi-val">${s.skillsCount}+${s.globalSkillsCount || 0}</span></div>
      <div class="audit-kpi"><span class="audit-kpi-label">${escapeHtml(t("auditKpiRules"))}</span><span class="audit-kpi-val">${s.rulesCount}+${s.globalRulesCount || 0}</span></div>
      <div class="audit-kpi"><span class="audit-kpi-label">${escapeHtml(t("auditKpiAgents"))}</span><span class="audit-kpi-val">${s.agentsCount}+${s.globalAgentsCount || 0}</span></div>
      <div class="audit-kpi"><span class="audit-kpi-label">${escapeHtml(t("auditKpiMcps"))}</span><span class="audit-kpi-val">${s.mcpsCount || 0}+${s.globalMcpsCount || 0}</span></div>
      <div class="audit-kpi"><span class="audit-kpi-label">${escapeHtml(t("auditKpiTokens"))}</span><span class="audit-kpi-val">~${s.totalTokensEst.toLocaleString()}</span></div>
      <div class="audit-kpi"><span class="audit-kpi-label">${escapeHtml(t("auditKpiFindings"))}</span><span class="audit-kpi-val">${s.findingsCount}</span></div>
    </div>
    <div style="font-weight:700;font-size:12px;">${escapeHtml(t("auditFindingsHeading"))}</div>
    <div class="clean-card-stack">${findingsHtml}</div>
    <details>
      <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--sd-text-muted);">${escapeHtml(t("auditPreviewSummary"))}</summary>
      <pre class="audit-prompt-preview">${escapeHtml(audit.prompt)}</pre>
    </details>
  `;

  const totalAssets =
    s.skillsCount + s.rulesCount + s.agentsCount + (s.mcpsCount || 0) +
    (s.globalSkillsCount || 0) + (s.globalRulesCount || 0) + (s.globalAgentsCount || 0) + (s.globalMcpsCount || 0);
  const emptyDisabled = totalAssets === 0 ? "disabled" : "";
  els.auditFooter.innerHTML = `
    <button type="button" class="btn btn-xs" data-audit-action="copy" ${emptyDisabled}>${escapeHtml(t("auditBtnCopy"))}</button>
    ${
      canUpdateContext
        ? `<button type="button" class="btn btn-xs" data-audit-action="attach" ${emptyDisabled}>${escapeHtml(t("auditBtnAttach"))}</button>`
        : ""
    }
    <span class="spacer"></span>
    <form method="dialog"><button type="submit" class="btn" autofocus>${escapeHtml(t("btnClose"))}</button></form>
    ${
      canSendMessage
        ? `<button type="button" class="btn btn-primary" data-audit-action="send" ${emptyDisabled}>${escapeHtml(t("auditBtnSend"))}</button>`
        : ""
    }
  `;

  els.auditDialog.returnValue = "";
  els.auditDialog.showModal();
}

async function loadAndRenderMixer(mode, { openModal = false } = {}) {
  const safeMode = mode === "selected" ? "selected" : "all";
  store.mixerMode = safeMode;
  const selCount = store.mixerSelected.size;
  const libTotal = store.catalog?.totalInLibraries ?? store.state?.summary?.libraryTotalSkills ?? 0;

  try {
    els.mixerBtn.disabled = true;
    const res = await callTool("dock_prepare_skill_mixer", {
      mode: safeMode,
      selectedSkills: Array.from(store.mixerSelected),
    });
    const mixer = res.mixer;
    store.currentMixer = mixer;
    const s = mixer.summary;
    const caps = app.getHostCapabilities() || {};
    const canSendMessage = Boolean(caps.message);
    const canUpdateContext = Boolean(caps.updateModelContext);

    const modeBar = `
      <div class="mixer-mode-bar" role="group" aria-label="${escapeHtml(t("mixerScopeAria"))}">
        <button type="button" class="chip ${safeMode === "selected" ? "active" : ""}" data-mixer-mode="selected">${escapeHtml(t("mixerModeSelected", { count: selCount }))}</button>
        <button type="button" class="chip ${safeMode === "all" ? "active" : ""}" data-mixer-mode="all">${escapeHtml(t("mixerModeAll", { count: libTotal }))}</button>
      </div>
    `;

    const surfaceHint = !canSendMessage
      ? `<div class="unsynced-banner" style="padding:7px 10px;"><div>${t("mixerSurfaceHint")}</div></div>`
      : "";

    let detailHtml = "";
    if (mixer.analyzedCount === 0) {
      detailHtml = `<div class="empty-state">${escapeHtml(t("mixerEmptySelection"))}</div>`;
    } else {
      const clustersHtml = mixer.clusters.length
        ? mixer.clusters
            .slice(0, 12)
            .map((c, idx) => {
              const sevCls = c.severity === "high" ? "badge-danger" : c.severity === "medium" ? "badge-modified" : "badge-local";
              const sevLbl = c.severity === "high" ? t("mixerSevHigh") : c.severity === "medium" ? t("mixerSevMedium") : t("mixerSevLow");
              const membersHtml = c.members
                .slice(0, 6)
                .map(
                  (m) => `
                  <div class="mixer-member-row">
                    <div class="mixer-member-info">
                      <span class="mixer-member-name">${escapeHtml(m.dirName)}</span>
                      <span class="mixer-member-meta">${escapeHtml(m.libraryName)} · ~${m.tokensEst} tok</span>
                    </div>
                    <button type="button" class="btn btn-xs btn-ghost" data-action="open-file" data-path="${escapeHtml(m.skillMdPath)}">${escapeHtml(t("btnView"))}</button>
                  </div>
                `
                )
                .join("");
              return `
                <article class="mixer-cluster">
                  <div class="mixer-card-eyebrow">
                    <span class="badge ${sevCls}">${escapeHtml(sevLbl)} · ${c.percent}%</span>
                    <span>${escapeHtml(c.reasons.join(" / "))}</span>
                  </div>
                  <div class="mixer-card-title">${escapeHtml(t("mixerClusterTitle", { index: idx + 1, count: c.count }))}</div>
                  ${c.sharedKeywords.length ? `<div class="mixer-card-sub">${escapeHtml(t("mixerSharedKeywords", { keywords: c.sharedKeywords.join(", ") }))}</div>` : ""}
                  <div class="mixer-member-list">${membersHtml}</div>
                </article>
              `;
            })
            .join("")
        : `<div class="empty-state">${escapeHtml(t("mixerNoClusters"))}</div>`;

      detailHtml = `
        <div class="audit-kpi-grid">
          <div class="audit-kpi"><span class="audit-kpi-label">${escapeHtml(t("mixerKpiScanned"))}</span><span class="audit-kpi-val">${s.analyzedCount}</span></div>
          <div class="audit-kpi"><span class="audit-kpi-label">${escapeHtml(t("mixerKpiClusters"))}</span><span class="audit-kpi-val">${s.clustersCount}</span></div>
          <div class="audit-kpi"><span class="audit-kpi-label">${escapeHtml(t("mixerKpiHighDup"))}</span><span class="audit-kpi-val">${s.highDupClustersCount}</span></div>
          <div class="audit-kpi"><span class="audit-kpi-label">${escapeHtml(t("mixerKpiRemovable"))}</span><span class="audit-kpi-val">~${s.estimatedRemovableSkills}</span></div>
        </div>
        <div style="font-size:11.5px;color:var(--sd-text-muted);">
          ${escapeHtml(t("mixerScopeMeta", { scope: mixer.filterSummary || safeMode, ms: mixer.elapsedMs, saved: mixer.reportPath ? t("mixerReportSaved") : "" }))}
        </div>
        <div style="font-weight:700;font-size:12px;">${escapeHtml(t("mixerClustersHeading", { shown: Math.min(12, mixer.clusters.length), total: mixer.clusters.length }))}</div>
        <div class="clean-card-stack">${clustersHtml}</div>
        <details>
          <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--sd-text-muted);">${escapeHtml(t("mixerPreviewSummary"))}</summary>
          <pre class="audit-prompt-preview">${escapeHtml(mixer.prompt)}</pre>
        </details>
      `;
    }

    els.mixerBody.innerHTML = `${modeBar}${surfaceHint}${detailHtml}`;

    const disabledAttr = mixer.analyzedCount === 0 ? "disabled" : "";
    els.mixerFooter.innerHTML = `
      <button type="button" class="btn btn-xs" data-mixer-action="copy" ${disabledAttr}>${escapeHtml(t("mixerBtnCopy"))}</button>
      ${
        canUpdateContext
          ? `<button type="button" class="btn btn-xs" data-mixer-action="attach" ${disabledAttr}>${escapeHtml(t("mixerBtnAttach"))}</button>`
          : ""
      }
      <span class="spacer"></span>
      <form method="dialog"><button type="submit" class="btn" autofocus>${escapeHtml(t("btnClose"))}</button></form>
      ${
        canSendMessage
          ? `<button type="button" class="btn btn-primary" data-mixer-action="send" ${disabledAttr}>${escapeHtml(t("mixerBtnSend"))}</button>`
          : ""
      }
    `;

    if (openModal && !els.mixerDialog.open) {
      els.mixerDialog.returnValue = "";
      els.mixerDialog.showModal();
    }
  } catch (err) {
    showToast(err.message, true);
  } finally {
    els.mixerBtn.disabled = false;
  }
}

// Primary tab switching: 當前專案 | 總庫
els.mainTabProject.addEventListener("click", () => setMainTab("project"));
els.mainTabLibrary.addEventListener("click", () => setMainTab("library"));

// Event Wiring
els.wsSelect.addEventListener("change", async () => {
  const target = els.wsSelect.value;
  try {
    await requestWorkspaceSwitch(target);
  } catch (err) {
    els.wsSelect.value = store.state?.workspace || "";
    showToast(err.message, true);
  }
});

els.wsApplyBtn.addEventListener("click", async () => {
  const custom = els.wsCustomInput.value.trim();
  if (!custom) return;
  try {
    await requestWorkspaceSwitch(custom);
  } catch (err) {
    showToast(err.message, true);
  }
});

els.refreshProjectBtn.addEventListener("click", () => refreshStateAndCatalog(true));
els.refreshLibraryBtn.addEventListener("click", () => refreshStateAndCatalog(true));
els.bannerChangesBtn.addEventListener("click", () => openPendingChangesDialog({ pendingSwitchTo: null }));

// Skill Mixer multi-select & modal events
els.libraryList.addEventListener("change", (e) => {
  const chk = e.target.closest("[data-mixer-select]");
  if (!chk) return;
  const dir = chk.dataset.mixerSelect;
  if (chk.checked) {
    store.mixerSelected.add(dir);
    if (chk.dataset.lib) store.mixerSelectedLibs.set(dir, chk.dataset.lib);
  } else {
    store.mixerSelected.delete(dir);
    store.mixerSelectedLibs.delete(dir);
  }
  const card = chk.closest(".item-card");
  if (card) card.classList.toggle("item-card-selected", chk.checked);
  updateMixerSelectionUi();
});

els.mixerPageSelectAll.addEventListener("change", () => {
  const pageItems = store.catalog?.items || [];
  const checkAll = els.mixerPageSelectAll.checked;
  for (const it of pageItems) {
    if (checkAll) {
      store.mixerSelected.add(it.dirName);
      if (it.libraryId) store.mixerSelectedLibs.set(it.dirName, it.libraryId);
    } else {
      store.mixerSelected.delete(it.dirName);
      store.mixerSelectedLibs.delete(it.dirName);
    }
  }
  renderLibrarySection();
});

els.mixerClearSelBtn.addEventListener("click", () => {
  store.mixerSelected.clear();
  store.mixerSelectedLibs.clear();
  renderLibrarySection();
});

els.mixerBtn.addEventListener("click", async () => {
  const defaultMode = store.mixerSelected.size > 0 ? "selected" : "all";
  await loadAndRenderMixer(defaultMode, { openModal: true });
});

els.mixerBody.addEventListener("click", async (e) => {
  const modeBtn = e.target.closest("[data-mixer-mode]");
  if (!modeBtn) return;
  const nextMode = modeBtn.dataset.mixerMode;
  if (nextMode && nextMode !== store.mixerMode) {
    await loadAndRenderMixer(nextMode, { openModal: false });
  }
});

els.mixerFooter.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-mixer-action]");
  if (!btn || !store.currentMixer?.prompt) return;
  const act = btn.dataset.mixerAction;
  const promptText = store.currentMixer.prompt;

  try {
    if (act === "send") {
      btn.disabled = true;
      const res = await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: promptText }],
      });
      if (res?.isError) {
        throw new Error(t("toastMixerSendRejected"));
      }
      els.mixerDialog.close("sent");
      showToast(t("toastMixerSent"));
    } else if (act === "attach") {
      await app.updateModelContext({
        content: [{ type: "text", text: promptText }],
      });
      els.mixerDialog.close("attached");
      showToast(t("toastMixerAttached"));
    } else if (act === "copy") {
      await copyTextToClipboard(promptText);
      showToast(t("toastMixerCopied"));
    }
  } catch (err) {
    btn.disabled = false;
    showToast(err.message, true);
  }
});

els.mixerDialog.addEventListener("close", () => {
  els.mixerDialog.returnValue = "";
});

els.tabSkills.addEventListener("click", () => {
  store.activeTab = "skills";
  renderActiveSection();
});
els.tabRules.addEventListener("click", () => {
  store.activeTab = "rules";
  renderActiveSection();
});
els.tabAgents.addEventListener("click", () => {
  store.activeTab = "agents";
  renderActiveSection();
});
els.tabMcps.addEventListener("click", () => {
  store.activeTab = "mcps";
  renderActiveSection();
});

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-scope-filter]");
  if (!btn) return;
  store.activeScopeFilter = btn.dataset.scopeFilter || "all";
  renderActiveSection();
});

els.libTabSkills.addEventListener("click", () => {
  store.libraryTab = "skills";
  renderLibrarySection();
});

els.libTabMcps.addEventListener("click", () => {
  store.libraryTab = "mcps";
  renderLibrarySection();
});

els.libTabPlugins.addEventListener("click", () => {
  store.libraryTab = "plugins";
  renderLibrarySection();
});

els.mcpSearchInput?.addEventListener("input", () => {
  store.mcpLibQuery = els.mcpSearchInput.value;
  renderLibrarySection();
});

els.mcpSearchClearBtn?.addEventListener("click", () => {
  store.mcpLibQuery = "";
  els.mcpSearchInput.value = "";
  renderLibrarySection();
  els.mcpSearchInput.focus();
});

els.mcpSourceChips?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-mcp-source-filter]");
  if (!btn) return;
  store.mcpSourceFilter = btn.dataset.mcpSourceFilter || "all";
  renderLibrarySection();
});

els.addMcpBtn?.addEventListener("click", () => {
  els.mcpAddHint.innerHTML = t("mcpAddHint");
  els.mcpAddTextarea.value = "";
  els.mcpAddError.textContent = "";
  els.mcpAddError.hidden = true;
  els.mcpAddSubmitBtn.disabled = false;
  els.mcpAddDialog.returnValue = "";
  els.mcpAddDialog.showModal();
  els.mcpAddTextarea.focus();
});

els.mcpAddSubmitBtn?.addEventListener("click", async () => {
  const jsonText = els.mcpAddTextarea.value.trim();
  if (!jsonText) {
    els.mcpAddError.textContent = t("mcpAddEmptyErr");
    els.mcpAddError.hidden = false;
    return;
  }
  try {
    els.mcpAddSubmitBtn.disabled = true;
    els.mcpAddError.hidden = true;
    const res = await callTool("dock_add_mcp_library", {
      workspace: store.state?.workspace,
      jsonText,
    });
    store.state = res.state;
    els.mcpAddDialog.close("added");
    renderAll();
    const total = (res.totalAdded || 0) + (res.totalUpdated || 0);
    showToast(t("toastMcpAdded", { count: total || 1 }));
  } catch (err) {
    els.mcpAddError.textContent = err.message;
    els.mcpAddError.hidden = false;
  } finally {
    els.mcpAddSubmitBtn.disabled = false;
  }
});

els.mcpAddDialog?.addEventListener("close", () => {
  els.mcpAddDialog.returnValue = "";
});

function openMoveGlobalMcpDialog(serverName) {
  store.pendingMoveMcp = serverName;
  const wsName = (store.state?.workspace || "").split(/[\\/]/).filter(Boolean).pop() || store.state?.workspace || "";
  els.mcpMoveBody.innerHTML = t("mcpMoveDialogBody", { name: escapeHtml(serverName) });
  els.mcpMoveMountLabel.textContent = t("mcpMoveMountCheck", { workspace: wsName });
  els.mcpMoveMountChk.checked = true;
  els.mcpMoveConfirmBtn.disabled = false;
  els.mcpMoveDialog.returnValue = "";
  els.mcpMoveDialog.showModal();
}

els.mcpMoveConfirmBtn?.addEventListener("click", async () => {
  const serverName = store.pendingMoveMcp;
  if (!serverName) return;
  const mountInWorkspace = Boolean(els.mcpMoveMountChk.checked);
  try {
    els.mcpMoveConfirmBtn.disabled = true;
    const res = await callTool("dock_move_global_mcp_to_library", {
      workspace: store.state?.workspace,
      serverName,
      mountInWorkspace,
    });
    store.state = res.state;
    store.pendingMoveMcp = null;
    els.mcpMoveDialog.close("moved");
    renderAll();
    showToast(
      res.mountedInWorkspace
        ? t("toastMcpMovedAndMounted", { name: serverName })
        : t("toastMcpMoved", { name: serverName })
    );
  } catch (err) {
    els.mcpMoveConfirmBtn.disabled = false;
    showToast(err.message, true);
  }
});

els.mcpMoveDialog?.addEventListener("close", () => {
  store.pendingMoveMcp = null;
  els.mcpMoveDialog.returnValue = "";
});

els.activeSearchInput.addEventListener("input", () => {
  store.activeQuery = els.activeSearchInput.value;
  renderActiveSection();
});

els.activeSearchClear.addEventListener("click", () => {
  store.activeQuery = "";
  els.activeSearchInput.value = "";
  renderActiveSection();
  els.activeSearchInput.focus();
});

// Pagination events
els.paginationControls.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-page]");
  if (!btn || btn.disabled) return;
  const target = Number(btn.dataset.page);
  if (!Number.isFinite(target) || target < 1 || target === store.page) return;
  store.page = target;
  searchCatalog({ resetPage: false, scrollTop: true });
});

els.pageSizeSelect.addEventListener("change", () => {
  const nextSize = Number(els.pageSizeSelect.value);
  if (!Number.isFinite(nextSize) || nextSize < 1) return;
  store.pageSize = nextSize;
  searchCatalog({ resetPage: true, scrollTop: true });
});

// Switch Toggle Listener (reads .checked on change per modern-web-guidance/switch)
document.addEventListener("change", async (e) => {
  const sw = e.target.closest("[data-toggle-switch]");
  if (!sw) return;

  const payload = {
    kind: sw.dataset.kind,
    scope: sw.dataset.scope,
    sourceKind: sw.dataset.sourceKind || "",
    itemPath: sw.dataset.path || "",
    dirName: sw.dataset.dirname || "",
    pluginDir: sw.dataset.plugindir || "",
    pluginItemCount: Number(sw.dataset.plugincount || 1),
    sourceLabel: sw.dataset.sourcelabel || "",
    toggleId: sw.dataset.toggleid || "",
    enable: Boolean(sw.checked),
  };

  if (payload.pluginDir && payload.pluginItemCount > 1) {
    store.pendingPluginToggle = { checkboxEl: sw, payload };
    const isWsPlug = payload.sourceKind === "workspace-plugin";
    const pluginDisplay = payload.sourceLabel.replace(/^(專案)?外掛:\s*/, "") || payload.pluginDir;
    const verb = payload.enable ? t("verbEnable") : t("verbDisable");
    const scopeNote = isWsPlug
      ? t("pluginConfirmScopeWs")
      : t("pluginConfirmScopeGlobal", { verb });
    els.pluginConfirmBody.innerHTML = `
      <div style="font-size:12.5px;line-height:1.55;">
        ${t("pluginConfirmBody", { name: escapeHtml(pluginDisplay), verb: escapeHtml(verb), count: payload.pluginItemCount })}
      </div>
      <div style="font-size:11.5px;color:var(--sd-text-muted);">${scopeNote}</div>
    `;
    els.pluginConfirmOk.textContent = t("pluginConfirmOkVerb", { verb });
    els.pluginConfirmDialog.returnValue = "";
    els.pluginConfirmDialog.showModal();
    return;
  }

  await executeToggleSwitch(sw, payload);
});

els.pluginConfirmOk.addEventListener("click", async () => {
  const pending = store.pendingPluginToggle;
  store.pendingPluginToggle = null;
  els.pluginConfirmDialog.close("confirmed");
  if (pending) {
    await executeToggleSwitch(pending.checkboxEl, pending.payload);
  }
});

els.pluginConfirmDialog.addEventListener("close", () => {
  if (els.pluginConfirmDialog.returnValue !== "confirmed" && store.pendingPluginToggle) {
    const { checkboxEl, payload } = store.pendingPluginToggle;
    checkboxEl.checked = !payload.enable;
    store.pendingPluginToggle = null;
  }
  els.pluginConfirmDialog.returnValue = "";
});

// Change Review Modal events
els.changesBody.addEventListener("change", (e) => {
  const sel = e.target.closest("[data-change-select]");
  if (!sel) return;
  const id = sel.dataset.changeSelect;
  const cur = store.changeDecisions.get(id);
  if (cur) cur.action = sel.value;
});

els.changesFooter.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-changes-action]");
  if (!btn || !store.currentPendingChanges) return;
  const act = btn.dataset.changesAction;
  const targetSwitch = store.pendingWorkspaceSwitch;

  try {
    if (act === "dismiss") {
      const res = await callTool("dock_apply_change_decisions", {
        workspace: store.state.workspace,
        decisions: [],
        dismissFingerprint: store.currentPendingChanges.fingerprint || "",
      });
      store.state = res.state;
      store.pendingWorkspaceSwitch = null;
      els.changesDialog.close("dismissed");
      renderAll();
      if (targetSwitch) {
        await performWorkspaceSwitch(targetSwitch);
      } else {
        showToast(t("toastChangesSkipped"));
      }
    } else if (act === "apply") {
      btn.disabled = true;
      const decisions = Array.from(store.changeDecisions.values());
      const res = await callTool("dock_apply_change_decisions", {
        workspace: store.state.workspace,
        decisions,
        dismissFingerprint: store.currentPendingChanges.fingerprint || "",
      });
      store.state = res.state;
      store.pendingWorkspaceSwitch = null;
      els.changesDialog.close("applied");
      await searchCatalog({ resetPage: false, scrollTop: false });
      renderAll();
      showToast(t("toastChangesApplied", { count: decisions.length }));
      if (targetSwitch) {
        await performWorkspaceSwitch(targetSwitch);
      }
    }
  } catch (err) {
    btn.disabled = false;
    showToast(err.message, true);
  }
});

els.changesDialog.addEventListener("close", () => {
  if (
    els.changesDialog.returnValue !== "applied" &&
    els.changesDialog.returnValue !== "dismissed" &&
    store.pendingWorkspaceSwitch
  ) {
    store.pendingWorkspaceSwitch = null;
    if (store.state?.workspace) els.wsSelect.value = store.state.workspace;
  }
  els.changesDialog.returnValue = "";
});

els.auditBtn.addEventListener("click", async () => {
  if (!store.state?.workspace) return;
  try {
    els.auditBtn.disabled = true;
    const res = await callTool("dock_audit_workspace", { workspace: store.state.workspace });
    openAuditDialog(res.audit);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    els.auditBtn.disabled = false;
  }
});

els.auditFooter.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-audit-action]");
  if (!btn || !store.currentAudit) return;
  const act = btn.dataset.auditAction;
  const promptText = store.currentAudit.prompt;

  try {
    if (act === "send") {
      btn.disabled = true;
      const res = await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: promptText }],
      });
      if (res?.isError) {
        throw new Error(t("toastAuditSendRejected"));
      }
      els.auditDialog.close("sent");
      showToast(t("toastAuditSent"));
    } else if (act === "attach") {
      await app.updateModelContext({
        content: [{ type: "text", text: promptText }],
      });
      els.auditDialog.close("attached");
      showToast(t("toastAuditAttached"));
    } else if (act === "copy") {
      await copyTextToClipboard(promptText);
      showToast(t("toastAuditCopied"));
    }
  } catch (err) {
    btn.disabled = false;
    showToast(err.message, true);
  }
});

els.auditDialog.addEventListener("close", () => {
  els.auditDialog.returnValue = "";
});

let searchDebounce = null;
els.searchInput.addEventListener("input", () => {
  store.query = els.searchInput.value;
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => searchCatalog({ resetPage: true, scrollTop: true }), 140);
});

els.searchClearBtn.addEventListener("click", () => {
  els.searchInput.value = "";
  store.query = "";
  store.selectedTag = "";
  searchCatalog({ resetPage: true, scrollTop: true });
});

els.libraryChips.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-lib-filter]");
  if (!btn) return;
  store.libraryId = btn.dataset.libFilter || "";
  searchCatalog({ resetPage: true, scrollTop: true });
});

els.tagChips.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-tag-filter]");
  if (!btn) return;
  store.selectedTag = btn.dataset.tagFilter || "";
  searchCatalog({ resetPage: true, scrollTop: true });
});

function renderTagPresetGrid() {
  const presets = Array.from(
    new Set([
      ...(store.catalog?.defaultTags || ["前端", "後端", "WordPress", "SEO", "區塊鏈", "逆向", "資安", "資料庫", "行動端", "雲端/DevOps", "AI/Agent", "測試/QA", "3D/設計/影音", "文件/辦公", "開發流程"]),
      ...Array.from(store.editingTagSet),
    ])
  ).filter((tg) => tg !== "其他");
  els.tagPresetGrid.innerHTML = presets
    .map((tg) => {
      const sel = store.editingTagSet.has(tg) ? "selected" : "";
      return `<button type="button" class="tag-toggle ${sel}" data-tag-toggle="${escapeHtml(tg)}">#${escapeHtml(tTag(tg))}</button>`;
    })
    .join("");
}

function openTagDialog(skillName, currentTags, autoTags) {
  store.editingTagSkill = skillName;
  store.editingTagSet = new Set((currentTags || []).filter((tg) => tg && tg !== "其他"));
  els.tagDialogTitle.textContent = t("tagDialogTitleWithSkill", { name: skillName });
  els.tagDialogSubtitle.textContent = t("tagDialogAutoSubtitle", {
    tags: (autoTags || []).map((tg) => `#${tTag(tg)}`).join(" "),
  });
  els.tagCustomInput.value = "";
  renderTagPresetGrid();
  els.tagDialog.returnValue = "";
  els.tagDialog.showModal();
}

els.tagPresetGrid.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-tag-toggle]");
  if (!btn) return;
  const tag = btn.dataset.tagToggle;
  if (store.editingTagSet.has(tag)) store.editingTagSet.delete(tag);
  else store.editingTagSet.add(tag);
  renderTagPresetGrid();
});

const addCustomTag = () => {
  const raw = els.tagCustomInput.value.trim().replace(/^#/, "");
  if (!raw) return;
  store.editingTagSet.add(raw);
  els.tagCustomInput.value = "";
  renderTagPresetGrid();
};

els.tagCustomAddBtn.addEventListener("click", addCustomTag);
els.tagCustomInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    addCustomTag();
  }
});

els.tagSaveBtn.addEventListener("click", async () => {
  if (!store.editingTagSkill) return;
  try {
    const res = await callTool("dock_set_skill_tags", {
      skillName: store.editingTagSkill,
      tags: Array.from(store.editingTagSet),
      resetToAuto: false,
    });
    store.state = res.state;
    els.tagDialog.close("saved");
    await searchCatalog({ resetPage: false, scrollTop: false });
    renderAll();
    showToast(t("toastTagsSaved", { name: store.editingTagSkill }));
  } catch (err) {
    showToast(err.message, true);
  }
});

els.tagResetBtn.addEventListener("click", async () => {
  if (!store.editingTagSkill) return;
  try {
    const res = await callTool("dock_set_skill_tags", {
      skillName: store.editingTagSkill,
      resetToAuto: true,
    });
    store.state = res.state;
    els.tagDialog.close("reset");
    await searchCatalog({ resetPage: false, scrollTop: false });
    renderAll();
    showToast(t("toastTagsReset", { name: store.editingTagSkill }));
  } catch (err) {
    showToast(err.message, true);
  }
});

els.tagDialog.addEventListener("close", () => {
  els.tagDialog.returnValue = "";
});

// Clicking any tag pill filters master library by that tag and jumps to Library tab
document.addEventListener("click", (e) => {
  const tagBtn = e.target.closest("[data-tag-click]");
  if (!tagBtn) return;
  const tag = tagBtn.dataset.tagClick || "";
  store.selectedTag = store.selectedTag === tag ? "" : tag;
  store.libraryTab = "skills";
  setMainTab("library");
  searchCatalog({ resetPage: true, scrollTop: true });
});

// Delegated actions inside lists
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const action = btn.dataset.action;

  try {
    if (action === "open-file") {
      await openFileInHost(btn.dataset.path);
    } else if (action === "edit-tags") {
      let cur = [];
      let auto = [];
      try {
        cur = JSON.parse(btn.dataset.tags || "[]");
        auto = JSON.parse(btn.dataset.autotags || "[]");
      } catch {
        // fallback empty
      }
      openTagDialog(btn.dataset.skill, cur, auto);
    } else if (action === "enable-skill") {
      const clickedSkill = btn.dataset.skill;
      const clickedLib = btn.dataset.lib || "";
      const isBatch = store.mixerSelected.has(clickedSkill) && store.mixerSelected.size > 1;

      if (isBatch) {
        const selectedBtns = Array.from(
          els.libraryList.querySelectorAll('[data-action="enable-skill"]')
        ).filter((b) => store.mixerSelected.has(b.dataset.skill));
        for (const b of selectedBtns) b.disabled = true;

        const batchItems = Array.from(store.mixerSelected).map((dirName) => ({
          skillName: dirName,
          libraryId:
            dirName === clickedSkill && clickedLib
              ? clickedLib
              : store.mixerSelectedLibs.get(dirName) || "",
        }));

        let batchRes;
        try {
          batchRes = await callTool("dock_enable_skills_batch", {
            workspace: store.state.workspace,
            items: batchItems,
          });
        } catch (batchErr) {
          // Graceful fallback if an already-running MCP server process has not restarted yet
          if (/not found|unknown tool/i.test(String(batchErr?.message || ""))) {
            const enabled = [];
            const skipped = [];
            const failed = [];
            let latestState = store.state;
            for (const item of batchItems) {
              try {
                const r = await callTool("dock_enable_skill", {
                  workspace: store.state.workspace,
                  skillName: item.skillName,
                  libraryId: item.libraryId,
                });
                enabled.push(item.skillName);
                if (r?.state) latestState = r.state;
              } catch (singleErr) {
                const msg = String(singleErr?.message || "");
                if (/already active/i.test(msg)) skipped.push(item.skillName);
                else failed.push({ skillName: item.skillName, error: msg });
              }
            }
            batchRes = {
              ok: true,
              enabled,
              skipped,
              failed,
              enabledCount: enabled.length,
              skippedCount: skipped.length,
              failedCount: failed.length,
              state: latestState,
            };
          } else {
            for (const b of selectedBtns) b.disabled = false;
            throw batchErr;
          }
        }

        const failedNames = new Set((batchRes.failed || []).map((f) => f.skillName));
        for (const item of batchItems) {
          if (!failedNames.has(item.skillName)) {
            store.mixerSelected.delete(item.skillName);
            store.mixerSelectedLibs.delete(item.skillName);
          }
        }
        if (batchRes.state) store.state = batchRes.state;
        await searchCatalog({ resetPage: false, scrollTop: false });
        renderAll();

        if ((batchRes.skippedCount || 0) === 0 && (batchRes.failedCount || 0) === 0) {
          showToast(t("toastSkillsBatchEnabled", { count: batchRes.enabledCount || batchItems.length }));
        } else {
          showToast(
            t("toastSkillsBatchSummary", {
              enabled: batchRes.enabledCount || 0,
              skipped: batchRes.skippedCount || 0,
              failed: batchRes.failedCount || 0,
            }),
            (batchRes.failedCount || 0) > 0 && (batchRes.enabledCount || 0) === 0
          );
        }
      } else {
        btn.disabled = true;
        const res = await callTool("dock_enable_skill", {
          workspace: store.state.workspace,
          skillName: clickedSkill,
          libraryId: clickedLib,
        });
        store.mixerSelected.delete(clickedSkill);
        store.mixerSelectedLibs.delete(clickedSkill);
        store.state = res.state;
        await searchCatalog({ resetPage: false, scrollTop: false });
        renderAll();
        showToast(t("toastSkillEnabled", { name: clickedSkill }));
      }
    } else if (action === "mount-plugin") {
      btn.disabled = true;
      const res = await callTool("dock_mount_workspace_plugin", {
        workspace: store.state.workspace,
        pluginDir: btn.dataset.plugin,
      });
      store.state = res.state;
      renderAll();
      showToast(t("toastPluginMounted", { name: btn.dataset.plugin }));
    } else if (action === "unmount-plugin") {
      btn.disabled = true;
      const res = await callTool("dock_unmount_workspace_plugin", {
        workspace: store.state.workspace,
        pluginDir: btn.dataset.plugin,
      });
      store.state = res.state;
      renderAll();
      showToast(t("toastPluginUnmounted", { name: btn.dataset.plugin }));
    } else if (action === "mount-mcp") {
      btn.disabled = true;
      const res = await callTool("dock_mount_mcp", {
        workspace: store.state.workspace,
        serverName: btn.dataset.mcp,
        sourceType: btn.dataset.sourcetype || undefined,
        sourcePluginDir: btn.dataset.sourceplugindir || undefined,
      });
      store.state = res.state;
      renderAll();
      showToast(t("toastMcpMounted", { name: btn.dataset.mcp }));
    } else if (action === "unmount-mcp") {
      btn.disabled = true;
      const res = await callTool("dock_unmount_mcp", {
        workspace: store.state.workspace,
        serverName: btn.dataset.mcp,
        pluginDir: btn.dataset.plugindir || undefined,
        sourcePluginDir: btn.dataset.sourceplugindir || undefined,
      });
      store.state = res.state;
      renderAll();
      showToast(t("toastMcpUnmounted", { name: btn.dataset.mcp }));
    } else if (action === "remove-mcp-lib") {
      btn.disabled = true;
      const res = await callTool("dock_remove_mcp_library", {
        workspace: store.state.workspace,
        serverName: btn.dataset.mcp,
      });
      store.state = res.state;
      renderAll();
      showToast(t("toastMcpRemoved", { name: btn.dataset.mcp }));
    } else if (action === "move-global-mcp") {
      openMoveGlobalMcpDialog(btn.dataset.mcp);
    } else if (action === "diff-skill") {
      const res = await callTool("dock_diff_skill", {
        workspace: store.state.workspace,
        skillName: btn.dataset.skill,
      });
      openDiffDialog(res.diff);
    }
  } catch (err) {
    btn.disabled = false;
    showToast(err.message, true);
  }
});

// Single-skill Diff Dialog actions
els.diffFooter.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-diff-action]");
  if (!btn || !store.currentDiff) return;
  const act = btn.dataset.diffAction;
  const skillName = store.currentDiff.skillName;

  if (act === "cancel") {
    els.diffDialog.close("cancel");
    return;
  }

  try {
    if (act === "sync_only" || act === "sync_and_remove") {
      const res = await callTool("dock_sync_to_library", {
        workspace: store.state.workspace,
        skillName,
        removeFromWorkspace: act === "sync_and_remove",
      });
      store.state = res.state;
      els.diffDialog.close(act);
      await searchCatalog({ resetPage: false, scrollTop: false });
      renderAll();
      showToast(
        act === "sync_and_remove"
          ? t("toastSkillSyncedRemoved", { name: skillName })
          : t("toastSkillSynced", { name: skillName })
      );
    } else if (act === "delete_only") {
      const res = await callTool("dock_disable_skill", {
        workspace: store.state.workspace,
        skillName,
        force: true,
      });
      store.state = res.state;
      els.diffDialog.close(act);
      await searchCatalog({ resetPage: false, scrollTop: false });
      renderAll();
      showToast(t("toastSkillDeleted", { name: skillName }));
    }
  } catch (err) {
    showToast(err.message, true);
  }
});

els.diffDialog.addEventListener("close", () => {
  els.diffDialog.returnValue = "";
});

function getSystemOrHostTheme() {
  if (store.hostTheme === "dark" || store.hostTheme === "light") return store.hostTheme;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

function getEffectiveTheme() {
  if (store.themePreference === "dark" || store.themePreference === "light") {
    return store.themePreference;
  }
  return getSystemOrHostTheme();
}

function applyThemeToDocument(pref = store.themePreference) {
  store.themePreference = pref === "dark" || pref === "light" ? pref : "auto";
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) {
    if (store.themePreference === "dark" || store.themePreference === "light") {
      meta.content = store.themePreference;
    } else if (store.hostTheme === "dark" || store.hostTheme === "light") {
      meta.content = store.hostTheme;
    } else {
      meta.content = "light dark";
    }
  }
  const effective = getEffectiveTheme();
  document.documentElement.dataset.theme = effective;
  if (els.themeSwitch) {
    els.themeSwitch.checked = effective === "dark";
  }
}

// Two-state dark mode toggle per modern-web-guidance/dark-mode-toggle:
// Toggle switches to the opposite of currently rendered scheme; reverting to system/host clears stored override.
els.themeSwitch?.addEventListener("change", async () => {
  const target = els.themeSwitch.checked ? "dark" : "light";
  const sys = getSystemOrHostTheme();
  const nextPref = target === sys ? "auto" : target;

  applyThemeToDocument(nextPref);
  try {
    if (nextPref === "auto") localStorage.removeItem("color-scheme");
    else localStorage.setItem("color-scheme", nextPref);
  } catch {
    // localStorage may be blocked in opaque MCP App iframe; server persistence handles durability
  }
  try {
    await callTool("dock_set_theme", { theme: nextPref });
  } catch {
    // keep applied visual state even if persistence fails
  }
});

// More menu ("・・・") popover, 5-language picker, and Buy the Author a Coffee modal
els.moreMenuBtn?.addEventListener("click", (e) => {
  e.stopPropagation();
  const isOpen = els.moreMenuBtn.getAttribute("aria-expanded") === "true";
  setMoreMenuOpen(!isOpen);
});

els.localeMenuList?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-locale-pick]");
  if (!btn) return;
  const nextLocale = btn.dataset.localePick;
  if (nextLocale && nextLocale !== store.locale) {
    await applyLocale(nextLocale, { persist: true });
  }
});

els.menuSupportBtn?.addEventListener("click", () => {
  setMoreMenuOpen(false);
  renderSponsorList();
  els.sponsorDialog.returnValue = "";
  els.sponsorDialog.showModal();
});

els.sponsorList?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-sponsor-copy]");
  if (!btn) return;
  const ch = SPONSOR_CHANNELS.find((c) => c.id === btn.dataset.sponsorCopy);
  if (!ch) return;
  try {
    await copyTextToClipboard(ch.value);
    btn.classList.add("is-copied");
    btn.textContent = t("sponsorCopied");
    showToast(t("sponsorCopiedToast", { name: `${ch.name} (${ch.network})` }));
    clearTimeout(btn._copyResetTimer);
    btn._copyResetTimer = setTimeout(() => {
      btn.classList.remove("is-copied");
      btn.textContent = t("sponsorCopy");
    }, 1800);
  } catch (err) {
    showToast(err.message, true);
  }
});

els.sponsorDialog?.addEventListener("close", () => {
  els.sponsorDialog.returnValue = "";
});

document.addEventListener("click", (e) => {
  if (!els.moreMenuPopover || els.moreMenuPopover.hidden) return;
  if (e.target.closest(".more-menu-wrap")) return;
  setMoreMenuOpen(false);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && els.moreMenuPopover && !els.moreMenuPopover.hidden) {
    setMoreMenuOpen(false);
    els.moreMenuBtn?.focus();
  }
});

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === "color-scheme") {
      applyThemeToDocument(e.newValue === "dark" || e.newValue === "light" ? e.newValue : "auto");
    } else if (e.key === "sd-locale" && e.newValue) {
      applyLocale(e.newValue, { persist: false });
    }
  });
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
    // Never retroactively delete stored override when OS changes; only re-sync when in auto mode
    if (store.themePreference === "auto") {
      applyThemeToDocument("auto");
    }
  });
}

// Register MCP App handlers BEFORE app.connect()
app.ontoolinput = () => {
  els.activeSummary.textContent = t("loadingText");
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (sc?.state) {
    store.state = sc.state;
    if (sc.state.themePreference) {
      applyThemeToDocument(sc.state.themePreference);
    }
    if (sc.state.locale) {
      store.locale = normalizeLocale(sc.state.locale);
      applyStaticI18n();
      try {
        localStorage.setItem("sd-locale", store.locale);
      } catch {}
    }
    if (sc.catalog) {
      store.catalog = sc.catalog;
      store.page = 1;
    }
    renderAll();
    maybeAutoOpenPendingChanges();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme === "dark" || ctx?.theme === "light") {
    store.hostTheme = ctx.theme;
    if (store.themePreference === "auto") {
      applyThemeToDocument("auto");
    }
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

// Future-proof hook in case host adds ui/resource-teardown support
app.onteardown = async () => {
  if ((store.state?.pendingChangesSummary?.count ?? 0) > 0 && !els.changesDialog.open) {
    await openPendingChangesDialog({ pendingSwitchTo: null });
  }
  return {};
};

async function boot() {
  try {
    applyThemeToDocument(store.themePreference);
    applyStaticI18n();
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme === "dark" || ctx?.theme === "light") {
      store.hostTheme = ctx.theme;
      if (store.themePreference === "auto") {
        applyThemeToDocument("auto");
      }
    }
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (!store.state) {
      await refreshStateAndCatalog(true, { checkAutoPrompt: true, resetPage: true });
      if (store.state?.themePreference) {
        applyThemeToDocument(store.state.themePreference);
      }
      if (store.state?.locale) {
        await applyLocale(store.state.locale, { persist: false });
      }
    }
  } catch (err) {
    showToast(t("toastBootFailed", { message: err.message }), true);
  }
}

boot();
