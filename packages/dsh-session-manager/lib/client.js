(() => {
  // packages/dsh-session-manager/src/client.js
  window.__ModuleLoader__.load({
    id: "dsh-session-manager",
    factory(require2) {
      const React = require2("react");
      const h = React.createElement;
      const NS = "dsh-session-manager";
      const ACCESS_PATH = "/session-manager/access";
      const OVERVIEW_PATH = "/session-manager/overview";
      const SETTINGS_PATH = "/session-manager/settings";
      const DEVICES_PATH = "/session-manager/devices";
      const CHANGE_EVENT = "dsh-session-manager:access-changed";
      const PANE_KEY = "session-manager-access";
      const SECTION_ID = "dsh-session-manager";
      const LEVELS = ["none", "contact", "manage"];
      const RANK = { none: 0, contact: 1, manage: 2 };
      const snapshotCache = /* @__PURE__ */ new Map();
      const snapshotEpochs = /* @__PURE__ */ new Map();
      let overviewCache = null;
      let overviewEpoch = 0;
      const zh = {
        "section": "\u4F1A\u8BDD\u7BA1\u7406",
        "menu.label": "\u4F1A\u8BDD\u7BA1\u7406",
        "menu.loading": "\u8BFB\u53D6\u4E2D\u2026",
        "menu.error": "\u8BFB\u53D6\u5931\u8D25",
        "menu.openHint": "\u6253\u5F00\u8FD9\u4E2A\u4E3B\u4F1A\u8BDD\u7684\u8DE8\u4F1A\u8BDD\u6743\u9650\u8BBE\u7F6E",
        "pane.title": "\u4F1A\u8BDD\u7BA1\u7406",
        "pane.intro": "\u9009\u62E9\u8FD9\u4E2A\u4E3B\u4F1A\u8BDD\u80FD\u5BF9\u5176\u4ED6\u4E3B\u4F1A\u8BDD\u505A\u4EC0\u4E48\u3002\u6240\u6709\u4E3B\u4F1A\u8BDD\u9ED8\u8BA4\u90FD\u662F\u201C\u65E0\u201D\uFF1B\u8FD9\u91CC\u7684\u9009\u62E9\u4E0D\u4F1A\u6253\u5F00\u6216\u5173\u95ED\u667A\u80FD\u4F53\u56E2\u961F\u534F\u4F5C\u3002",
        "pane.note": "\u53EA\u6709\u7528\u6237\u80FD\u6539\u6863\uFF0C\u4E5F\u80FD\u6536\u56DE\u4EFB\u4F55\u6765\u6E90\u7684\u6388\u6743\u3002\u7BA1\u7406\u6863\u7684\u4F1A\u8BDD\u53EF\u4EE5\u8F6C\u6388\uFF0C\u4F46\u4E0D\u80FD\u4FEE\u6539\u81EA\u5DF1\uFF0C\u4E5F\u4E0D\u80FD\u8D85\u8FC7\u81EA\u5DF1\u7684\u6863\u4F4D\u3002",
        "levels.label": "\u8FD9\u4E2A\u4E3B\u4F1A\u8BDD\u7684\u8DE8\u4F1A\u8BDD\u6743\u9650",
        "level.none": "\u65E0",
        "level.contact": "\u8054\u7EDC",
        "level.manage": "\u7BA1\u7406",
        "level.none.desc": "\u4E24\u4E2A\u8DE8\u4F1A\u8BDD\u5DE5\u5177\u90FD\u4E0D\u53EF\u89C1\u3002\u9009\u5B83\u4F1A\u6536\u56DE\u8FD9\u4E2A\u4F1A\u8BDD\u6D89\u53CA\u7684\u5168\u90E8\u6765\u6E90\u6388\u6743\u3002",
        "level.contact.desc": "\u53EF\u4EE5\u7528 session_task \u8BF7\u6C42\u5176\u4ED6\u4E3B\u4F1A\u8BDD\u505A\u4E8B\uFF0C\u5E76\u6536\u5230\u81EA\u52A8\u56DE\u6267\u3002",
        "level.manage.desc": "\u8FD8\u80FD\u7528 session_manage \u67E5\u627E\u3001\u521B\u5EFA\u3001\u505C\u6B62\u3001\u6062\u590D\u3001\u5F52\u6863\u4F1A\u8BDD\uFF0C\u5E76\u8F6C\u6388\u4E0D\u8D85\u8FC7\u81EA\u8EAB\u6863\u4F4D\u7684\u6743\u9650\u3002",
        "selected": "\u5F53\u524D\u751F\u6548",
        "status.effective.none": "\u5F53\u524D\u751F\u6548\uFF1A\u65E0",
        "status.effective.contact": "\u5F53\u524D\u751F\u6548\uFF1A\u8054\u7EDC",
        "status.effective.manage": "\u5F53\u524D\u751F\u6548\uFF1A\u7BA1\u7406",
        "status.user.none": "\u7528\u6237\u76F4\u63A5\u8BBE\u7F6E\uFF1A\u65E0",
        "status.user.contact": "\u7528\u6237\u76F4\u63A5\u8BBE\u7F6E\uFF1A\u8054\u7EDC",
        "status.user.manage": "\u7528\u6237\u76F4\u63A5\u8BBE\u7F6E\uFF1A\u7BA1\u7406",
        "warning.higher": "\u4ECD\u6709\u5176\u4ED6\u7BA1\u7406\u4F1A\u8BDD\u7684\u8F6C\u6388\uFF0C\u5B83\u7684\u6709\u6548\u6863\u4F4D\u9AD8\u4E8E\u4F60\u7684\u76F4\u63A5\u8BBE\u7F6E\u3002",
        "warning.revokeOthers": "\u6536\u56DE\u5176\u4ED6\u6765\u6E90",
        "grants.title": "\u6388\u6743\u6765\u6E90",
        "grants.empty": "\u76EE\u524D\u6CA1\u6709\u4EFB\u4F55\u6765\u6E90\u7ED9\u5B83\u6388\u6743\u3002",
        "grant.sourceUser": "\u7528\u6237",
        "grant.sourceSession": "\u6765\u6E90\u4F1A\u8BDD",
        "grant.unknownSource": "\u6765\u6E90\u4F1A\u8BDD\u5DF2\u4E0D\u5728\u5217\u8868\u4E2D",
        "grant.created": "\u6388\u4E88\u4E8E",
        "grant.revoke": "\u6536\u56DE",
        "grant.invalid": "\u5DF2\u5931\u6548",
        "grant.valid": "\u6709\u6548",
        "busy": "\u4FDD\u5B58\u4E2D\u2026",
        "saved": "\u5DF2\u66F4\u65B0\u3002",
        "noChange": "\u6CA1\u6709\u53D8\u5316\u3002",
        "loading": "\u6B63\u5728\u8BFB\u53D6\u2026",
        "loadFailed": "\u8BFB\u53D6\u6388\u6743\u4FE1\u606F\u5931\u8D25",
        "actionFailed": "\u4FEE\u6539\u5931\u8D25",
        "retry": "\u91CD\u8BD5",
        "locked": "\u5F53\u524D\u83DC\u5355\u5DF2\u9501\u5B9A\uFF0C\u6682\u65F6\u4E0D\u80FD\u4FEE\u6539\u3002",
        "footnote": "\u6536\u56DE\u540E\uFF0C\u8BE5\u4F1A\u8BDD\u5728\u540E\u7EED\u6A21\u578B\u6B65\u9AA4\u4E2D\u4E0D\u518D\u62FF\u5230\u76F8\u5E94\u5DE5\u5177\uFF1B\u5DF2\u7ECF\u6D3E\u51FA\u7684\u8BF7\u6C42\u548C\u5B50 Agent \u4E0D\u53D7\u5F71\u54CD\u3002\u8FD9\u91CC\u53EA\u7BA1\u7406\u8DE8\u4F1A\u8BDD\u6743\u9650\uFF0C\u4E0D\u4F1A\u5207\u6362\u667A\u80FD\u4F53\u56E2\u961F\u534F\u4F5C\u3002",
        "settings.title": "\u4F1A\u8BDD\u7BA1\u7406",
        "settings.description": "\u6388\u6743\u5728\u5404\u4F1A\u8BDD\u7684\u6A21\u578B\u83DC\u5355\u300C\u4F1A\u8BDD\u7BA1\u7406\u300D\u4E2D\u8BBE\u7F6E\u3002",
        "settings.note": "DSH \u4E0E Claude Code \u7684\u4E3B\u4F1A\u8BDD\u5171\u4EAB\u540C\u4E00\u4EFD\u8D26\u672C\u3002\u8FD9\u91CC\u53EA\u6539\u6388\u6743\uFF0C\u4E0D\u4F1A\u505C\u6B62\u6B63\u5728\u8FD0\u884C\u7684\u5DE5\u4F5C\uFF0C\u4E5F\u4E0D\u4F1A\u5207\u6362\u667A\u80FD\u4F53\u56E2\u961F\u534F\u4F5C\u3002",
        "settings.searchLabel": "\u641C\u7D22\u4F1A\u8BDD",
        "settings.searchPlaceholder": "\u6309\u6807\u9898\u3001\u4F1A\u8BDD ID\u3001\u5DE5\u4F5C\u533A\u6216\u8DEF\u5F84\u641C\u7D22",
        "settings.runtime": "\u8FD0\u884C\u65F6",
        "settings.allRuntimes": "\u5168\u90E8\u8FD0\u884C\u65F6",
        "settings.runtime.dsh": "DSH",
        "settings.runtime.claude": "Claude Code",
        "settings.level": "\u6863\u4F4D",
        "settings.allLevels": "\u5168\u90E8\u6863\u4F4D",
        "settings.workspace": "\u5DE5\u4F5C\u533A",
        "settings.allWorkspaces": "\u5168\u90E8\u5DE5\u4F5C\u533A",
        "settings.workspaceUnfiled": "\u672A\u5F52\u5C5E\u5DE5\u4F5C\u533A",
        "settings.showArchived": "\u663E\u793A\u5DF2\u5F52\u6863",
        "settings.showing": "\u5F53\u524D\u663E\u793A",
        "settings.total": "\u4E3B\u4F1A\u8BDD\u603B\u6570",
        "settings.authorized": "\u5DF2\u6388\u6743\u4F1A\u8BDD",
        "settings.untitled": "\uFF08\u65E0\u6807\u9898\uFF09",
        "settings.orphan": "\u627E\u4E0D\u5230\u539F\u59CB\u4F1A\u8BDD",
        "settings.online": "\u5728\u7EBF",
        "settings.savedState": "\u5DF2\u4FDD\u5B58",
        "settings.running": "\u6B63\u5728\u5DE5\u4F5C",
        "settings.archived": "\u5DF2\u5F52\u6863",
        "settings.open": "\u8BBE\u7F6E\u6388\u6743",
        "settings.close": "\u6536\u8D77",
        "settings.refresh": "\u5237\u65B0",
        "settings.none": "\u8FD8\u6CA1\u6709\u5DF2\u6388\u6743\u7684\u4F1A\u8BDD\u3002",
        "settings.loading": "\u6B63\u5728\u8BFB\u53D6\u2026",
        "settings.loadFailed": "\u8BFB\u53D6\u5931\u8D25",
        "settings.generated": "\u5217\u8868\u751F\u6210\u4E8E",
        "settings.selectLevel": "\u8BBE\u4E3A",
        "settings.createdPermission.title": "\u65B0\u5EFA\u4F1A\u8BDD\u7684\u9ED8\u8BA4\u6743\u9650",
        "settings.createdPermission.description": "\u7BA1\u7406\u8005\u65B0\u5EFA\u4F1A\u8BDD\u65F6\u7684\u9ED8\u8BA4\u6267\u884C\u6743\u9650\uFF0C\u4E5F\u662F\u663E\u5F0F\u8BF7\u6C42\u7684\u4E0A\u9650\u3002",
        "settings.createdPermission.hint": "\u4EC5\u5F71\u54CD\u4E4B\u540E\u65B0\u5EFA\u7684\u4F1A\u8BDD\u3002",
        "settings.devices.title": "\u8DE8\u8BBE\u5907\uFF08\u5C40\u57DF\u7F51\uFF09",
        "settings.devices.description": "\u540C\u4E00\u5C40\u57DF\u7F51\u7684\u4E24\u53F0\u7535\u8111\u914D\u5BF9\u4E00\u6B21\u540E\uFF0C\u4F1A\u8BDD\u5C31\u80FD\u4E92\u76F8\u7BA1\u7406\u3001\u4E92\u76F8\u53D1\u4EFB\u52A1\u3002\u914D\u5BF9\u53EA\u9700\u505A\u4E00\u6B21\u3002",
        "settings.devices.this": "\u672C\u673A",
        "settings.devices.deviceId": "\u8BBE\u5907 ID",
        "settings.devices.online": "\u5728\u7EBF",
        "settings.devices.offline": "\u79BB\u7EBF",
        "settings.devices.paired": "\u5DF2\u914D\u5BF9\u8BBE\u5907",
        "settings.devices.none": "\u8FD8\u6CA1\u6709\u5DF2\u914D\u5BF9\u8BBE\u5907\u3002",
        "settings.devices.generate": "\u751F\u6210\u914D\u5BF9\u7801",
        "settings.devices.codeTitle": "\u628A\u4E0B\u9762\u7684\u914D\u5BF9\u7801\u586B\u5230\u53E6\u4E00\u53F0\u8BBE\u5907",
        "settings.devices.codeHint": "5 \u5206\u949F\u5185\u6709\u6548\uFF0C\u7528\u4E00\u6B21\u5C31\u5931\u6548\u3002",
        "settings.devices.codePlaceholder": "6 \u4F4D\u914D\u5BF9\u7801",
        "settings.devices.addressPlaceholder": "\u53E6\u4E00\u53F0\u8BBE\u5907\u7684 IP:\u7AEF\u53E3\uFF08\u53EF\u9009\uFF09",
        "settings.devices.addressHint": "\u81EA\u52A8\u53D1\u73B0\u4E0D\u5230\u5BF9\u65B9\u65F6\uFF0C\u586B\u5BF9\u65B9\u7684 IP:\u7AEF\u53E3\uFF08\u4F8B\u5982 192.168.1.20:45869\uFF09\u3002",
        "settings.devices.pair": "\u914D\u5BF9",
        "settings.devices.unpair": "\u89E3\u9664\u914D\u5BF9",
        "settings.devices.pairedOk": "\u914D\u5BF9\u6210\u529F",
        "settings.devices.unpairedOk": "\u5DF2\u89E3\u9664\u914D\u5BF9",
        "settings.devices.unavailable": "\u8BBE\u5907\u670D\u52A1\u672A\u542F\u52A8\uFF08\u53EF\u80FD\u88AB\u7981\u7528\uFF09\u3002",
        "settings.devices.loading": "\u6B63\u5728\u8BFB\u53D6\u8BBE\u5907\u2026",
        "settings.devices.refresh": "\u5237\u65B0",
        "settings.devices.enterCode": "\u8BF7\u8F93\u5165\u53E6\u4E00\u53F0\u8BBE\u5907\u4E0A\u663E\u793A\u7684 6 \u4F4D\u914D\u5BF9\u7801\u3002",
        "settings.devices.portLabel": "\u7AEF\u53E3\uFF08\u53EF\u9009\uFF09",
        "settings.devices.portPlaceholder": "\u9ED8\u8BA4 45869",
        "settings.devices.portSave": "\u4FDD\u5B58\u7AEF\u53E3",
        "settings.devices.portHint": "\u53EA\u5728\u4E0E\u5176\u4ED6\u7A0B\u5E8F\u7AEF\u53E3\u51B2\u7A81\u65F6\u4FEE\u6539\uFF1B\u7559\u7A7A\u6062\u590D\u9ED8\u8BA4\u3002\u5BF9\u65B9\u8BBE\u5907\u4F1A\u81EA\u52A8\u53D1\u73B0\u65B0\u7AEF\u53E3\u3002",
        "settings.createdPermission.full": "\u5B8C\u5168\u6743\u9650",
        "settings.createdPermission.full.desc": "DSH\uFF1A\u5B8C\u5168\u8BBF\u95EE\uFF0C\u65E0\u9700\u5BA1\u6279 \xB7 Claude Code\uFF1AbypassPermissions\uFF0C\u8DF3\u8FC7\u6743\u9650\u786E\u8BA4",
        "settings.createdPermission.workspace": "\u5DE5\u4F5C\u533A\u53EF\u5199",
        "settings.createdPermission.workspace.desc": "DSH\uFF1A\u5DE5\u4F5C\u533A\u53EF\u5199 \xB7 Claude Code\uFF1AacceptEdits\uFF0C\u5DE5\u4F5C\u533A\u5185\u7F16\u8F91\u514D\u786E\u8BA4",
        "settings.createdPermission.readonly": "\u53EA\u8BFB",
        "settings.createdPermission.readonly.desc": "DSH\uFF1A\u53EA\u8BFB \xB7 Claude Code\uFF1Aplan\uFF0C\u4EC5\u89C4\u5212",
        "settings.revoke": "\u89E3\u9664\u6388\u6743"
      };
      const en = {
        "section": "Session manager",
        "menu.label": "Session access",
        "menu.loading": "Loading\u2026",
        "menu.error": "Load failed",
        "menu.openHint": "Open cross-session access controls for this main session",
        "pane.title": "Session access",
        "pane.intro": "Choose what this main session may do to other main sessions. Every main session starts at None; this does not turn Agent Team collaboration on or off.",
        "pane.note": "Only the user can change levels or revoke any grant source. A manager session can delegate but cannot change itself or exceed its own level.",
        "levels.label": "Cross-session access for this main session",
        "level.none": "None",
        "level.contact": "Contact",
        "level.manage": "Manage",
        "level.none.desc": "Hides both cross-session tools. Choosing None revokes every grant source for this session.",
        "level.contact.desc": "Can ask other main sessions to do work with session_task and receive automatic receipts.",
        "level.manage.desc": "Also gains session_manage: find, create, stop, resume and archive sessions, and delegate up to its own level.",
        "selected": "Effective now",
        "status.effective.none": "Effective: None",
        "status.effective.contact": "Effective: Contact",
        "status.effective.manage": "Effective: Manage",
        "status.user.none": "Direct user setting: None",
        "status.user.contact": "Direct user setting: Contact",
        "status.user.manage": "Direct user setting: Manage",
        "warning.higher": "Grants delegated by other manager sessions remain, so the effective level is above your direct setting.",
        "warning.revokeOthers": "Revoke other sources",
        "grants.title": "Grant sources",
        "grants.empty": "No source currently grants this session access.",
        "grant.sourceUser": "User",
        "grant.sourceSession": "Source session",
        "grant.unknownSource": "Source session is no longer listed",
        "grant.created": "Granted",
        "grant.revoke": "Revoke",
        "grant.invalid": "Inactive",
        "grant.valid": "Active",
        "busy": "Saving\u2026",
        "saved": "Updated.",
        "noChange": "No changes.",
        "loading": "Loading\u2026",
        "loadFailed": "Could not load access information",
        "actionFailed": "Change failed",
        "retry": "Retry",
        "locked": "This menu is locked and cannot be changed right now.",
        "footnote": "After revocation this session stops receiving the relevant tools in later model steps; requests and subagents already dispatched are unaffected. This only manages cross-session access; it does not toggle Agent Team collaboration.",
        "settings.title": "Session manager",
        "settings.description": "Set access from the Session access menu inside each session.",
        "settings.note": "DSH and Claude Code main sessions share one ledger. This only changes grants: it does not stop running work or toggle Agent Team collaboration.",
        "settings.searchLabel": "Search sessions",
        "settings.searchPlaceholder": "Search by title, session ID, workspace or path",
        "settings.runtime": "Runtime",
        "settings.allRuntimes": "All runtimes",
        "settings.runtime.dsh": "DSH",
        "settings.runtime.claude": "Claude Code",
        "settings.level": "Level",
        "settings.allLevels": "All levels",
        "settings.workspace": "Workspace",
        "settings.allWorkspaces": "All workspaces",
        "settings.workspaceUnfiled": "No workspace",
        "settings.showArchived": "Show archived",
        "settings.showing": "Showing",
        "settings.total": "Total main sessions",
        "settings.authorized": "Authorized sessions",
        "settings.untitled": "(untitled)",
        "settings.orphan": "Original session not found",
        "settings.online": "Online",
        "settings.savedState": "Saved",
        "settings.running": "Working",
        "settings.archived": "Archived",
        "settings.open": "Set access",
        "settings.close": "Collapse",
        "settings.refresh": "Refresh",
        "settings.none": "No authorized sessions yet.",
        "settings.loading": "Loading\u2026",
        "settings.loadFailed": "Load failed",
        "settings.generated": "List generated",
        "settings.selectLevel": "Set to",
        "settings.createdPermission.title": "Default permission for new sessions",
        "settings.createdPermission.description": "Default execution permission for sessions a manager creates, and the ceiling for explicit requests.",
        "settings.createdPermission.hint": "Applies only to sessions created afterwards.",
        "settings.devices.title": "Cross-device (LAN)",
        "settings.devices.description": "Pair two computers on the same LAN once, then their sessions can manage each other and send tasks across devices.",
        "settings.devices.this": "This device",
        "settings.devices.deviceId": "Device ID",
        "settings.devices.online": "Online",
        "settings.devices.offline": "Offline",
        "settings.devices.paired": "Paired devices",
        "settings.devices.none": "No paired devices yet.",
        "settings.devices.generate": "Generate pairing code",
        "settings.devices.codeTitle": "Enter this code on the other device",
        "settings.devices.codeHint": "Valid for 5 minutes; single use.",
        "settings.devices.codePlaceholder": "6-digit code",
        "settings.devices.addressPlaceholder": "Other device IP:port (optional)",
        "settings.devices.addressHint": "If auto-discovery fails, enter the other device IP:port (e.g. 192.168.1.20:45869).",
        "settings.devices.pair": "Pair",
        "settings.devices.unpair": "Unpair",
        "settings.devices.pairedOk": "Paired",
        "settings.devices.unpairedOk": "Unpaired",
        "settings.devices.unavailable": "Device service is not running (maybe disabled).",
        "settings.devices.loading": "Loading devices\u2026",
        "settings.devices.refresh": "Refresh",
        "settings.devices.enterCode": "Enter the 6-digit code shown on the other device.",
        "settings.devices.portLabel": "Port (optional)",
        "settings.devices.portPlaceholder": "Default 45869",
        "settings.devices.portSave": "Save port",
        "settings.devices.portHint": "Only change it if another program uses the port; leave empty for the default. Peers discover the new port automatically.",
        "settings.createdPermission.full": "Full access",
        "settings.createdPermission.full.desc": "DSH: Danger full access, no approvals \xB7 Claude Code: bypassPermissions, skip permission prompts",
        "settings.createdPermission.workspace": "Workspace writable",
        "settings.createdPermission.workspace.desc": "DSH: Workspace writable \xB7 Claude Code: acceptEdits, edits inside the workspace do not prompt",
        "settings.createdPermission.readonly": "Read-only",
        "settings.createdPermission.readonly.desc": "DSH: Read-only \xB7 Claude Code: plan, planning only",
        "settings.revoke": "Revoke access"
      };
      let fallbackT = function(key) {
        return key;
      };
      function errorMessage(error) {
        return error && error.message ? error.message : String(error);
      }
      function endpointOf(path) {
        const base = typeof document !== "undefined" && document.baseURI || (typeof location !== "undefined" ? location.href : "http://localhost/");
        try {
          return new URL(path.replace(/^\//, ""), base).toString();
        } catch {
          return path;
        }
      }
      async function requestJson(method, path, body) {
        const init = { method, credentials: "same-origin", cache: "no-store", headers: { accept: "application/json" } };
        if (body !== void 0) {
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body);
        }
        const response = await fetch(endpointOf(path), init);
        let payload = null;
        const text = await response.text();
        try {
          payload = text ? JSON.parse(text) : null;
        } catch {
        }
        if (!response.ok || !payload || payload.ok === false) {
          const detail = payload && payload.error && payload.error.message;
          throw new Error(detail || "HTTP " + response.status);
        }
        return payload;
      }
      function notifyAccessChanged(target) {
        try {
          window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { target } }));
        } catch {
        }
      }
      function formatTime(value) {
        try {
          return new Date(value).toLocaleString();
        } catch {
          return String(value);
        }
      }
      function baseName(path) {
        const parts = String(path || "").split(/[\\/]+/).filter(Boolean);
        return parts.length ? parts[parts.length - 1] : String(path || "");
      }
      function useAccessSnapshot(sessionId, pollMs) {
        const target = "dsh:" + sessionId;
        const [state, setState] = React.useState(function() {
          const cached2 = snapshotCache.get(target) || null;
          return { target, snapshot: cached2, error: null, loading: !cached2 };
        });
        const [nonce, setNonce] = React.useState(0);
        React.useEffect(function() {
          let cancelled = false;
          let inFlight = false;
          const load = async function() {
            if (inFlight) return;
            inFlight = true;
            const epoch = snapshotEpochs.get(target) || 0;
            try {
              const payload = await requestJson("GET", ACCESS_PATH + "?sessionId=" + encodeURIComponent(target));
              if (!cancelled && payload.snapshot && (snapshotEpochs.get(target) || 0) === epoch) {
                snapshotCache.set(target, payload.snapshot);
                setState({ target, snapshot: payload.snapshot, error: null, loading: false });
              }
            } catch (error) {
              if (!cancelled) setState(function(prev) {
                return {
                  target,
                  snapshot: prev.target === target ? prev.snapshot : snapshotCache.get(target) || null,
                  error: errorMessage(error),
                  loading: false
                };
              });
            } finally {
              inFlight = false;
            }
          };
          void load();
          const timer = window.setInterval(function() {
            if (document.visibilityState !== "hidden") void load();
          }, pollMs || 4e3);
          const onChange = function(event) {
            const detail = event && event.detail;
            if (detail && detail.target && detail.target !== target) return;
            void load();
          };
          window.addEventListener(CHANGE_EVENT, onChange);
          return function() {
            cancelled = true;
            window.clearInterval(timer);
            window.removeEventListener(CHANGE_EVENT, onChange);
          };
        }, [target, pollMs, nonce]);
        const cached = snapshotCache.get(target) || null;
        const visible = state.target === target ? state : { target, snapshot: cached, error: null, loading: !cached };
        return {
          state: visible,
          applySnapshot: function(snapshot) {
            if (!snapshot) return;
            snapshotCache.set(target, snapshot);
            snapshotEpochs.set(target, (snapshotEpochs.get(target) || 0) + 1);
            setState({ target, snapshot, error: null, loading: false });
          },
          reload: function() {
            setNonce(function(n) {
              return n + 1;
            });
          }
        };
      }
      function useOverview(pollMs) {
        const [state, setState] = React.useState(function() {
          return { data: overviewCache, error: null, loading: !overviewCache };
        });
        const [nonce, setNonce] = React.useState(0);
        React.useEffect(function() {
          let cancelled = false;
          let inFlight = false;
          const load = async function() {
            if (inFlight) return;
            inFlight = true;
            const epoch = overviewEpoch;
            try {
              const payload = await requestJson("GET", OVERVIEW_PATH);
              if (!cancelled && epoch === overviewEpoch) {
                overviewCache = payload;
                setState({ data: payload, error: null, loading: false });
              }
            } catch (error) {
              if (!cancelled) setState(function(prev) {
                return { data: prev.data || overviewCache, error: errorMessage(error), loading: false };
              });
            } finally {
              inFlight = false;
            }
          };
          void load();
          const timer = window.setInterval(function() {
            if (document.visibilityState !== "hidden") void load();
          }, pollMs || 5e3);
          window.addEventListener(CHANGE_EVENT, load);
          return function() {
            cancelled = true;
            window.clearInterval(timer);
            window.removeEventListener(CHANGE_EVENT, load);
          };
        }, [pollMs, nonce]);
        return {
          state,
          reload: function() {
            setNonce(function(n) {
              return n + 1;
            });
          },
          applySettings: function(settings) {
            if (!overviewCache) return;
            const data = Object.assign({}, overviewCache, { settings });
            overviewEpoch += 1;
            overviewCache = data;
            setState({ data, error: null, loading: false });
          },
          applySnapshot: function(snapshot) {
            if (snapshot && snapshot.session_id) {
              snapshotCache.set(snapshot.session_id, snapshot);
              snapshotEpochs.set(snapshot.session_id, (snapshotEpochs.get(snapshot.session_id) || 0) + 1);
            }
            setState(function(prev) {
              const base = prev.data || overviewCache;
              if (!base) return prev;
              let sessions = base.sessions.map(function(session) {
                if (session.id !== snapshot.session_id) return session;
                return Object.assign({}, session, {
                  effective_level: snapshot.effective_level,
                  user_level: snapshot.user_level,
                  grants: snapshot.grants
                });
              });
              if (snapshot.effective_level === "none") sessions = sessions.filter(function(session) {
                return session.id !== snapshot.session_id;
              });
              const data = Object.assign({}, base, { sessions });
              overviewEpoch += 1;
              overviewCache = data;
              return { data, error: null, loading: false };
            });
          }
        };
      }
      function AccessControls(props) {
        const t = props.t || fallbackT;
        const snapshot = props.snapshot;
        const busy = Boolean(props.busy);
        const disabled = busy || Boolean(props.locked);
        const effective = snapshot.effective_level || "none";
        const userLevel = snapshot.user_level || "none";
        const grants = Array.isArray(snapshot.grants) ? snapshot.grants : [];
        const delegated = grants.filter(function(grant) {
          return grant.source_kind === "session" && grant.valid;
        });
        const higherDelegated = RANK[effective] > RANK[userLevel];
        const secondary = "var(--dsw-alias-label-secondary, #8a8a8a)";
        const primary = "var(--dsw-alias-label-primary, inherit)";
        const brand = "var(--dsw-alias-brand-primary, #4c78ff)";
        const borderColor = "var(--dsw-alias-border-l1, rgba(128,128,128,0.28))";
        const children = [];
        children.push(h(
          "div",
          { key: "status", "aria-live": "polite", style: { display: "flex", flexWrap: "wrap", gap: "4px 14px", fontSize: 12, color: secondary } },
          h("span", null, t("status.effective." + effective)),
          h("span", null, t("status.user." + userLevel))
        ));
        children.push(h(
          "div",
          { key: "levels", role: "radiogroup", "aria-label": t("levels.label"), style: { display: "flex", flexDirection: "column", gap: 6 } },
          LEVELS.map(function(level) {
            const selected = effective === level;
            const style = {
              display: "flex",
              flexDirection: "column",
              gap: 3,
              width: "100%",
              padding: "8px 10px",
              borderRadius: 8,
              border: "1px solid " + (selected ? brand : borderColor),
              background: selected ? "var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12))" : "transparent",
              color: primary,
              font: "inherit",
              textAlign: "left",
              cursor: disabled ? "not-allowed" : "pointer",
              opacity: disabled ? 0.55 : 1
            };
            return h(
              "button",
              {
                key: level,
                type: "button",
                role: "radio",
                "aria-checked": selected,
                disabled,
                onClick: function() {
                  if (props.onSetLevel) props.onSetLevel(level);
                },
                style
              },
              h(
                "span",
                { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, width: "100%" } },
                h("span", { style: { fontSize: 13, fontWeight: 600 } }, t("level." + level)),
                selected ? h("span", { style: { fontSize: 11, color: brand } }, t("selected")) : null
              ),
              h("span", { style: { fontSize: 12, lineHeight: "18px", color: secondary } }, t("level." + level + ".desc"))
            );
          })
        ));
        if (higherDelegated) {
          children.push(h("div", {
            key: "warning",
            role: "status",
            style: { padding: "7px 9px", borderRadius: 7, border: "1px solid var(--dsw-alias-state-warning-primary, rgba(190,140,20,0.5))", color: primary, fontSize: 12, lineHeight: "18px" }
          }, t("warning.higher")));
        }
        const grantsChildren = [];
        grantsChildren.push(h(
          "div",
          { key: "heading", style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 } },
          h("span", { style: { fontSize: 12, fontWeight: 600, color: primary } }, t("grants.title") + " (" + grants.length + ")"),
          delegated.length > 0 ? h("button", {
            type: "button",
            disabled,
            onClick: function() {
              if (props.onRevokeOthers) props.onRevokeOthers();
            },
            style: { border: "1px solid " + borderColor, borderRadius: 6, background: "transparent", color: primary, font: "inherit", fontSize: 11, padding: "3px 7px", cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.55 : 1 }
          }, t("warning.revokeOthers")) : null
        ));
        if (grants.length === 0) {
          grantsChildren.push(h("p", { key: "empty", style: { margin: 0, fontSize: 12, color: secondary } }, t("grants.empty")));
        } else {
          grantsChildren.push(h(
            "div",
            { key: "rows", style: { display: "flex", flexDirection: "column", gap: 6 } },
            grants.map(function(grant) {
              const valid = grant.valid !== false;
              const sourceName = grant.source_kind === "user" ? t("grant.sourceUser") : grant.source_title || t("grant.unknownSource");
              const rows = [];
              rows.push(h(
                "div",
                { key: "line1", style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, fontSize: 12 } },
                h("span", { style: { fontWeight: 600, color: primary } }, sourceName),
                h("span", { style: { fontSize: 11, padding: "1px 5px", borderRadius: 4, border: "1px solid " + borderColor, color: secondary } }, t("level." + grant.level || grant.level)),
                h("span", { style: { fontSize: 11, color: valid ? secondary : "var(--dsw-alias-state-error-primary, #cc5555)" } }, valid ? t("grant.valid") : t("grant.invalid"))
              ));
              if (grant.source_kind !== "user") {
                rows.push(h(
                  "div",
                  { key: "line2", style: { fontSize: 11, color: secondary, overflowWrap: "anywhere" } },
                  t("grant.sourceSession") + ": " + (grant.source_id || grant.source_session || "")
                ));
              }
              rows.push(h(
                "div",
                { key: "line3", style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6, fontSize: 11, color: secondary } },
                h("span", null, t("grant.created") + " " + formatTime(grant.created_at)),
                h("button", {
                  type: "button",
                  disabled,
                  onClick: function() {
                    if (props.onRevokeGrant) props.onRevokeGrant(grant.id);
                  },
                  style: { border: "1px solid " + borderColor, borderRadius: 6, background: "transparent", color: primary, font: "inherit", fontSize: 11, padding: "3px 7px", cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.55 : 1 }
                }, t("grant.revoke"))
              ));
              return h("div", { key: grant.id, style: { padding: "7px 9px", borderRadius: 7, border: "1px solid " + borderColor, display: "flex", flexDirection: "column", gap: 4 } }, rows);
            })
          ));
        }
        children.push(h("div", { key: "grants", style: { display: "flex", flexDirection: "column", gap: 6 } }, grantsChildren));
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } }, children);
      }
      function AccessPaneContent(props) {
        const t = props.t || fallbackT;
        const target = "dsh:" + props.sessionId;
        const access = useAccessSnapshot(props.sessionId, 4e3);
        const [busy, setBusy] = React.useState(false);
        const [actionError, setActionError] = React.useState("");
        const [notice, setNotice] = React.useState("");
        const rootRef = React.useRef(null);
        React.useEffect(function() {
          const node = rootRef.current;
          if (!node || typeof node.focus !== "function") return;
          try {
            node.focus({ preventScroll: true });
          } catch {
            node.focus();
          }
        }, []);
        const change = async function(body) {
          if (busy) return;
          setBusy(true);
          setActionError("");
          setNotice("");
          try {
            const payload = await requestJson("POST", ACCESS_PATH, body);
            if (payload && payload.snapshot) access.applySnapshot(payload.snapshot);
            setNotice(t(payload && payload.changed === false ? "noChange" : "saved"));
            notifyAccessChanged(target);
          } catch (error) {
            const message = errorMessage(error);
            setActionError(t("actionFailed") + ": " + message);
            if (typeof props.reportFailure === "function") props.reportFailure(t("actionFailed") + ": " + message);
          } finally {
            setBusy(false);
          }
        };
        const snapshot = access.state.snapshot;
        const children = [];
        children.push(h("p", { key: "intro", style: { margin: 0, fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-label-secondary, #8a8a8a)" } }, t("pane.intro")));
        if (props.locked) children.push(h("p", { key: "locked", style: { margin: 0, fontSize: 12, color: "var(--dsw-alias-label-secondary, #8a8a8a)" } }, t("locked")));
        if (access.state.error) {
          children.push(h(
            "div",
            { key: "loadError", role: "alert", style: { padding: "7px 9px", borderRadius: 7, border: "1px solid var(--dsw-alias-state-error-primary, rgba(200,80,80,0.5))", fontSize: 12, lineHeight: "18px" } },
            h("span", null, t("loadFailed") + ": " + access.state.error),
            !snapshot ? h("button", { type: "button", onClick: access.reload, style: { marginLeft: 8, font: "inherit", fontSize: 12 } }, t("retry")) : null
          ));
        }
        if (!snapshot) {
          if (!access.state.error) children.push(h("p", { key: "loading", style: { margin: 0, fontSize: 12, color: "var(--dsw-alias-label-secondary, #8a8a8a)" } }, t("loading")));
        } else {
          children.push(h(AccessControls, {
            key: "controls",
            t,
            snapshot,
            busy,
            locked: props.locked,
            onSetLevel: function(level) {
              void change({ op: "set_level", target, level });
            },
            onRevokeGrant: function(grantId) {
              void change({ op: "revoke_grant", grant_id: grantId });
            },
            onRevokeOthers: function() {
              void change({ op: "revoke_other_sources", target });
            }
          }));
        }
        if (actionError || notice) {
          children.push(h("div", { key: "feedback", role: "status", "aria-live": "polite", style: { fontSize: 12, lineHeight: "18px", color: actionError ? "var(--dsw-alias-state-error-primary, #cc5555)" : "var(--dsw-alias-label-secondary, #8a8a8a)" } }, actionError || notice));
        }
        if (busy) children.push(h("div", { key: "busy", role: "status", "aria-live": "polite", style: { fontSize: 12, color: "var(--dsw-alias-label-secondary, #8a8a8a)" } }, t("busy")));
        children.push(h("p", { key: "note", style: { margin: 0, fontSize: 11, lineHeight: "17px", color: "var(--dsw-alias-label-secondary, #8a8a8a)" } }, t("footnote")));
        return h("div", { ref: rootRef, tabIndex: -1, style: { display: "flex", flexDirection: "column", gap: 10, padding: "2px", outline: "none" } }, children);
      }
      function SessionAccessPane(props) {
        const addressedChild = props.useSession(function(snapshot) {
          return snapshot.subagent != null;
        });
        const listedChild = props.useSessions(function(state) {
          const row = state && state.byId ? state.byId[props.sessionId] : void 0;
          return Boolean(row && row.origin === "subagent");
        });
        if (addressedChild || listedChild) return null;
        return h(AccessPaneContent, props);
      }
      function SessionAccessSummaryRoot(props) {
        const t = props.t || fallbackT;
        const access = useAccessSnapshot(props.sessionId, 4e3);
        const snapshot = access.state.snapshot;
        const stateLabel = snapshot ? t("level." + snapshot.effective_level) : access.state.error ? t("menu.error") : t("menu.loading");
        return h(
          "button",
          {
            type: "button",
            role: "menuitem",
            "data-model-menu-pane": PANE_KEY,
            disabled: Boolean(props.locked),
            onClick: function() {
              props.openPane({ key: PANE_KEY, title: t("pane.title") });
            },
            title: access.state.error || t("menu.openHint"),
            "aria-label": t("menu.label") + ": " + stateLabel,
            style: {
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              width: "100%",
              minHeight: 34,
              padding: "0 8px",
              border: 0,
              borderRadius: 6,
              background: "transparent",
              color: "var(--dsw-alias-label-primary, inherit)",
              font: "inherit",
              fontSize: 13,
              lineHeight: "20px",
              textAlign: "left",
              cursor: props.locked ? "default" : "pointer",
              opacity: props.locked ? 0.5 : 1
            }
          },
          h("span", null, t("menu.label")),
          h(
            "span",
            { style: { display: "flex", alignItems: "center", gap: 6, color: "var(--dsw-alias-label-secondary, #8a8a8a)", whiteSpace: "nowrap" } },
            h("span", null, stateLabel),
            h("span", { "aria-hidden": true }, "\u203A")
          )
        );
      }
      function SessionAccessSummary(props) {
        const addressedChild = props.useSession(function(snapshot) {
          return snapshot.subagent != null;
        });
        const listedChild = props.useSessions(function(state) {
          const row = state && state.byId ? state.byId[props.sessionId] : void 0;
          return Boolean(row && row.origin === "subagent");
        });
        if (addressedChild || listedChild) return null;
        return h(SessionAccessSummaryRoot, props);
      }
      function SettingsIcon() {
        return h(
          "svg",
          {
            viewBox: "0 0 24 24",
            width: 18,
            height: 18,
            fill: "none",
            stroke: "currentColor",
            strokeWidth: 1.7,
            strokeLinecap: "round",
            strokeLinejoin: "round",
            "aria-hidden": true
          },
          h("path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" }),
          h("circle", { cx: 9, cy: 7, r: 4 }),
          h("path", { d: "M22 21v-2a4 4 0 0 0-3-3.87" }),
          h("path", { d: "M16 3.13a4 4 0 0 1 0 7.75" })
        );
      }
      function SessionCard(props) {
        const t = props.t || fallbackT;
        const session = props.session;
        const level = session.effective_level || "none";
        const secondary = "var(--dsw-alias-label-secondary, #8a8a8a)";
        const primary = "var(--dsw-alias-label-primary, inherit)";
        const border = "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.28))";
        const badge = function(text, strong) {
          return h("span", { style: { fontSize: 11, padding: "1px 6px", borderRadius: 999, border: "1px solid " + border, color: strong ? primary : secondary, whiteSpace: "nowrap" } }, text);
        };
        const statuses = [];
        if (session.running) statuses.push(t("settings.running"));
        else if (session.live) statuses.push(t("settings.online"));
        else statuses.push(t("settings.savedState"));
        if (session.archived) statuses.push(t("settings.archived"));
        if (session.orphan) statuses.push(t("settings.orphan"));
        const snapshot = {
          effective_level: level,
          user_level: session.user_level || "none",
          grants: session.grants || []
        };
        const details = [];
        details.push(h(AccessControls, {
          key: "controls",
          t,
          snapshot,
          busy: props.busy,
          locked: false,
          onSetLevel: function(next) {
            props.onChange({ op: "set_level", target: session.id, level: next }, session.id);
          },
          onRevokeGrant: function(grantId) {
            props.onChange({ op: "revoke_grant", grant_id: grantId }, session.id);
          },
          onRevokeOthers: function() {
            props.onChange({ op: "revoke_other_sources", target: session.id }, session.id);
          }
        }));
        if (props.error) details.push(h("div", { key: "error", role: "alert", style: { fontSize: 12, color: "var(--dsw-alias-state-error-primary, #cc5555)" } }, props.error));
        if (props.notice) details.push(h("div", { key: "notice", role: "status", "aria-live": "polite", style: { fontSize: 12, color: secondary } }, props.notice));
        details.push(h("p", { key: "footnote", style: { margin: 0, fontSize: 11, lineHeight: "17px", color: secondary } }, t("footnote")));
        return h(
          "div",
          { "data-session-id": session.id, style: { display: "flex", flexDirection: "column", gap: 8, padding: 12, border, borderRadius: 10 } },
          h(
            "div",
            { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 } },
            badge(session.runtime === "claude" ? t("settings.runtime.claude") : t("settings.runtime.dsh"), false),
            h("span", { style: { fontSize: 14, fontWeight: 600, color: primary, overflowWrap: "anywhere" } }, session.title || t("settings.untitled")),
            badge(t("level." + level), level !== "none"),
            statuses.map(function(text) {
              return badge(text, false);
            })
          ),
          h("div", { style: { fontSize: 12, color: secondary, overflowWrap: "anywhere" } }, session.cwd || session.workspace_path || session.id),
          h(
            "div",
            { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 } },
            h("code", { style: { fontSize: 11, color: secondary, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%", flex: "1 1 220px" }, title: session.id }, session.id),
            h("button", {
              type: "button",
              disabled: props.busy,
              onClick: props.onToggle,
              style: { border: "1px solid " + border, borderRadius: 6, background: "transparent", color: primary, font: "inherit", fontSize: 12, padding: "4px 8px", cursor: props.busy ? "not-allowed" : "pointer" }
            }, props.expanded ? t("settings.close") : t("settings.open"))
          ),
          props.expanded ? h("div", { style: { display: "flex", flexDirection: "column", gap: 8, paddingTop: 10, borderTop: border } }, details) : null
        );
      }
      function SettingsPage(props) {
        const t = props.t || fallbackT;
        const overview = useOverview(5e3);
        const [busy, setBusy] = React.useState(false);
        const [feedback, setFeedback] = React.useState(null);
        const [settingBusy, setSettingBusy] = React.useState(false);
        const [settingFeedback, setSettingFeedback] = React.useState(null);
        const [devices, setDevices] = React.useState(null);
        const [devicesError, setDevicesError] = React.useState(null);
        const [devicesBusy, setDevicesBusy] = React.useState(false);
        const [devicesNotice, setDevicesNotice] = React.useState(null);
        const [pairCode, setPairCode] = React.useState("");
        const [pairAddress, setPairAddress] = React.useState("");
        const [codeBox, setCodeBox] = React.useState(null);
        const [portInput, setPortInput] = React.useState(null);
        const sessions = overview.state.data ? overview.state.data.sessions.filter(function(session) {
          return session.effective_level !== "none";
        }) : [];
        const createdPermission = overview.state.data && overview.state.data.settings && overview.state.data.settings.createdSessionPermission || "full";
        const secondary = "var(--dsw-alias-label-secondary, #8a8a8a)";
        const primary = "var(--dsw-alias-label-primary, inherit)";
        const border = "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.28))";
        const brand = "var(--dsw-alias-brand-primary, #4c78ff)";
        const inputStyle = { border, borderRadius: 6, background: "transparent", color: primary, font: "inherit", fontSize: 13, padding: "6px 8px", minWidth: 0, boxSizing: "border-box" };
        const smallButton = { border, borderRadius: 6, background: "transparent", color: primary, font: "inherit", fontSize: 12, padding: "5px 9px", cursor: "pointer", whiteSpace: "nowrap" };
        const primaryButton = { border: "1px solid " + brand, borderRadius: 6, background: "transparent", color: primary, font: "inherit", fontSize: 12, padding: "5px 10px", cursor: "pointer", whiteSpace: "nowrap" };
        React.useEffect(function() {
          let alive = true;
          const load = function() {
            requestJson("GET", DEVICES_PATH).then(function(payload) {
              if (alive) {
                setDevices(payload);
                setDevicesError(null);
              }
            }).catch(function(error) {
              if (alive) setDevicesError(errorMessage(error));
            });
          };
          load();
          const timer = setInterval(load, 5e3);
          return function() {
            alive = false;
            clearInterval(timer);
          };
        }, []);
        const generateCode = async function() {
          if (devicesBusy) return;
          setDevicesBusy(true);
          setDevicesError(null);
          setDevicesNotice(null);
          try {
            const payload = await requestJson("POST", DEVICES_PATH, { op: "generate_code" });
            if (payload.pairing && payload.pairing.code) setCodeBox(payload.pairing);
            setDevices(payload);
          } catch (error) {
            setDevicesError(t("actionFailed") + ": " + errorMessage(error));
          } finally {
            setDevicesBusy(false);
          }
        };
        const pairDevice = async function() {
          if (devicesBusy) return;
          const code = String(pairCode || "").trim();
          if (!/^\d{6}$/.test(code)) {
            setDevicesError(t("settings.devices.enterCode"));
            return;
          }
          setDevicesBusy(true);
          setDevicesError(null);
          setDevicesNotice(null);
          setCodeBox(null);
          try {
            const payload = await requestJson("POST", DEVICES_PATH, { op: "pair", code, address: String(pairAddress || "").trim() || void 0 });
            setDevices(payload);
            setPairCode("");
            setPairAddress("");
            setDevicesNotice(t("settings.devices.pairedOk") + (payload.message ? "\uFF1A" + payload.message : ""));
          } catch (error) {
            setDevicesError(t("actionFailed") + ": " + errorMessage(error));
          } finally {
            setDevicesBusy(false);
          }
        };
        const savePort = async function() {
          if (devicesBusy) return;
          const raw = portInput === null ? "" : String(portInput).trim();
          if (raw && !/^\d{4,5}$/.test(raw)) {
            setDevicesError(t("settings.devices.portLabel") + "\uFF1A\u7AEF\u53E3\u5FC5\u987B\u662F 1024\u201365535 \u7684\u6574\u6570\uFF0C\u6216\u7559\u7A7A\u6062\u590D\u9ED8\u8BA4\u3002");
            return;
          }
          setDevicesBusy(true);
          setDevicesError(null);
          setDevicesNotice(null);
          try {
            const payload = await requestJson("POST", DEVICES_PATH, { op: "set_port", port: raw === "" ? null : Number(raw) });
            setDevices(payload);
            setPortInput(null);
            setDevicesNotice(payload.message || t("settings.devices.portSave"));
          } catch (error) {
            setDevicesError(t("actionFailed") + ": " + errorMessage(error));
          } finally {
            setDevicesBusy(false);
          }
        };
        const unpairDevice = async function(to) {
          if (devicesBusy) return;
          setDevicesBusy(true);
          setDevicesError(null);
          setDevicesNotice(null);
          try {
            const payload = await requestJson("POST", DEVICES_PATH, { op: "unpair", to });
            setDevices(payload);
            setDevicesNotice(t("settings.devices.unpairedOk"));
          } catch (error) {
            setDevicesError(t("actionFailed") + ": " + errorMessage(error));
          } finally {
            setDevicesBusy(false);
          }
        };
        const revoke = async function(target) {
          if (busy) return;
          setBusy(true);
          setFeedback(null);
          try {
            const payload = await requestJson("POST", ACCESS_PATH, { op: "set_level", target, level: "none" });
            if (payload && payload.snapshot) overview.applySnapshot(payload.snapshot);
            notifyAccessChanged(target);
            overview.reload();
          } catch (error) {
            setFeedback(t("actionFailed") + ": " + errorMessage(error));
          } finally {
            setBusy(false);
          }
        };
        const changeCreatedPermission = async function(next) {
          if (settingBusy || next === createdPermission) return;
          setSettingBusy(true);
          setSettingFeedback(null);
          try {
            const payload = await requestJson("POST", SETTINGS_PATH, { created_session_permission: next });
            if (payload && payload.settings) overview.applySettings(payload.settings);
            setSettingFeedback({ notice: t(payload && payload.changed === false ? "noChange" : "saved") });
          } catch (error) {
            setSettingFeedback({ error: t("actionFailed") + ": " + errorMessage(error) });
          } finally {
            setSettingBusy(false);
          }
        };
        const rootChildren = [];
        rootChildren.push(h(
          "div",
          { key: "top", style: { display: "flex", flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between", gap: 8 } },
          h(
            "div",
            { style: { minWidth: 220, flex: "1 1 280px" } },
            h("h2", { style: { margin: "0 0 6px", fontSize: 18, fontWeight: 600, color: primary } }, t("settings.title")),
            h("p", { style: { margin: 0, fontSize: 13, lineHeight: "20px", color: secondary } }, t("settings.description"))
          ),
          h("button", { type: "button", onClick: overview.reload, style: { border, borderRadius: 6, background: "transparent", color: primary, font: "inherit", fontSize: 12, padding: "5px 9px", cursor: "pointer", whiteSpace: "nowrap" } }, t("settings.refresh"))
        ));
        if (overview.state.error) rootChildren.push(h("div", { key: "loadError", role: "alert", style: { fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-state-error-primary, #cc5555)" } }, t("settings.loadFailed") + ": " + overview.state.error));
        if (feedback) rootChildren.push(h("div", { key: "actionError", role: "alert", style: { fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-state-error-primary, #cc5555)" } }, feedback));
        if (!overview.state.data) {
          if (!overview.state.error) rootChildren.push(h("p", { key: "loading", style: { margin: 0, fontSize: 13, color: secondary } }, t("settings.loading")));
        } else {
          rootChildren.push(h(
            "section",
            { key: "authorized", "aria-label": t("settings.authorized"), style: { display: "flex", flexDirection: "column", gap: 8 } },
            h(
              "div",
              { style: { display: "flex", alignItems: "baseline", gap: 8 } },
              h("h3", { style: { margin: 0, fontSize: 14, fontWeight: 600, color: primary } }, t("settings.authorized")),
              h("span", { style: { fontSize: 12, color: secondary } }, String(sessions.length))
            ),
            sessions.length === 0 ? h("p", { style: { margin: 0, fontSize: 13, color: secondary } }, t("settings.none")) : h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 6 } },
              sessions.map(function(session) {
                const level = session.effective_level;
                return h(
                  "div",
                  { key: session.id, "data-authorized-session": session.id, style: { display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", border, borderRadius: 8 } },
                  h("span", { "aria-hidden": true, style: { display: "inline-flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, flex: "0 0 24px", borderRadius: 6, background: level === "manage" ? brand : "#2f9d7a", color: "#fff", fontWeight: 700, fontSize: 12 } }, level === "manage" ? "\u7BA1" : "\u8054"),
                  h(
                    "div",
                    { style: { minWidth: 0, flex: "1 1 auto" } },
                    h("div", { title: session.id, style: { fontSize: 13, fontWeight: 600, color: primary, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, session.title || t("settings.untitled")),
                    h("div", { style: { marginTop: 2, fontSize: 11, color: secondary } }, t("settings.runtime." + (session.runtime === "claude" ? "claude" : "dsh")) + " \xB7 " + t("level." + level) + (session.orphan ? " \xB7 " + t("settings.orphan") : ""))
                  ),
                  h("button", { type: "button", disabled: busy, onClick: function() {
                    void revoke(session.id);
                  }, style: { border, borderRadius: 6, background: "transparent", color: primary, font: "inherit", fontSize: 12, padding: "5px 9px", cursor: busy ? "not-allowed" : "pointer", whiteSpace: "nowrap", opacity: busy ? 0.55 : 1 } }, t("settings.revoke"))
                );
              })
            )
          ));
          rootChildren.push(h(
            "section",
            { key: "createdPermission", "aria-label": t("settings.createdPermission.title"), style: { display: "flex", flexDirection: "column", gap: 8, padding: 12, border, borderRadius: 10 } },
            h("h3", { style: { margin: 0, fontSize: 14, fontWeight: 600, color: primary } }, t("settings.createdPermission.title")),
            h("p", { style: { margin: 0, fontSize: 12, lineHeight: "18px", color: secondary } }, t("settings.createdPermission.description")),
            h(
              "div",
              { role: "radiogroup", "aria-label": t("settings.createdPermission.title"), style: { display: "flex", flexWrap: "wrap", gap: 8 } },
              ["full", "workspace", "readonly"].map(function(option) {
                const selected = createdPermission === option;
                return h("button", {
                  key: option,
                  type: "button",
                  role: "radio",
                  "aria-checked": selected,
                  disabled: settingBusy,
                  "data-created-permission": option,
                  onClick: function() {
                    void changeCreatedPermission(option);
                  },
                  style: { padding: "6px 10px", borderRadius: 7, border: "1px solid " + (selected ? brand : "var(--dsw-alias-border-l1, rgba(128,128,128,0.28))"), background: selected ? "var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12))" : "transparent", color: primary, font: "inherit", fontSize: 13, cursor: settingBusy ? "not-allowed" : "pointer", opacity: settingBusy ? 0.55 : 1 }
                }, t("settings.createdPermission." + option));
              })
            ),
            settingBusy ? h("div", { role: "status", "aria-live": "polite", style: { fontSize: 12, color: secondary } }, t("busy")) : null,
            settingFeedback && settingFeedback.error ? h("div", { role: "alert", style: { fontSize: 12, color: "var(--dsw-alias-state-error-primary, #cc5555)" } }, settingFeedback.error) : null,
            settingFeedback && settingFeedback.notice ? h("div", { role: "status", "aria-live": "polite", style: { fontSize: 12, color: secondary } }, settingFeedback.notice) : null,
            h("p", { style: { margin: 0, fontSize: 11, lineHeight: "17px", color: secondary } }, t("settings.createdPermission.hint"))
          ));
          rootChildren.push(h(
            "section",
            { key: "devices", "aria-label": t("settings.devices.title"), style: { display: "flex", flexDirection: "column", gap: 8, padding: 12, border, borderRadius: 10 } },
            h(
              "div",
              { style: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 } },
              h("h3", { style: { margin: 0, fontSize: 14, fontWeight: 600, color: primary } }, t("settings.devices.title")),
              h("button", { type: "button", style: smallButton, onClick: function() {
                requestJson("GET", DEVICES_PATH).then(function(payload) {
                  setDevices(payload);
                  setDevicesError(null);
                }).catch(function(error) {
                  setDevicesError(errorMessage(error));
                });
              } }, t("settings.devices.refresh"))
            ),
            h("p", { style: { margin: 0, fontSize: 12, lineHeight: "18px", color: secondary } }, t("settings.devices.description")),
            devicesError ? h("div", { role: "alert", style: { fontSize: 12, color: "var(--dsw-alias-state-error-primary, #cc5555)" } }, devicesError) : null,
            !devices ? h("p", { style: { margin: 0, fontSize: 12, color: secondary } }, t("settings.devices.loading")) : devices.available === false ? h("p", { style: { margin: 0, fontSize: 12, color: secondary } }, t("settings.devices.unavailable")) : h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 10 } },
              h("div", { style: { fontSize: 12, lineHeight: "18px", color: secondary, overflowWrap: "anywhere" } }, t("settings.devices.this") + "\uFF1A" + (devices.this_device && devices.this_device.name || "\u2014") + " \xB7 " + t("settings.devices.deviceId") + " " + (devices.this_device && devices.this_device.deviceId || "\u2014")),
              h(
                "div",
                { style: { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" } },
                h("button", { type: "button", disabled: devicesBusy, onClick: function() {
                  void generateCode();
                }, style: primaryButton }, t("settings.devices.generate")),
                h("input", { type: "text", inputMode: "numeric", maxLength: 6, value: pairCode, placeholder: t("settings.devices.codePlaceholder"), "aria-label": t("settings.devices.codePlaceholder"), onChange: function(e) {
                  setPairCode(e.target.value);
                }, style: Object.assign({}, inputStyle, { width: 140 }) }),
                h("button", { type: "button", disabled: devicesBusy, onClick: function() {
                  void pairDevice();
                }, style: primaryButton }, t("settings.devices.pair"))
              ),
              h("input", { type: "text", value: pairAddress, placeholder: t("settings.devices.addressPlaceholder"), "aria-label": t("settings.devices.addressPlaceholder"), onChange: function(e) {
                setPairAddress(e.target.value);
              }, style: Object.assign({}, inputStyle, { width: "100%" }) }),
              h("p", { style: { margin: 0, fontSize: 11, lineHeight: "17px", color: secondary } }, t("settings.devices.addressHint")),
              codeBox && devices.pairing ? h(
                "div",
                { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12, padding: "10px 12px", border: "1px solid " + brand, borderRadius: 8 } },
                h(
                  "div",
                  null,
                  h("div", { style: { fontSize: 12, color: secondary } }, t("settings.devices.codeTitle")),
                  h("div", { style: { fontFamily: "ui-monospace, Menlo, monospace", fontSize: 28, fontWeight: 700, letterSpacing: 6, color: primary, lineHeight: "36px" } }, codeBox.code)
                ),
                h("span", { style: { fontSize: 11, color: secondary, flex: "1 1 120px" } }, t("settings.devices.codeHint"))
              ) : null,
              h("div", { style: { fontSize: 12, fontWeight: 600, color: primary } }, t("settings.devices.paired") + "\uFF08" + (Array.isArray(devices.devices) ? devices.devices.length : 0) + "\uFF09"),
              !devices.devices || !devices.devices.length ? h("p", { style: { margin: 0, fontSize: 12, color: secondary } }, t("settings.devices.none")) : h(
                "div",
                { style: { display: "flex", flexDirection: "column", gap: 6 } },
                devices.devices.map(function(d) {
                  return h(
                    "div",
                    { key: d.id, style: { display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", border, borderRadius: 8 } },
                    h("span", { "aria-hidden": true, style: { width: 8, height: 8, borderRadius: 999, background: d.online ? "#2f9d7a" : "var(--dsw-alias-label-secondary, #999)", flex: "0 0 8px" } }),
                    h(
                      "div",
                      { style: { minWidth: 0, flex: "1 1 auto" } },
                      h("div", { style: { fontSize: 13, fontWeight: 600, color: primary, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, d.name || d.id),
                      h("div", { style: { marginTop: 2, fontSize: 11, color: secondary, overflowWrap: "anywhere" } }, (d.online ? t("settings.devices.online") : t("settings.devices.offline")) + " \xB7 " + d.id + (d.address ? " \xB7 " + d.address : ""))
                    ),
                    h("button", { type: "button", disabled: devicesBusy, onClick: function() {
                      void unpairDevice(d.id);
                    }, style: smallButton }, t("settings.devices.unpair"))
                  );
                })
              ),
              h(
                "div",
                { style: { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", paddingTop: 10, borderTop: border } },
                h("span", { style: { fontSize: 12, color: secondary } }, t("settings.devices.portLabel")),
                h("input", { type: "text", inputMode: "numeric", value: portInput !== null ? portInput : String(devices.this_device && devices.this_device.httpPort || ""), placeholder: t("settings.devices.portPlaceholder"), "aria-label": t("settings.devices.portLabel"), onChange: function(e) {
                  setPortInput(e.target.value);
                }, style: Object.assign({}, inputStyle, { width: 110 }) }),
                h("button", { type: "button", disabled: devicesBusy, onClick: function() {
                  void savePort();
                }, style: smallButton }, t("settings.devices.portSave"))
              ),
              h("p", { style: { margin: 0, fontSize: 11, lineHeight: "17px", color: secondary } }, t("settings.devices.portHint")),
              devicesNotice ? h("div", { role: "status", "aria-live": "polite", style: { fontSize: 12, color: secondary } }, devicesNotice) : null
            )
          ));
        }
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 16, maxWidth: 760, color: primary } }, rootChildren);
      }
      return {
        inject: ["slots", "locale"],
        apply(ctx) {
          ctx.effect(function() {
            return ctx.locale.register(NS, { zh, en });
          }, "dsh-session-manager: locale");
          fallbackT = ctx.locale.bind(NS);
          const translate = function() {
            return ctx.locale.bind(NS);
          };
          ctx.slots.inject("conversation.input.model.options", function() {
            return ctx.slots.register({ name: "conversation.input.model.options", id: PANE_KEY, locale: NS }, SessionAccessSummary);
          });
          ctx.slots.inject("conversation.input.model.pane", function() {
            return ctx.slots.register({ name: "conversation.input.model.pane", key: PANE_KEY, locale: NS }, SessionAccessPane);
          });
          ctx.slots.inject("settings.section.icon", function() {
            return ctx.slots.register({ name: "settings.section.icon", id: SECTION_ID }, SettingsIcon);
          });
          ctx.slots.inject("settings.section", function() {
            let dispose = void 0;
            const mount = function() {
              return ctx.slots.register({
                name: "settings.section",
                id: SECTION_ID,
                order: 700,
                label: translate()("section"),
                locale: NS
              }, SettingsPage);
            };
            dispose = mount();
            const off = typeof ctx.locale.subscribe === "function" ? ctx.locale.subscribe(function() {
              if (dispose !== void 0) dispose();
              dispose = mount();
            }) : function() {
            };
            return function() {
              off();
              if (dispose !== void 0) dispose();
            };
          });
        }
      };
    }
  });
})();
