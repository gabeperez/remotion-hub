// re.motion Studio bridge client. Loaded into Remotion Studio by a project's
// src/studio-bridge.ts. Relays Studio's WebMCP tools to the hub and renders a
// panel with four tabs: Chat (Claude Code with the live Studio context),
// Insert (text, stickers, shapes, media at the playhead), Animate (In / Out /
// Loop presets on the selected layer) and Clip (speed, volume, fades,
// auto-captions). The editor tabs call deterministic hub ops, not a model.
(() => {
  const B = window.__reBridge;
  if (!B || B.client) return;
  B.client = true;
  // Served through the hub (re.motion, or this Mac's Tailscale name on another
  // device), talk to the hub same-origin; a loopback Studio uses the hub's address.
  const HUB = !/^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? location.origin : new URL(document.currentScript?.src || "http://127.0.0.1:4480/bridge/client.js").origin;

  // Bookmark-friendly titles: Studio writes "Comp / folder - Remotion Studio";
  // through the hub that becomes "Comp · Project · re.motion" (render progress kept).
  const homeName = document.querySelector('meta[name="apple-mobile-web-app-title"]')?.content;
  if (homeName) {
    const retitle = () => {
      const m = /^(\[[^\]]*\]\s*)?(.+?) \/ .* - Remotion Studio$/.exec(document.title);
      const next = m ? `${m[1] || ""}${m[2]} · ${homeName} · re.motion` : document.title === "Remotion Studio" ? `${homeName} · re.motion` : null;
      if (next && next !== document.title) document.title = next;
    };
    retitle();
    new MutationObserver(retitle).observe(document.head, { subtree: true, childList: true, characterData: true });
  }

  // ───────────── Remotion Studio DOM / React adapter ─────────────
  // Every assumption about Remotion Studio's private DOM or React fiber lives
  // here so Remotion upgrades only require checking one spot.
  const STUDIO = {
    canvasRoot: () => document.querySelector(".remotion-studio-composition-container"),
    timelineScrollable: () => document.querySelector("[data-timeline-scrollable]"),
    timelineBars: () => [...document.querySelectorAll("[data-timeline-marquee-item]")],
    timelineBarFromTarget: (el) => el?.closest?.("[data-timeline-marquee-item]") ?? null,
    timelinePropsOf: (bar) => {
      const k = Object.keys(bar).find((x) => x.startsWith("__reactFiber"));
      for (let f = k && bar[k], i = 0; f && i < 6; f = f.return, i++) {
        const s = f.memoizedProps?.s;
        if (s && typeof s === "object" && "id" in s && "duration" in s) return f.memoizedProps;
      }
      return null;
    },
    outputNameLabels: () =>
      document.evaluate(
        "//*[not(*) and normalize-space(text())='Output name']",
        document.body,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null,
      ),
  };

  // ───────────── tool relay ─────────────
  let ws = null;
  let retry = 0;
  let connected = false;
  const toolList = () =>
    [...B.tools.values()].map((t) => ({ name: t.name, description: t.description || t.title || "", inputSchema: t.inputSchema }));
  const sendTools = () => ws?.readyState === 1 && ws.send(JSON.stringify({ type: "tools", tools: toolList() }));
  let toolsTimer = 0;
  B.onChange.add(() => {
    clearTimeout(toolsTimer);
    toolsTimer = setTimeout(sendTools, 150);
  });
  const safe = (v) => {
    try {
      return JSON.parse(JSON.stringify(v ?? null));
    } catch {
      return String(v);
    }
  };
  const runTool = async (name, input) => {
    const tool = B.tools.get(name);
    if (!tool) throw new Error(`Studio has no tool "${name}" right now`);
    return safe(await tool.execute(input || {}, { requestUserInteraction: (cb) => cb() }));
  };

  const connect = () => {
    ws = new WebSocket(HUB.replace(/^http/, "ws") + "/bridge/ws?page=" + encodeURIComponent(location.pathname));
    ws.onopen = () => {
      retry = 0;
      connected = true;
      sendTools();
      renderStatus();
      setTimeout(() => resumeCaptions(), 1500);
      if (document.hasFocus()) sendFocus();
    };
    ws.onclose = () => {
      connected = false;
      renderStatus();
      setTimeout(connect, Math.min(5000, 400 * 2 ** retry++));
    };
    ws.onmessage = async (e) => {
      const m = JSON.parse(e.data);
      if (m.type === "call") {
        try {
          ws.send(JSON.stringify({ type: "result", id: m.id, ok: true, value: await runTool(m.name, m.input) }));
        } catch (err) {
          ws.send(JSON.stringify({ type: "result", id: m.id, ok: false, error: err?.message || String(err) }));
        }
      } else if (m.type === "hello") {
        projectName = m.project.name;
        projectId = m.project.id;
        history = m.history || [];
        busy = !!m.busy;
        renderAll();
      } else if (m.type === "ev") onEvent(m);
      else if (m.type === "opResult") {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (p) m.ok ? p.res(m.value) : p.rej(new Error(m.error));
      } else if (m.type === "notice") toast(m.text, m.error, m.ok);
      else if (m.type === "music") {
        musicJob = m.job;
        if (m.kind === "brief" && m.plan) onBrief(m.plan);
        if (tab === "music") renderMusic(m.job.status !== "running" && m.kind !== "brief");
        if (m.job.status === "done") toast(m.kind === "brief" ? `Brief ready: “${m.plan?.title || ""}”` : `Track ready: “${m.job.title}”`, false, true);
        else if (m.job.status === "error") {
          autoCompose = false;
          toast(`${m.kind === "brief" ? "Brief" : "Compose"} failed: ${m.job.error}`, true);
        }
      } else if (m.type === "settings") {
        hubSettings = m.settings;
        syncSettingsUI();
      } else if (m.type === "checkpoints") {
        checkpoints = m;
        renderAll();
        if (typeof proofSoon === "function") proofSoon();
      }
    };
  };

  // Hub-wide settings (the same on the Mac, the phone and every Studio).
  let hubSettings = null;
  const setHubSetting = (patch) => {
    hubSettings = { ...(hubSettings || {}), ...patch };
    syncSettingsUI();
    if (ws?.readyState === 1) ws.send(JSON.stringify({ type: "settings", patch }));
    else toast("Not connected to re.motion, so the setting wasn't saved", true);
  };
  const syncSettingsUI = () => {
    for (const b of document.querySelectorAll(".rb-panel [data-tm]")) b.classList.toggle("on", b.dataset.tm === textMode());
    for (const b of document.querySelectorAll(".rb-panel [data-layers]")) b.classList.toggle("on", String(!!hubSettings?.layers) === b.dataset.layers);
  };

  // Tell the hub this tab is the one in use, so Studio tool calls come here.
  const sendFocus = () => ws?.readyState === 1 && ws.send(JSON.stringify({ type: "focus" }));
  window.addEventListener("focus", sendFocus);
  window.addEventListener("pointerdown", sendFocus, true);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && sendFocus());

  // ───────────── chat UI ─────────────
  let projectName = "";
  let projectId = "";
  let history = [];
  let busy = false;
  let unread = false; // a reply finished while the panel was minimized
  let checkpoints = { list: [], undo: null, redo: null };
  let showHistory = false;
  let open = (() => {
    try {
      return localStorage.getItem("rb-open") === "1";
    } catch {
      return false;
    }
  })();

  const css = `
  .rb-fab{position:fixed;right:14px;bottom:14px;z-index:2147483000;display:flex;align-items:center;gap:7px;height:32px;padding:0 12px 0 10px;border-radius:16px;background:rgba(20,22,27,.94);border:1px solid #282d38;color:#eef0f5;font:500 12px/1 -apple-system,BlinkMacSystemFont,Inter,sans-serif;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.45);opacity:.72;transition:opacity .15s,border-color .15s}
  .rb-fab:hover,.rb-fab.busy,.rb-fab.unread{opacity:1}
  .rb-fab:hover{border-color:#3d4658}
  .rb-fab .rb-sub{color:#9aa3b5;font-weight:400}
  .rb-fab.unread{border-color:#0b84f3}
  .rb-fab.unread .rb-sub{color:#5eb0ff;font-weight:600}
  .rb-fab kbd{font:10px ui-monospace,Menlo,monospace;color:#8892a6;border:1px solid #282d38;border-radius:4px;padding:1px 4px;display:none}
  .rb-fab:hover kbd{display:inline}
  .rb-panel.rb-in-anim{animation:rb-pop .16s cubic-bezier(.2,.9,.3,1)}
  .rb-panel{resize:both;min-width:330px;min-height:360px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px)}
  .rb-panel.docked{resize:none;top:0!important;right:0!important;bottom:0!important;left:auto!important;height:100vh!important;max-height:none;border-radius:0;border-width:0 0 0 1px;box-shadow:-10px 0 30px rgba(0,0,0,.35)}
  .rb-head{cursor:grab;user-select:none}
  .rb-panel.docked .rb-head{cursor:default}
  .rb-head.dragging{cursor:grabbing}
  .rb-dock-grip{position:absolute;left:-4px;top:0;bottom:0;width:8px;cursor:ew-resize;display:none}
  .rb-panel.docked .rb-dock-grip{display:block}
  .rb-btn.icon{padding:3px 7px;min-width:28px}
  .rb-btn:disabled{opacity:.35;cursor:not-allowed}
  .rb-hist,.rb-pop{position:absolute;left:8px;right:8px;top:44px;z-index:4;max-height:65%;overflow-y:auto;background:#14161b;border:1px solid #323846;border-radius:12px;box-shadow:0 16px 40px rgba(0,0,0,.6);padding:8px}
  .rb-hist h5,.rb-pop h5{margin:2px 4px 8px;font:650 11px -apple-system,Inter,sans-serif;letter-spacing:.06em;text-transform:uppercase;color:#9aa3b5}
  .rb-cp{display:grid;grid-template-columns:1fr auto;gap:2px 8px;padding:7px 8px;border-radius:8px;align-items:center}
  .rb-cp:hover{background:#1c1f27}
  .rb-cp .l{font-size:12.5px;color:#eef0f5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .rb-cp .m{grid-column:1;font-size:11px;color:#8e97aa}
  .rb-cp .acts{grid-row:1/span 2;grid-column:2;display:flex;gap:4px}
  .rb-cp.undone .l{text-decoration:line-through;color:#8e97aa}
  .rb-cp.meta .l{color:#9aa3b5}
  .rb-change{margin-top:6px;font-size:11.5px;color:#9aa3b5;display:flex;gap:8px;align-items:center}
  .rb-link{background:none;border:none;padding:0;color:#5eb0ff;font:inherit;cursor:pointer;text-decoration:underline}
  .rb-tab .n{display:inline-block;min-width:16px;padding:0 5px;margin-left:5px;border-radius:8px;background:#ff5a6e;color:#fff;font-size:10.5px;line-height:16px}
  .rb-tab .n.ok{background:#183326;color:#3ddc84}
  .rb-pf{background:#14161b;border:1px solid #282d38;border-radius:10px;padding:9px 10px;display:grid;gap:6px}
  .rb-pf .ctx{font-size:12.5px;color:#cfd5e3;line-height:1.45;word-break:break-word}
  .rb-pf mark{background:none;color:#fff;text-decoration:underline wavy #ff5a6e;text-underline-offset:3px}
  .rb-pf mark.grammar{text-decoration-color:#f5a623}
  .rb-pf mark.style{text-decoration-color:#5eb0ff}
  .rb-pf .msg{font-size:11.5px;color:#9aa3b5}
  .rb-pf .loc{font:11px ui-monospace,Menlo,monospace;color:#8c96aa;background:none;border:none;padding:0;cursor:pointer;text-align:left}
  .rb-pf .loc:hover{color:#eef0f5;text-decoration:underline}
  .rb-sug{background:#182b20;border:1px solid #2b613f;color:#9fe3b8;border-radius:7px;padding:4px 9px;font:600 12px -apple-system,Inter,sans-serif;cursor:pointer}
  .rb-sug:hover{border-color:#3ddc84;color:#fff}
  .rb-chat-status{padding:0 12px;min-height:0}
  .rb-chat-status:not(:empty){padding:6px 12px;border-top:1px solid #222630}
  @keyframes rb-pop{from{opacity:0;transform:translateY(10px) scale(.98);transform-origin:bottom right}to{opacity:1;transform:none}}
  .rb-dot{width:8px;height:8px;border-radius:4px;background:#5a6274}
  .rb-dot.on{background:#3ddc84;box-shadow:0 0 8px #3ddc84}
  .rb-dot.busy{background:#f5a623;box-shadow:0 0 8px #f5a623}
  .rb-panel{position:fixed;right:14px;bottom:54px;z-index:2147483000;width:410px;height:min(640px,calc(100vh - 110px));display:flex;flex-direction:column;background:#0c0d10;border:1px solid #282d38;border-radius:14px;box-shadow:0 20px 60px rgba(0,0,0,.62);color:#eef0f5;font:13px/1.5 -apple-system,BlinkMacSystemFont,Inter,sans-serif;overflow:hidden}
  .rb-head{display:flex;align-items:center;gap:6px;padding:9px 11px;border-bottom:1px solid #222630;background:#111318}
  .rb-title{font-weight:650;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .rb-btn{background:none;border:1px solid #282d38;color:#b2bac9;border-radius:7px;padding:3px 8px;font:inherit;font-size:12px;cursor:pointer}
  .rb-btn:hover:not(:disabled){color:#fff;border-color:#424b5e;background:#1c1f27}
  .rb-ctx-bar{display:flex;align-items:center;gap:8px;padding:5px 11px;border-bottom:1px solid #1e222b;background:#0f1116}
  .rb-ctx{flex:1;min-width:0;color:#9aa3b5;font:11px/1.4 ui-monospace,Menlo,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .rb-cover-btn{flex:none;background:#181b23;border:1px solid #282d38;color:#c3cbe0;border-radius:6px;padding:2px 7px;font:600 10.5px -apple-system,Inter,sans-serif;cursor:pointer}
  .rb-cover-btn:hover{border-color:#0b84f3;color:#fff}
  .rb-msgs{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:12px}
  .rb-empty{color:#9aa3b5;margin:auto;text-align:center;max-width:290px}
  .rb-u{align-self:flex-end;max-width:85%;background:#1c2230;border:1px solid #2c3548;padding:8px 11px;border-radius:12px 12px 4px 12px;white-space:pre-wrap;word-break:break-word}
  .rb-a{max-width:100%;word-break:break-word}
  .rb-a p{margin:0 0 8px}.rb-a p:last-child{margin:0}
  .rb-a a{color:#5eb0ff}
  .rb-a code{font:12px ui-monospace,Menlo,monospace;background:#181b22;border:1px solid #282d38;border-radius:4px;padding:0 4px}
  .rb-a pre{background:#12141a;border:1px solid #282d38;border-radius:8px;padding:8px;overflow-x:auto;font:12px ui-monospace,Menlo,monospace;margin:0 0 8px}
  .rb-a ul{margin:0 0 8px;padding-left:18px}
  .rb-imgs{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0}
  .rb-img-thumb{display:inline-flex;flex-direction:column;gap:3px;padding:3px;border-radius:8px;background:#14161b;border:1px solid #282d38;cursor:pointer;text-align:left;max-width:168px}
  .rb-img-thumb:hover{border-color:#0b84f3}
  .rb-img-thumb img{width:160px;height:96px;object-fit:cover;border-radius:5px;display:block;background:#000}
  .rb-img-thumb span{font:10.5px ui-monospace,Menlo,monospace;color:#9aa3b5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .rb-lightbox{position:fixed;inset:0;z-index:2147483005;background:rgba(6,7,9,.84);display:grid;place-items:center;padding:20px;cursor:zoom-out}
  .rb-lightbox img{max-width:92vw;max-height:88vh;border-radius:10px;border:1px solid #323846;box-shadow:0 20px 60px rgba(0,0,0,.7)}
  .rb-tool{color:#8c96aa;font:11px/1.5 ui-monospace,Menlo,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .rb-tool::before{content:"↳ ";color:#5a6274}
  .rb-err{color:#ff6b7c;font-size:12px;white-space:pre-wrap}
  .rb-meta{color:#788296;font-size:11px}
  .rb-form{display:flex;gap:8px;padding:10px;border-top:1px solid #222630;align-items:flex-end;background:#111318}
  .rb-in{flex:1;resize:none;max-height:140px;min-height:38px;background:#161920;border:1px solid #282d38;border-radius:10px;color:#eef0f5;font:inherit;padding:9px 11px;outline:none;overflow-y:hidden}
  .rb-in:focus{border-color:#0b84f3}
  .rb-send{height:38px;padding:0 14px;border-radius:10px;border:none;background:#0b84f3;color:#fff;font:600 13px -apple-system,Inter,sans-serif;cursor:pointer}
  .rb-send:hover{background:#2f98ff}
  .rb-send.stop{background:#ff5a6e;color:#fff}
  .rb-think{color:#9aa3b5;font-size:12px}
  .rb-tabs{display:flex;gap:2px;padding:4px 8px 0;border-bottom:1px solid #222630;background:#111318}
  .rb-tab{flex:1;background:none;border:none;border-bottom:2px solid transparent;color:#9aa3b5;font:600 12px -apple-system,Inter,sans-serif;padding:8px 0 8px;cursor:pointer}
  .rb-tab:hover{color:#eef0f5}
  .rb-tab.on{color:#fff;border-bottom-color:#0b84f3}
  .rb-subtabs{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-bottom:2px}
  .rb-subtab{background:#14161b;border:1px solid #282d38;color:#9aa3b5;border-radius:8px;padding:6px 0;font:600 12px -apple-system,Inter,sans-serif;cursor:pointer}
  .rb-subtab.on{background:#1c2230;border-color:#0b84f3;color:#fff}
  .rb-pane{flex:1;display:none;flex-direction:column;min-height:0}
  .rb-pane.on{display:flex}
  .rb-edit{overflow-y:auto;padding:10px 12px 14px;gap:13px}
  .rb-h{font:650 11px -apple-system,Inter,sans-serif;letter-spacing:.06em;text-transform:uppercase;color:#9aa3b5;margin-bottom:6px;display:flex;align-items:center;gap:8px}
  .rb-h .sp{flex:1}
  .rb-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
  .rb-b{background:#161920;border:1px solid #282d38;color:#dce2ee;border-radius:8px;padding:6px 10px;font:500 12px -apple-system,Inter,sans-serif;cursor:pointer}
  .rb-b:hover:not(:disabled){border-color:#424b5e;color:#fff}
  .rb-b.pri{background:#0b84f3;color:#fff;border-color:transparent}
  .rb-b.pri:hover:not(:disabled){background:#2f98ff}
  .rb-b.on{border-color:#0b84f3;color:#5eb0ff;background:#152033}
  .rb-b:disabled{opacity:.4;cursor:not-allowed}
  .rb-field{flex:1;min-width:0;background:#161920;border:1px solid #282d38;border-radius:8px;color:#eef0f5;font:inherit;padding:6px 9px;outline:none}
  .rb-field:focus{border-color:#0b84f3}
  .rb-grid{display:grid;grid-template-columns:repeat(8,1fr);gap:4px}
  .rb-emoji{background:#14161b;border:1px solid #252a34;border-radius:8px;font-size:20px;line-height:1;padding:6px 0;cursor:pointer}
  .rb-emoji:hover{border-color:#0b84f3}
  .rb-assets{display:flex;flex-direction:column;gap:3px;max-height:170px;overflow-y:auto}
  .rb-asset{display:flex;gap:8px;align-items:center;background:#14161b;border:1px solid #242934;border-radius:7px;padding:5px 8px;cursor:pointer;font-size:12px;color:#d6dce8;text-align:left}
  .rb-asset:hover{border-color:#0b84f3;color:#fff}
  .rb-asset .k{font:10px ui-monospace,Menlo,monospace;color:#9aa3b5;width:38px}
  .rb-asset .n{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .rb-sel{background:#14161b;border:1px solid #282d38;border-radius:10px;padding:8px 10px;font-size:12px;color:#c3cbe0}
  .rb-sel b{color:#fff}
  .rb-sel .loc{font:11px ui-monospace,Menlo,monospace;color:#8c96aa}
  .rb-hint{color:#9aa3b5;font-size:12px}
  .rb-status{min-height:16px;font-size:12px;color:#9aa3b5}
  .rb-status.err{color:#ff6b7c}
  .rb-status.ok{color:#3ddc84}
  .rb-kv{display:grid;grid-template-columns:70px 1fr;gap:6px 8px;align-items:center;font-size:12px;color:#b2bac9}
  .rb-drop{position:fixed;inset:0;z-index:2147483001;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.55);backdrop-filter:blur(2px);pointer-events:none}
  .rb-drop div{border:2px dashed #0b84f3;border-radius:18px;padding:34px 46px;color:#fff;font:600 18px -apple-system,Inter,sans-serif;background:rgba(16,18,24,.94)}
  .rb-inline{position:fixed;z-index:2147483002;outline:2px solid #0b84f3;outline-offset:4px;border-radius:4px;background:rgba(12,13,16,.88);white-space:pre;caret-color:#2f98ff;min-width:40px}
  .rb-textedit{position:fixed;z-index:2147483002;background:#14161b;border:1px solid #323846;border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.6);padding:10px;display:grid;gap:8px;font:13px -apple-system,BlinkMacSystemFont,Inter,sans-serif;color:#eef0f5}
  .rb-te-head{display:flex;gap:8px;align-items:baseline}.rb-te-head span{color:#9aa3b5;font-size:11.5px}
  .rb-textedit textarea{width:100%;box-sizing:border-box;resize:none;min-height:44px;background:#1c1f27;border:1px solid #2e3442;border-radius:8px;color:#fff;font:500 17px/1.45 -apple-system,BlinkMacSystemFont,Inter,sans-serif;padding:10px 12px;outline:none}
  .rb-textedit textarea:focus{border-color:#0b84f3}
  /* Phones: 5-item bottom toolbar + bottom sheet */
  .rb-mtb{display:none}
  html.rb-mobile .rb-fab{display:none!important}
  html.rb-mobile .rb-mtb{position:fixed;left:0;right:0;bottom:0;z-index:2147483001;display:grid;grid-template-columns:repeat(5,1fr);padding:4px 4px calc(4px + env(safe-area-inset-bottom));background:rgba(14,16,20,.97);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);border-top:1px solid #282d38}
  .rb-mtb button{position:relative;background:none;border:none;color:#9aa3b5;display:flex;flex-direction:column;align-items:center;gap:3px;padding:7px 0 5px;min-height:48px;font:600 11px -apple-system,BlinkMacSystemFont,Inter,sans-serif;-webkit-tap-highlight-color:transparent;cursor:pointer}
  .rb-mtb button.on{color:#fff}
  .rb-mtb button.on svg{stroke:#2f98ff}
  .rb-mtb svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
  .rb-mtb .dot{position:absolute;top:5px;left:calc(50% + 7px);width:8px;height:8px;border-radius:4px;background:#f5a623}
  .rb-mtb .dot.unread{background:#2f98ff}
  .rb-mtb .n{position:absolute;top:3px;left:calc(50% + 7px);min-width:15px;height:15px;padding:0 4px;border-radius:8px;background:#ff5a6e;color:#fff;font-size:9.5px;line-height:15px}
  html.rb-mobile .rb-panel{left:0!important;right:0!important;top:auto!important;bottom:var(--rb-bottom,64px)!important;width:100%!important;min-width:0!important;min-height:0!important;max-width:none!important;
    height:min(var(--rb-sheet,56dvh),calc(100dvh - var(--rb-bottom,64px) - 24px))!important;max-height:none!important;border-radius:18px 18px 0 0;border-width:1px 0 0;resize:none;z-index:2147483002;
    transition:height .18s ease}
  html.rb-mobile .rb-panel.rb-dragging{transition:none}
  html.rb-mobile .rb-tabs,html.rb-mobile .rb-ctx-bar,html.rb-mobile [data-a=dock]{display:none!important}
  html.rb-mobile .rb-head{position:relative;padding-top:20px;cursor:grab;touch-action:none}
  html.rb-mobile .rb-head::before{content:"";position:absolute;left:50%;top:7px;width:40px;height:5px;margin-left:-20px;border-radius:3px;background:#3b414f}
  html.rb-mobile .rb-btn{padding:6px 10px}
  html.rb-mobile .rb-in,html.rb-mobile .rb-field,html.rb-mobile .rb-textedit textarea{font-size:16px}
  html.rb-mobile .rb-send{height:42px}
  html.rb-mobile .rb-b{padding:9px 12px}
  html.rb-mobile .rb-hist,html.rb-mobile .rb-pop{top:52px}
  html.rb-mobile body{height:calc(100dvh - 58px - env(safe-area-inset-bottom))!important;overflow:hidden}
  html.rb-mobile div:has(> .remotion-splitter-horizontal) > div:first-child{flex:60 1 0%!important}
  html.rb-mobile div:has(> .remotion-splitter-horizontal) > div:nth-child(4){flex:40 1 0%!important}
  html.rb-mobile div:has(> .remotion-splitter-vertical) > div:first-child{flex:30 1 0%!important;min-width:0!important;max-width:34vw!important;overflow:hidden}
  html.rb-mobile div:has(> .remotion-splitter-vertical) > div:first-child *{min-width:0}
  html.rb-mobile div:has(> .remotion-splitter-vertical) > div:nth-child(4){flex:70 1 0%!important}
  .rb-tx{background:#14161b;border:1px solid #282d38;border-radius:11px;padding:10px 12px;display:grid;gap:8px;cursor:pointer}
  .rb-tx:hover{border-color:#3a4354}
  .rb-trk{background:#14161b;border:1px solid #282d38;border-radius:11px;padding:10px 12px;display:grid;gap:8px}
  .rb-trk .t{font-weight:650;color:#eef0f5}
  .rb-trk .m{color:#9aa3b5;font-size:11.5px}
  .rb-trk audio{width:100%;height:32px}
  .rb-prog{height:6px;border-radius:3px;background:#242934;overflow:hidden}
  .rb-prog>i{display:block;height:100%;background:#0b84f3;transition:width .4s}
  .rb-music textarea{width:100%;min-height:62px;resize:vertical}
  .rb-tx .t{font-size:14px;color:#eef0f5;white-space:pre-line;word-break:break-word}
  .rb-tx textarea{width:100%;box-sizing:border-box;resize:vertical;min-height:64px;background:#1c1f27;border:1px solid #323846;border-radius:9px;color:#fff;font:500 15px/1.45 -apple-system,Inter,sans-serif;padding:9px 11px;outline:none}
  .rb-tx textarea:focus{border-color:#0b84f3}
  .rb-canvas-hint{position:fixed;z-index:2147483002;display:flex;gap:8px;align-items:center;padding:5px 6px 5px 10px;border-radius:8px;background:rgba(16,18,24,.94);border:1px solid #323846;color:#b2bac9;font:500 11.5px -apple-system,BlinkMacSystemFont,Inter,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.45)}
  .rb-canvas-hint button{background:#1c1f27;border:1px solid #323846;color:#eef0f5;border-radius:6px;padding:3px 8px;font:inherit;cursor:pointer}
  .rb-canvas-hint button:hover{border-color:#0b84f3;color:#fff}
  .rb-canvas-edit:focus{outline-style:solid!important}
  .rb-te-pick{display:grid;gap:5px}.rb-te-q{color:#f5a623;font-size:12.5px}
  .rb-te-cand{display:grid;gap:2px;text-align:left;background:#161920;border:1px solid #282d38;border-radius:8px;padding:7px 9px;color:#dce2ee;cursor:pointer;font:12px -apple-system,Inter,sans-serif}
  .rb-te-cand:hover{border-color:#0b84f3}.rb-te-cand b{font:600 11.5px ui-monospace,Menlo,monospace}.rb-te-cand span{color:#9aa3b5;font:11px ui-monospace,Menlo,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .rb-te-foot{display:flex;gap:6px;align-items:center}.rb-te-foot span{flex:1;color:#9aa3b5;font-size:11.5px}
  .rb-inline-hint{position:fixed;z-index:2147483002;font:600 11px -apple-system,Inter,sans-serif;color:#fff;background:#0b84f3;border-radius:6px;padding:3px 7px;pointer-events:none}
  `;
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);

  const fab = document.createElement("button");
  fab.className = "rb-fab";
  fab.innerHTML = `<span class="rb-dot"></span><span>Claude</span>`;
  const panel = document.createElement("div");
  panel.className = "rb-panel";
  let showSettingsPop = false;
  panel.innerHTML = `
    <div class="rb-head"><span class="rb-dot"></span><span class="rb-title">Claude</span>
      <button class="rb-btn icon" data-a="undo" title="Nothing to undo" disabled><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg></button>
      <button class="rb-btn icon" data-a="redo" title="Nothing to redo" disabled><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/></svg></button>
      <button class="rb-btn icon" data-a="history" title="Change history"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" style="vertical-align:-2px"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></button>
      <button class="rb-btn icon" data-a="prefs" title="Studio settings"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button>
      <button class="rb-btn" data-a="new" title="Start a fresh conversation">New</button>
      <button class="rb-btn icon" data-a="dock" title="Dock to the side">⇥</button>
      <button class="rb-btn icon" data-a="close" title="Minimize (Esc · ⌥C). The chat keeps running." aria-label="Minimize">–</button></div>
    <div class="rb-hist" hidden></div>
    <div class="rb-pop" hidden></div>
    <div class="rb-dock-grip" title="Drag to resize"></div>
    <div class="rb-ctx-bar"><div class="rb-ctx">…</div><button class="rb-cover-btn" data-a="set-cover" title="Use the current playhead frame as the launcher cover thumbnail">Set cover</button></div>
    <div class="rb-tabs">
      <button class="rb-tab" data-tab="chat">Chat</button>
      <button class="rb-tab" data-tab="insert">Insert</button>
      <button class="rb-tab" data-tab="edit">Edit</button>
      <button class="rb-tab" data-tab="music">Music</button>
      <button class="rb-tab" data-tab="proof">Proof</button>
    </div>
    <div class="rb-pane" data-pane="chat">
      <div class="rb-msgs"></div>
      <div class="rb-status rb-chat-status"></div>
      <form class="rb-form"><textarea class="rb-in" rows="1" placeholder="Ask Claude about this frame…"></textarea><button class="rb-send" type="submit">Send</button></form>
    </div>
    <div class="rb-pane rb-edit" data-pane="insert"></div>
    <div class="rb-pane rb-edit" data-pane="edit">
      <div class="rb-subtabs">
        <button class="rb-subtab" data-sub="text">Text</button>
        <button class="rb-subtab" data-sub="animate">Animate</button>
        <button class="rb-subtab" data-sub="clip">Clip</button>
      </div>
      <div class="rb-subpane" data-subpane="text" style="display:flex;flex-direction:column;gap:12px"></div>
      <div class="rb-subpane" data-subpane="animate" style="display:flex;flex-direction:column;gap:12px"></div>
      <div class="rb-subpane" data-subpane="clip" style="display:flex;flex-direction:column;gap:12px"></div>
    </div>
    <div class="rb-pane rb-edit" data-pane="music"></div>
    <div class="rb-pane rb-edit" data-pane="proof"></div>`;
  // ───────────── panel geometry: drag, resize, dock ─────────────
  // Floating: drag by the header, resize from the bottom-right corner. Docked:
  // a full-height sidebar, and Studio's own layout shrinks to make room, so the
  // panel covers nothing. Geometry persists per browser.
  const GEOM_KEY = "rb-geom";
  const geom = (() => {
    try {
      return { docked: false, x: null, y: null, w: 400, h: 620, dockW: 380, ...JSON.parse(localStorage.getItem(GEOM_KEY) || "{}") };
    } catch {
      return { docked: false, x: null, y: null, w: 400, h: 620, dockW: 380 };
    }
  })();
  const saveGeom = () => {
    try {
      localStorage.setItem(GEOM_KEY, JSON.stringify(geom));
    } catch {}
  };
  const clampToViewport = () => {
    if (geom.x === null) return;
    geom.w = Math.min(geom.w, innerWidth - 16);
    geom.h = Math.min(geom.h, innerHeight - 16);
    geom.x = Math.max(8, Math.min(geom.x, innerWidth - geom.w - 8));
    geom.y = Math.max(8, Math.min(geom.y, innerHeight - geom.h - 8));
  };
  const dockStyle = document.createElement("style");
  document.head.appendChild(dockStyle);
  const applyGeom = () => {
    if (typeof isMobile === "function" && isMobile()) {
      // The phone sheet is laid out by CSS; desktop geometry stays saved for later.
      panel.classList.remove("docked");
      dockStyle.textContent = "";
      return;
    }
    panel.classList.toggle("docked", geom.docked);
    if (geom.docked) {
      Object.assign(panel.style, { width: `${geom.dockW}px`, height: "", left: "", top: "" });
      // Studio fills the viewport; narrowing the page's root makes it lay out
      // beside the panel instead of under it. Only while the panel is open.
      dockStyle.textContent = open
        ? `html,body{width:calc(100vw - ${geom.dockW}px)!important;min-width:0!important;overflow:hidden}`
        : "";
    } else {
      dockStyle.textContent = "";
      clampToViewport();
      // In the default corner, never taller than the space above the pill.
      Object.assign(panel.style, { width: `${geom.w}px`, height: `${geom.x === null ? Math.min(geom.h, innerHeight - 70) : geom.h}px` });
      if (geom.x === null) Object.assign(panel.style, { left: "", top: "", right: "14px", bottom: "54px" });
      else Object.assign(panel.style, { left: `${geom.x}px`, top: `${geom.y}px`, right: "auto", bottom: "auto" });
    }
    // Studio measures its canvas on resize; tell it the space changed.
    window.dispatchEvent(new Event("resize"));
  };
  const setDocked = (v) => {
    geom.docked = v;
    saveGeom();
    applyGeom();
    renderStatus();
  };
  // Drag the floating panel by its header (not by its buttons).
  let drag = null;
  panel.addEventListener("pointerdown", (e) => {
    const head = e.target.closest(".rb-head");
    if (!head || e.target.closest("button") || geom.docked || e.button !== 0 || isMobile()) return;
    const r = panel.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, head };
    head.classList.add("dragging");
    head.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  panel.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const r = panel.getBoundingClientRect();
    geom.w = r.width;
    geom.h = r.height;
    geom.x = e.clientX - drag.dx;
    geom.y = e.clientY - drag.dy;
    clampToViewport();
    Object.assign(panel.style, { left: `${geom.x}px`, top: `${geom.y}px`, right: "auto", bottom: "auto" });
  });
  const endDrag = () => {
    if (!drag) return;
    drag.head.classList.remove("dragging");
    drag = null;
    saveGeom();
  };
  panel.addEventListener("pointerup", endDrag);
  panel.addEventListener("pointercancel", endDrag);
  panel.addEventListener("dblclick", (e) => {
    // Double-click the header: back to the default corner.
    if (!e.target.closest(".rb-head") || e.target.closest("button") || geom.docked) return;
    Object.assign(geom, { x: null, y: null, w: 400, h: 620 });
    saveGeom();
    applyGeom();
  });
  // Native corner resize (floating) → remember the size.
  new ResizeObserver(() => {
    if (geom.docked || drag || panel.style.display === "none" || isMobile()) return;
    const r = panel.getBoundingClientRect();
    if (!r.width || !r.height) return;
    geom.w = Math.round(r.width);
    geom.h = Math.round(r.height);
    // A corner-anchored panel grows toward the top-left; pin it where it is now.
    if (geom.x === null && (geom.w !== 400 || geom.h !== Math.min(620, innerHeight - 70))) {
      geom.x = Math.round(r.left);
      geom.y = Math.round(r.top);
      Object.assign(panel.style, { left: `${geom.x}px`, top: `${geom.y}px`, right: "auto", bottom: "auto" });
    }
    saveGeom();
  }).observe(panel);
  // Docked: drag the left edge to change the width.
  const grip = () => panel.querySelector(".rb-dock-grip");
  let gripDrag = null;
  panel.addEventListener("pointerdown", (e) => {
    if (!e.target.closest(".rb-dock-grip")) return;
    gripDrag = { x: e.clientX, w: geom.dockW };
    grip().setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  panel.addEventListener("pointermove", (e) => {
    if (!gripDrag) return;
    geom.dockW = Math.round(Math.max(300, Math.min(innerWidth * 0.6, gripDrag.w + gripDrag.x - e.clientX)));
    applyGeom();
  });
  panel.addEventListener("pointerup", () => {
    if (gripDrag) (gripDrag = null), saveGeom();
  });
  window.addEventListener("resize", () => {
    if (!geom.docked && geom.x !== null) {
      const before = `${geom.x},${geom.y}`;
      clampToViewport();
      if (before !== `${geom.x},${geom.y}`) Object.assign(panel.style, { left: `${geom.x}px`, top: `${geom.y}px` });
    }
  });

  const dropZone = document.createElement("div");
  dropZone.className = "rb-drop";
  dropZone.innerHTML = "<div>Drop to add at the playhead</div>";
  document.body.append(fab, panel, dropZone);
  const $ = (s) => panel.querySelector(s);
  const msgsEl = $(".rb-msgs");
  const input = $(".rb-in");
  const sendBtn = $(".rb-send");
  const ctxEl = $(".rb-ctx");

  // Keep Studio's keyboard shortcuts (space = play, etc.) out of the panel.
  for (const t of ["keydown", "keyup", "keypress"]) panel.addEventListener(t, (e) => e.stopPropagation());

  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const md = (src) => {
    const parts = src.split(/```[\w-]*\n?/);
    return parts
      .map((chunk, i) => {
        if (i % 2) return `<pre>${esc(chunk.replace(/\n$/, ""))}</pre>`;
        return chunk
          .split(/\n{2,}/)
          .filter((b) => b.trim())
          .map((block) => {
            const inline = (t) =>
              esc(t)
                .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
                .replace(/`([^`]+)`/g, "<code>$1</code>")
                .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
            const lines = block.split("\n");
            if (lines.every((l) => /^\s*[-*] /.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.replace(/^\s*[-*] /, ""))}</li>`).join("")}</ul>`;
            return `<p>${lines.map(inline).join("<br>")}</p>`;
          })
          .join("");
      })
      .join("");
  };

  const renderStatus = () => {
    for (const d of document.querySelectorAll(".rb-dot")) d.className = `rb-dot ${busy ? "busy" : connected ? "on" : ""}`;
    $(".rb-title").textContent = projectName ? `Claude · ${projectName}` : "Claude";
    sendBtn.textContent = busy ? "Stop" : "Send";
    sendBtn.classList.toggle("stop", busy);
    panel.style.display = open ? "flex" : "none";
    // Minimized pill: say what's happening so hiding the panel never hides progress.
    const sub = busy ? "working…" : unread ? "new reply" : "";
    fab.innerHTML = `<span class="rb-dot ${busy ? "busy" : connected ? "on" : ""}"></span><span>Claude</span>${sub ? `<span class="rb-sub">· ${sub}</span>` : ""}<kbd>⌥C</kbd>`;
    fab.classList.toggle("busy", busy);
    fab.classList.toggle("unread", unread);
    fab.title = open ? "Minimize Claude (⌥C)" : "Open Claude (⌥C)";
    if (typeof renderToolbar === "function") renderToolbar();
    const u = $('[data-a="undo"]');
    const r = $('[data-a="redo"]');
    u.disabled = !checkpoints.undo || busy;
    u.title = checkpoints.undo ? `Undo: ${checkpoints.undo.label} (${checkpoints.undo.files} file${checkpoints.undo.files === 1 ? "" : "s"})` : "Nothing to undo";
    r.disabled = !checkpoints.redo || busy;
    r.title = checkpoints.redo ? `Redo: ${checkpoints.redo.label}` : "Nothing to redo";
    $('[data-a="dock"]').textContent = geom.docked ? "⇤" : "⇥";
    $('[data-a="dock"]').title = geom.docked ? "Float the panel" : "Dock to the side";
    renderHistory();
    renderSettingsPop();
  };
  const KIND = { chat: "Chat", op: "Editor", undo: "Undo", redo: "Redo", restore: "Restore" };
  const ago = (t) => {
    const s = (Date.now() - t) / 1000;
    return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(t).toLocaleDateString();
  };
  const renderHistory = () => {
    const el = $(".rb-hist");
    el.hidden = !showHistory || !open;
    if (el.hidden) return;
    const rows = checkpoints.list.map((c) => {
      const change = c.kind === "chat" || c.kind === "op" || c.kind === "restore";
      const acts = change
        ? `${c.undone ? "" : `<button class="rb-btn" data-a="undo-cp" data-cp="${c.id}" title="Revert just this change">Undo</button>`}
           <button class="rb-btn" data-a="restore-cp" data-cp="${c.id}" title="Put the whole project back to how it was before this">Restore</button>`
        : "";
      return `<div class="rb-cp ${c.undone ? "undone" : ""} ${change ? "" : "meta"}">
        <div class="l" title="${esc(c.label)}">${esc(c.label)}</div>
        <div class="acts">${acts}</div>
        <div class="m" title="${esc(c.files.join("\n"))}">${KIND[c.kind]} · ${c.files.length} file${c.files.length === 1 ? "" : "s"} · ${ago(c.at)}</div>
      </div>`;
    });
    el.innerHTML = `<h5>Change history</h5>${rows.join("") || `<div class="rb-hint" style="padding:6px 8px">No changes yet. Every chat turn and editor action is checkpointed here, so any of them can be undone.</div>`}`;
  };
  const renderSettingsPop = () => {
    const el = $(".rb-pop");
    el.hidden = !showSettingsPop || !open;
    if (el.hidden) return;
    el.innerHTML = `<h5>Studio settings</h5>
      <div class="rb-row" style="margin-bottom:8px"><span class="rb-hint" style="flex:1">Double-click text</span>
        <button class="rb-b ${textMode() === "canvas" ? "on" : ""}" data-tm="canvas">On canvas</button>
        <button class="rb-b ${textMode() === "box" ? "on" : ""}" data-tm="box">In a box</button></div>
      <div class="rb-row" style="margin-bottom:6px"><span class="rb-hint" style="flex:1">Every object is a layer</span>
        <button class="rb-b ${hubSettings?.layers ? "on" : ""}" data-layers="true">On</button>
        <button class="rb-b ${hubSettings?.layers ? "" : "on"}" data-layers="false">Off</button></div>
      <div class="rb-hint">Synced across every project on Mac and phone.</div>`;
    for (const b of el.querySelectorAll("[data-tm]")) b.onclick = () => { setTextMode(b.dataset.tm); renderSettingsPop(); };
    for (const b of el.querySelectorAll("[data-layers]")) {
      b.onclick = () => {
        const on = b.dataset.layers === "true";
        setHubSetting({ layers: on });
        renderSettingsPop();
        if (on) toast("Converting static objects to editable layers after frame verification.", false, true);
      };
    }
  };
  const renderMsg = (m) => {
    if (m.role === "user") return `<div class="rb-u">${esc(m.text)}</div>`;
    const tools = (m.tools || []).map((t) => `<div class="rb-tool">${esc(t)}</div>`).join("");
    const imgs = (m.images || []).length
      ? `<div class="rb-imgs">${m.images
          .map((im) => `<button type="button" class="rb-img-thumb" data-lightbox="${esc(HUB + im.url)}"><img src="${esc(HUB + im.url)}" alt="${esc(im.caption)}" loading="lazy"><span>${esc(im.caption)}</span></button>`)
          .join("")}</div>`
      : "";
    const err = m.error ? `<div class="rb-err">${esc(m.error)}</div>` : "";
    const meta = m.meta ? `<div class="rb-meta">${esc(m.meta)}</div>` : "";
    const cp = m.checkpoint && checkpoints.list.find((c) => c.id === m.checkpoint);
    const change = m.checkpoint
      ? `<div class="rb-change">✎ ${m.files} file${m.files === 1 ? "" : "s"} changed${
          cp?.undone ? " · undone" : cp ? ` · <button class="rb-link" data-a="undo-cp" data-cp="${m.checkpoint}">Undo this</button>` : ""
        }</div>`
      : "";
    const body = m.text ? md(m.text) : busy && m === history[history.length - 1] ? `<div class="rb-think">Thinking…</div>` : "";
    return `<div class="rb-a">${tools}${imgs}${body}${err}${meta}${change}</div>`;
  };
  const renderAll = () => {
    msgsEl.innerHTML = history.length
      ? history.map(renderMsg).join("")
      : `<div class="rb-empty">Chat with Claude Code about this video. It sees the open composition, playhead and selection, and its edits hot-reload live.</div>`;
    msgsEl.scrollTop = msgsEl.scrollHeight;
    renderStatus();
  };
  /** Patch only the active streaming reply node instead of rebuilding the whole chat history. */
  const patchLastMsg = () => {
    const last = history[history.length - 1];
    const node = msgsEl.lastElementChild;
    if (!last || !node || msgsEl.children.length !== history.length) return renderAll();
    const wrap = document.createElement("div");
    wrap.innerHTML = renderMsg(last);
    if (wrap.firstElementChild) node.replaceWith(wrap.firstElementChild);
    msgsEl.scrollTop = msgsEl.scrollHeight;
  };
  let raf = 0;
  let fullDirty = false;
  const renderSoon = (full = false) => {
    if (full) fullDirty = true;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const doFull = fullDirty;
      fullDirty = false;
      if (doFull) renderAll();
      else patchLastMsg();
    });
  };

  const onEvent = (m) => {
    const last = history[history.length - 1];
    if (m.kind === "start") {
      busy = true;
      renderSoon(true);
      return;
    } else if (m.kind === "text" && last?.role === "assistant") {
      last.text += m.text;
      renderSoon(false);
      return;
    } else if (m.kind === "image" && last?.role === "assistant") {
      (last.images ||= []).push({ url: m.url, caption: m.caption || "frame" });
      renderSoon(false);
      return;
    } else if (m.kind === "checkpoint" && last?.role === "assistant") {
      last.checkpoint = m.checkpoint;
      last.files = m.files;
    } else if (m.kind === "tool" && last?.role === "assistant") {
      (last.tools ||= []).push(m.text);
      renderSoon(false);
      return;
    } else if (m.kind === "done") {
      busy = false;
      if (!open) unread = true;
      if (last?.role === "assistant") {
        if (m.error) last.error = m.error;
        if (m.seconds !== undefined) last.meta = `${m.seconds}s${m.cost ? ` · $${m.cost.toFixed(3)}` : ""}`;
      }
    } else if (m.kind === "error") {
      busy = false;
      if (!open) unread = true;
      history.push({ role: "assistant", text: "", error: m.text });
    }
    renderSoon(true);
  };

  // Compact snapshot of what the user is looking at, sent with every message.
  const snapshot = async () => {
    const get = (n) => runTool(n, {}).catch(() => null);
    const [comp, sel] = await Promise.all([get("get_composition"), get("get_selection")]);
    let selection = sel?.selectedSequence || sel?.currentSelection || null;
    let s = JSON.stringify(selection);
    if (s && s.length > 6000) selection = JSON.parse(JSON.stringify(selection, (k, v) => (typeof v === "string" && v.length > 400 ? v.slice(0, 400) + "…" : v)));
    return {
      composition: comp && {
        id: comp.compositionName,
        width: comp.width,
        height: comp.height,
        fps: comp.fps,
        durationInFrames: comp.durationInFrames,
        stack: comp.stack,
      },
      currentFrame: sel?.currentFrame ?? comp?.currentFrame ?? null,
      canvasContent: sel?.currentContent ?? null,
      selectionType: sel?.selectionType ?? null,
      selection,
    };
  };

  // Single consolidated poller for context bar + Edit tab selection (pauses when hidden).
  const updateCtx = async () => {
    if (!open || document.hidden) return;
    const [comp, sel] = await Promise.all([runTool("get_composition", {}).catch(() => null), runTool("get_selection", {}).catch(() => null)]);
    const seq = sel?.selectedSequence;
    const bits = [];
    if (comp?.compositionName) bits.push(`${comp.compositionName} · f${sel?.currentFrame ?? comp.currentFrame ?? 0}/${comp.durationInFrames}`);
    if (seq) bits.push(`▸ ${seq.name || seq.sequenceId}`);
    if (!connected) bits.push("hub offline");
    ctxEl.textContent = bits.join("   ") || (B.tools.size ? "No composition open" : "Waiting for Studio tools…");
    if (typeof refreshSel === "function" && tab === "edit" && (editSub === "animate" || editSub === "clip")) {
      refreshSel(false);
    }
  };
  setInterval(updateCtx, 800);

  const submit = async () => {
    if (busy) {
      ws?.send(JSON.stringify({ type: "stop" }));
      return;
    }
    const text = input.value.trim();
    if (!text || !connected) return;
    input.value = "";
    input.style.height = "";
    history.push({ role: "user", text }, { role: "assistant", text: "", tools: [] });
    busy = true;
    renderAll();
    ws.send(JSON.stringify({ type: "chat", text, context: await snapshot() }));
  };
  $(".rb-form").addEventListener("submit", (e) => {
    e.preventDefault();
    submit();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
    if (e.key === "Escape") toggle(false);
  });
  input.addEventListener("input", () => {
    input.style.height = "";
    input.style.height = Math.min(140, input.scrollHeight) + "px";
    input.style.overflowY = input.scrollHeight > 140 ? "auto" : "hidden";
  });
  const toggle = (v = !open) => {
    open = v;
    if (open) {
      unread = false;
      panel.classList.remove("rb-in-anim");
      void panel.offsetWidth; // restart the pop-in animation
      panel.classList.add("rb-in-anim");
    }
    try {
      localStorage.setItem("rb-open", open ? "1" : "0");
    } catch {}
    renderStatus();
    applyGeom();
    if (open) {
      updateCtx();
      setTimeout(() => input.focus(), 0);
      msgsEl.scrollTop = msgsEl.scrollHeight;
    }
  };
  fab.addEventListener("click", () => toggle());
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented && e.target !== input) toggle(false);
  });
  // ⌥C toggles from anywhere. e.code, since Option+C types "ç" on macOS. Left
  // alone in Studio's own text fields so typing there is never hijacked.
  window.addEventListener(
    "keydown",
    (e) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.code !== "KeyC") return;
      const t = e.target;
      const editable = t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
      if (editable && !panel.contains(t)) return;
      e.preventDefault();
      e.stopPropagation();
      toggle();
    },
    true,
  );
  panel.addEventListener("click", (e) => {
    const a = e.target.closest("[data-a]")?.dataset.a;
    if (a === "close") toggle(false);
    if (a === "new" && ws?.readyState === 1) ws.send(JSON.stringify({ type: "reset" }));
    const cpId = Number(e.target.closest("[data-cp]")?.dataset.cp) || undefined;
    const sendWs = (msg) => (ws?.readyState === 1 ? ws.send(JSON.stringify(msg)) : toast("Hub offline", true));
    if (a === "undo") sendWs({ type: "undo" });
    if (a === "redo") sendWs({ type: "redo" });
    if (a === "undo-cp") sendWs({ type: "undo", checkpoint: cpId });
    if (a === "restore-cp") {
      const c = checkpoints.list.find((x) => x.id === cpId);
      if (c && window.confirm(`Put the whole project back to how it was before “${c.label}”?\n\nEverything changed since goes too. You can undo the restore.`)) {
        sendWs({ type: "restore", checkpoint: cpId });
      }
    }
    const lb = e.target.closest("[data-lightbox]");
    if (lb) {
      const ov = document.createElement("div");
      ov.className = "rb-lightbox";
      ov.innerHTML = `<img src="${esc(lb.dataset.lightbox)}" alt="Frame preview">`;
      ov.onclick = () => ov.remove();
      document.body.appendChild(ov);
      return;
    }
    if (a === "set-cover") {
      compInfo()
        .then((c) => {
          toast(`Setting frame ${c.frame} as cover…`);
          return op("setThumbFrame", { composition: c.id, frame: c.frame });
        })
        .then((r) => toast(`Cover set to ${r.composition} frame ${r.frame}`, false, true))
        .catch((err) => toast(err.message, true));
      return;
    }
    if (a === "prefs") {
      showSettingsPop = !showSettingsPop;
      showHistory = false;
      renderHistory();
      renderSettingsPop();
      return;
    } else if (!e.target.closest(".rb-pop")) {
      showSettingsPop = false;
      renderSettingsPop();
    }
    if (a === "history") {
      showHistory = !showHistory;
      showSettingsPop = false;
      renderSettingsPop();
      renderHistory();
    } else if (!e.target.closest(".rb-hist")) {
      showHistory = false;
      renderHistory();
    }
    if (a === "dock") setDocked(!geom.docked);
  });


  // ───────────── editor tabs ─────────────
  const pending = new Map();
  let opSeq = 1;
  const op = (name, args) =>
    new Promise((res, rej) => {
      if (ws?.readyState !== 1) return rej(new Error("Hub offline"));
      const id = opSeq++;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ type: "op", id, op: name, args }));
      setTimeout(() => pending.delete(id) && rej(new Error("Timed out")), 300000);
    });

  let editSub = (() => {
    try {
      const s = localStorage.getItem("rb-edit-sub");
      return ["text", "animate", "clip"].includes(s) ? s : "text";
    } catch {
      return "text";
    }
  })();
  let tab = (() => {
    try {
      const saved = localStorage.getItem("rb-tab") || "chat";
      if (["text", "animate", "clip"].includes(saved)) {
        editSub = saved;
        return "edit";
      }
      return ["chat", "insert", "edit", "music", "proof"].includes(saved) ? saved : "chat";
    } catch {
      return "chat";
    }
  })();
  const pane = (n) => panel.querySelector(`[data-subpane="${n}"], [data-pane="${n}"]`);
  let statusEl = null;
  const toast = (text, err = false, ok = false) => {
    for (const el of panel.querySelectorAll(".rb-status")) {
      el.textContent = text || "";
      el.classList.toggle("err", !!err);
      el.classList.toggle("ok", !err && !!ok);
    }
    statusEl = text;
    clearTimeout(toast.t);
    if (text) toast.t = setTimeout(() => statusEl === text && toast(""), err ? 9000 : 5000);
  };

  const compInfo = async () => {
    const c = await runTool("get_composition", {});
    if (!c?.compositionName) throw new Error("Open a composition first.");
    return { id: c.compositionName, width: c.width, height: c.height, fps: c.fps, durationInFrames: c.durationInFrames, frame: c.currentFrame ?? 0 };
  };
  const parseLoc = (stack) => {
    const m = decodeURIComponent(String(stack || "")).match(/(src\/[^\s:()]+\.(?:tsx|ts|jsx|js)):(\d+)(?::(\d+))?/);
    return m ? { file: m[1], line: +m[2], col: m[3] ? +m[3] : undefined } : null;
  };
  const target = async () => {
    // Studio source-maps the selection's stack asynchronously: right after a
    // (re)selection it can still be the raw bundle.js stack for a moment.
    let s = null;
    let loc = null;
    for (let i = 0; i < 20 && !loc; i++) {
      if (i) await new Promise((r) => setTimeout(r, 100));
      s = await runTool("get_selection", {});
      if (!s?.selectedSequence) return null;
      // currentSelection is Studio's resolved "<name> in src/…:line" once it has the source map.
      loc = parseLoc(s.selectedSequence.stack) || parseLoc(s.currentSelection);
    }
    const q = s.selectedSequence;
    if (!loc) return null;
    return {
      ...loc,
      name: q.name && !q.name.startsWith("<") ? q.name : undefined,
      label: q.name || "layer",
      startFrame: q.startFrame,
      endFrame: q.endFrame,
      playhead: s.currentFrame ?? 0,
      sequenceId: q.sequenceId,
    };
  };

  /** After an insert, wait for Studio to hot-reload, then select the new layer. */
  const selectByName = async (name) => {
    // The first insert in a project adds new files, so the rebuild can take a while.
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 400));
      const seqs = await runTool("get_sequences", {}).catch(() => null);
      const hit = seqs?.sequences?.find((x) => x.name === name);
      if (hit) {
        await runTool("select_sequence", { sequenceId: hit.sequenceId }).catch(() => null);
        return true;
      }
    }
    return false;
  };

  const doInsert = async (kind, value, extra = {}) => {
    try {
      const c = await compInfo();
      toast(`Adding ${kind}…`);
      const r = await op("insert", { kind, value, comp: c, playhead: extra.playhead ?? c.frame, ...extra });
      toast(`Added “${r.name}” at frame ${extra.playhead ?? c.frame}`, false, true);
      if (r.restart) {
        toast(`Added “${r.name}”. Installed what it needs; restarting Studio to load it…`);
        await runTool("restart_studio", {}).catch(() => null);
        return;
      }
      if (await selectByName(r.name)) {
        if (kind === "text" || kind === "sticker") setTab("animate");
        else if (kind === "media" && /\.(mp4|mov|webm|m4v|mkv|mp3|wav|m4a|aac|ogg|flac|aiff)$/i.test(value)) setTab("clip");
      }
    } catch (e) {
      toast(e.message, true);
    }
  };

  const upload = async (file) => {
    toast(`Uploading ${file.name}…`);
    const r = await fetch(`${HUB}/bridge/upload?name=${encodeURIComponent(file.name)}`, { method: "POST", body: file });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "Upload failed");
    return j.path;
  };

  // ── Insert tab
  const EMOJI = "🔥 🚀 ⚡️ ✨ 💯 🎉 👀 ❤️ 👏 ✅ ⭐️ 🏆 💥 🎯 📈 🙌 😎 🤯 🫡 💡 🛠️ 🧠 📣 🔔".split(" ");
  const renderInsert = async () => {
    const el = pane("insert");
    el.innerHTML = `
      <div><div class="rb-h">Text</div><div class="rb-row"><input class="rb-field" data-f="text" placeholder="Your text"><button class="rb-b pri" data-act="text">Add</button></div></div>
      <div><div class="rb-h">Stickers</div><div class="rb-grid">${EMOJI.map((e) => `<button class="rb-emoji" data-act="sticker" data-v="${e}">${e}</button>`).join("")}</div></div>
      <div><div class="rb-h">Shapes</div><div class="rb-row">${["rect", "circle", "pill", "line"].map((k) => `<button class="rb-b" data-act="shape" data-v="${k}">${k[0].toUpperCase() + k.slice(1)}</button>`).join("")}</div></div>
      <div><div class="rb-h">Media<span class="sp"></span><button class="rb-b" data-act="pick">Upload…</button></div>
        <div class="rb-assets"><div class="rb-hint">Loading…</div></div>
        <div class="rb-hint" style="margin-top:6px">Tip: drop files anywhere on Studio. Everything lands at the playhead.</div></div>
      <div class="rb-status"></div>`;
    try {
      const assets = await op("assets", {});
      el.querySelector(".rb-assets").innerHTML = assets.length
        ? assets.map((a) => `<button class="rb-asset" data-act="media" data-v="${esc(a.path)}"><span class="k">${a.kind}</span><span class="n">${esc(a.path)}</span></button>`).join("")
        : `<div class="rb-hint">No images, video or audio in public/ yet.</div>`;
    } catch (e) {
      el.querySelector(".rb-assets").innerHTML = `<div class="rb-hint">${esc(e.message)}</div>`;
    }
  };

  // ── Animate tab
  const IN = [["fade", "Fade"], ["pop", "Pop"], ["slide-up", "Slide up"], ["slide-down", "Slide down"], ["slide-left", "Slide left"], ["slide-right", "Slide right"], ["zoom", "Zoom in"], ["drop", "Drop"], ["spin", "Spin"]];
  const OUTP = [["fade", "Fade"], ["pop", "Pop"], ["slide-up", "Slide down"], ["slide-down", "Slide up"], ["slide-left", "Slide right"], ["slide-right", "Slide left"], ["zoom", "Zoom out"], ["drop", "Fly up"], ["spin", "Spin"]];
  const LOOP = [["pulse", "Pulse"], ["float", "Float"], ["wiggle", "Wiggle"], ["flash", "Flash"], ["spin", "Spin"]];
  let anchor = "clip";
  let dur = 15;
  let selInfo = null;
  let selKey = "";
  const selBox = (t, info) =>
    !t
      ? `<div class="rb-sel rb-hint">Click a layer on the canvas (or a timeline row) to select it.</div>`
      : `<div class="rb-sel"><b>${esc(t.label)}</b> · frames ${t.startFrame}–${t.endFrame}<div class="loc">${esc(info?.location || `${t.file}:${t.line}`)}${(() => {
          const anim = Object.entries(info?.tracks || {}).filter(([, v]) => v !== "static");
          return anim.length ? " · " + anim.map(([k, v]) => `${k}: ${v}`).join(", ") : "";
        })()}</div>${info?.error ? `<div class="rb-err">${esc(info.error)}</div>` : ""}</div>`;

  const renderAnimate = (t, info) => {
    const el = pane("animate");
    const btns = (list, kind) => list.map(([id, l]) => `<button class="rb-b" data-act="preset" data-kind="${kind}" data-v="${id}" ${t ? "" : "disabled"}>${l}</button>`).join("");
    el.innerHTML = `
      ${selBox(t, info)}
      ${info?.text != null ? `<div><div class="rb-h">Text</div><div class="rb-row"><input class="rb-field" data-f="edittext" value="${esc(info.text)}"><button class="rb-b pri" data-act="settext">Update</button></div></div>` : ""}
      <div><div class="rb-h">Timing</div><div class="rb-kv">
        <span>Anchor</span><span class="rb-row"><button class="rb-b ${anchor === "clip" ? "on" : ""}" data-act="anchor" data-v="clip">Clip edges</button><button class="rb-b ${anchor === "playhead" ? "on" : ""}" data-act="anchor" data-v="playhead">Playhead</button></span>
        <span>Length</span><span class="rb-row"><input type="range" min="4" max="60" value="${dur}" data-f="dur" style="flex:1"><span data-f="durl">${dur}f</span></span>
      </div></div>
      <div><div class="rb-h">In</div><div class="rb-row">${btns(IN, "in")}</div></div>
      <div><div class="rb-h">Out</div><div class="rb-row">${btns(OUTP, "out")}</div></div>
      <div><div class="rb-h">Loop</div><div class="rb-row">${btns(LOOP, "loop")}</div></div>
      <div class="rb-row"><button class="rb-b" data-act="preset" data-kind="clear" ${t ? "" : "disabled"}>Remove keyframes (hold current look)</button></div>
      <div class="rb-hint">In starts at the clip's start (or the playhead) and Out ends at its end; Loop runs after the layer settles. Every preset is plain keyframes you can drag in the timeline, and ⌘Z undoes.</div>
      <div class="rb-status"></div>`;
    toast(statusEl);
  };

  // ── Clip tab
  const renderClip = (t, info) => {
    const el = pane("clip");
    const m = info?.media;
    el.innerHTML = `
      ${selBox(t, info)}
      ${
        !m
          ? `<div class="rb-hint">Select a video or audio clip (add one from Insert › Media, or drop a file on Studio).</div>`
          : `<div><div class="rb-h">Speed</div><div class="rb-row">${[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => `<button class="rb-b ${m.playbackRate === r ? "on" : ""}" data-act="speed" data-v="${r}">${r}×</button>`).join("")}</div></div>
      <div><div class="rb-h">Audio</div><div class="rb-kv">
        <span>Volume</span><span class="rb-row"><input type="range" min="0" max="2" step="0.05" value="${m.volume}" data-f="vol" style="flex:1"><span data-f="voll">${Math.round(m.volume * 100)}%</span></span>
        <span>Fade in</span><span class="rb-row"><input class="rb-field" type="number" min="0" value="${m.fadeIn}" data-f="fi"> frames</span>
        <span>Fade out</span><span class="rb-row"><input class="rb-field" type="number" min="0" value="${m.fadeOut}" data-f="fo"> frames</span>
        <span>Mute</span><span><input type="checkbox" data-f="mute" ${m.muted ? "checked" : ""}></span>
      </div><div class="rb-row" style="margin-top:8px"><button class="rb-b pri" data-act="applyclip">Apply</button></div></div>
      <div><div class="rb-h">Captions</div><button class="rb-b" data-act="captions">Auto-captions for this clip</button>
        <div class="rb-hint" style="margin-top:6px">Transcribes in the browser (Studio's Whisper, first run downloads the model), then adds word-by-word captions on the overlay track, aligned to this clip.</div></div>
      <div class="rb-hint">Trim, move and split (⌘⇧D) the clip in the timeline.</div>`
      }
      <div class="rb-status"></div>`;
    toast(statusEl);
  };

  const refreshSel = async (force = false) => {
    if (!open || tab !== "edit" || !["animate", "clip"].includes(editSub)) return;
    const t = await target().catch(() => null);
    const key = t ? `${t.file}:${t.line}:${t.name}:${t.startFrame}:${t.endFrame}` : "";
    if (!force && key === selKey) return;
    selKey = key;
    selInfo = t ? await op("inspect", t).catch((e) => ({ error: e.message })) : null;
    if (editSub === "animate") renderAnimate(t, selInfo);
    else renderClip(t, selInfo);
  };

  const setEditSub = (sub) => {
    editSub = sub;
    try {
      localStorage.setItem("rb-edit-sub", sub);
    } catch {}
    for (const b of panel.querySelectorAll(".rb-subtab")) b.classList.toggle("on", b.dataset.sub === sub);
    for (const p of panel.querySelectorAll(".rb-subpane")) p.style.display = p.dataset.subpane === sub ? "flex" : "none";
    if (sub === "text") renderText();
    else {
      selKey = "__";
      refreshSel(true);
    }
  };

  const setTab = (t) => {
    // Aliases so callers asking for "text", "animate", or "clip" land on the right Edit sub-pane.
    if (["text", "animate", "clip"].includes(t)) {
      editSub = t;
      t = "edit";
    }
    tab = t;
    try {
      localStorage.setItem("rb-tab", t);
    } catch {}
    for (const b of panel.querySelectorAll(".rb-tab")) b.classList.toggle("on", b.dataset.tab === t);
    for (const p of panel.querySelectorAll(".rb-pane")) p.classList.toggle("on", p.dataset.pane === t);
    if (t === "insert") renderInsert();
    if (t === "edit") setEditSub(editSub);
    if (t === "chat") setTimeout(() => input.focus(), 0);
    if (t === "proof") runProof();
    if (t === "music") renderMusic();
    if (typeof renderToolbar === "function") renderToolbar();
  };

  // Auto-captions. Installing Studio's Whisper package reloads the page, so the
  // job is kept in localStorage and resumed after the reload.
  const PENDING = "rb-captions-pending";
  const savePending = (job) => {
    try {
      job ? localStorage.setItem(PENDING, JSON.stringify(job)) : localStorage.removeItem(PENDING);
    } catch {}
  };
  let captionsRunning = false;
  const runCaptions = async (job) => {
    if (captionsRunning) return toast("Captions are already being made for a clip.");
    captionsRunning = true;
    savePending(job);
    try {
      const has = await op("captionsTarget", job.target).catch(() => null);
      if (!has?.exists) {
        toast("Starting transcription…");
        let r;
        try {
          r = await runTool("transcribe_asset", { assetPath: job.path, outputPath: job.output });
        } catch (err) {
          // Installed but not in Studio's bundle yet (installed while Studio ran): restart once.
          if (/whisper|factory|module/i.test(err.message) && !job.restarted) {
            savePending({ ...job, restarted: true });
            captionsRunning = false;
            toast("Restarting Studio to load Whisper…");
            await runTool("restart_studio", {}).catch(() => null);
            return;
          }
          throw err;
        }
        if (r && r.success === false && r.installPackage) {
          // One-time install. Studio's bundle only picks up new packages after a
          // restart, so restart it; the saved job resumes after the page reloads.
          toast(`Installing ${r.installPackage.packageName} (one time; Studio restarts and carries on)…`);
          await runTool("install_package", { packageName: r.installPackage.packageName });
          captionsRunning = false;
          await runTool("restart_studio", {}).catch(() => null);
          return;
        }
        if (r && r.success === false) throw new Error(r.error || "Transcription didn't start");
        toast("Transcribing in the browser (progress in Studio's Jobs panel)…");
        const w = await op("waitFile", { path: job.output, timeoutMs: 600000 });
        if (!w.ok) throw new Error("Transcription didn't finish in time. It may still be running in the Jobs panel.");
      }
      savePending(null);
      await doInsert("captions", job.output, {
        playhead: job.from,
        durationInFrames: job.durationInFrames,
        offsetMs: Math.round((job.trimBefore / job.fps) * 1000),
      });
    } catch (e) {
      savePending(null);
      toast(e.message, true);
    } finally {
      captionsRunning = false;
    }
  };
  const captions = async () => {
    try {
      const t = await target();
      if (!t) throw new Error("Select a clip first.");
      const c = await compInfo();
      const src = await op("captionsTarget", t);
      await runCaptions({ target: t, path: src.path, output: src.output, from: src.from, durationInFrames: src.durationInFrames, trimBefore: src.trimBefore, fps: c.fps });
    } catch (e) {
      toast(e.message, true);
    }
  };
  const resumeCaptions = async () => {
    let job = null;
    try {
      job = JSON.parse(localStorage.getItem(PENDING) || "null");
    } catch {}
    if (!job || captionsRunning) return;
    for (let i = 0; i < 40 && !B.tools.has("transcribe_asset"); i++) await new Promise((r) => setTimeout(r, 500));
    if (!open) toggle(true);
    setTab("clip");
    runCaptions(job);
  };

  panel.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const act = b.dataset.act;
    const v = b.dataset.v;
    const f = (n) => panel.querySelector(`[data-f="${n}"]`);
    if (act === "text") return doInsert("text", f("text").value.trim() || "Your text");
    if (act === "sticker") return doInsert("sticker", v);
    if (act === "shape") return doInsert("shape", v);
    if (act === "media") return doInsert("media", v);
    if (act === "pick") {
      const i = document.createElement("input");
      i.type = "file";
      i.multiple = true;
      i.accept = "image/*,video/*,audio/*";
      i.onchange = async () => {
        for (const file of i.files) {
          try {
            await doInsert("media", await upload(file));
          } catch (err) {
            toast(err.message, true);
          }
        }
        if (tab === "insert") renderInsert();
      };
      return i.click();
    }
    if (act === "anchor") {
      anchor = v;
      return refreshSel(true);
    }
    if (act === "captions") return captions();
    const t = await target().catch(() => null);
    if (!t) return toast("Select a layer first.", true);
    try {
      if (act === "preset") {
        toast("Applying…");
        const r = await op("preset", { ...t, kind: b.dataset.kind, preset: v, duration: dur, anchor, playhead: t.playhead });
        toast(r.changed ? `${b.textContent.trim()} applied (${(r.props || []).join(", ")})` : "Nothing to change", false, true);
      } else if (act === "settext") {
        await op("setText", { ...t, text: f("edittext").value });
        toast("Text updated", false, true);
      } else if (act === "speed" || act === "applyclip") {
        const args = { ...t };
        if (act === "speed") args.playbackRate = Number(v);
        else {
          args.volume = Number(f("vol").value);
          args.fadeIn = Number(f("fi").value);
          args.fadeOut = Number(f("fo").value);
          args.muted = f("mute").checked;
        }
        await op("setClip", args);
        toast("Clip updated", false, true);
      }
      setTimeout(() => refreshSel(true), 900);
    } catch (err) {
      toast(err.message, true);
    }
  });
  panel.addEventListener("input", (e) => {
    const n = e.target.dataset?.f;
    if (n === "dur") {
      dur = Number(e.target.value);
      panel.querySelector('[data-f="durl"]').textContent = `${dur}f`;
    }
    if (n === "vol") panel.querySelector('[data-f="voll"]').textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.dataset?.f === "text") doInsert("text", e.target.value.trim() || "Your text");
    if (e.key === "Enter" && e.target.dataset?.f === "edittext") panel.querySelector('[data-act="settext"]')?.click();
  });
  for (const b of panel.querySelectorAll(".rb-tab")) b.addEventListener("click", () => setTab(b.dataset.tab));
  for (const b of panel.querySelectorAll(".rb-subtab")) b.addEventListener("click", () => setEditSub(b.dataset.sub));


  // ── Double-click text on the canvas to edit it in place (never opens a code editor).
  // Finds the text run under the pointer in the rendered composition, overlays
  // an editor in the same type, and writes the change to the source (the hub
  // finds it in the selected layer, then its file, then all of src/).
  const canvasRoot = () => STUDIO.canvasRoot();
  const textAt = (x, y) => {
    const root = canvasRoot();
    if (!root) return null;
    const b = root.getBoundingClientRect();
    if (x < b.left || x > b.right || y < b.top || y > b.bottom) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let hit = null;
    for (let n; (n = walker.nextNode()); ) {
      if (!n.data.trim()) continue;
      const el = n.parentElement;
      if (!el || getComputedStyle(el).visibility === "hidden") continue;
      const r = document.createRange();
      r.selectNodeContents(n);
      for (const rect of r.getClientRects()) {
        if (x >= rect.left - 2 && x <= rect.right + 2 && y >= rect.top - 2 && y <= rect.bottom + 2) hit = { node: n, rect: r.getBoundingClientRect() };
      }
    }
    return hit;
  };
  let editing = null;
  // Word-by-word animation renders each word as its own element (<Rise>Your</Rise>
  // <Rise>iPhone</Rise>…). Editing edits the whole block the word belongs to:
  // climb from the word through inline wrappers and row-flex word lists.
  const isInline = (el) => /^inline/.test(getComputedStyle(el).display);
  const isRowItem = (el) => {
    const p = el.parentElement;
    if (!p) return false;
    const ps = getComputedStyle(p);
    return /flex/.test(ps.display) && !/column/.test(ps.flexDirection) && el.textContent.trim().split(/\s+/).length <= 3;
  };
  const blockFor = (node) => {
    const root = canvasRoot();
    let el = node.parentElement;
    for (let i = 0; i < 8 && el && el.parentElement && el.parentElement !== root && root.contains(el.parentElement); i++) {
      if (!(isInline(el) || isRowItem(el))) break;
      el = el.parentElement;
    }
    return el;
  };
  /** The block's text as the viewer reads it: words, with \n for <br> and stacked blocks. */
  const blockText = (block) => {
    const out = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) out.push(c.data);
        else if (c.nodeType === 1) {
          if (c.tagName === "BR") {
            out.push("\n");
            continue;
          }
          const cs = getComputedStyle(c);
          if (cs.display === "none") continue;
          const stacked = !isInline(c) && !isRowItem(c);
          out.push(stacked ? "\n" : isRowItem(c) ? " " : "");
          walk(c);
          out.push(stacked ? "\n" : isRowItem(c) ? " " : "");
        }
      }
    };
    walk(block);
    return out
      .join("")
      .split("\n")
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n");
  };

  const startBoxEdit = async (block, initial = null, autoSave = false) => {
    if (editing) return;
    const original = blockText(block);
    if (!original) return;
    const r = block.getBoundingClientRect();

    // Outline what's being edited, on the canvas.
    const outline = document.createElement("div");
    Object.assign(outline.style, {
      position: "fixed", zIndex: 2147483001, pointerEvents: "none", borderRadius: "6px",
      left: `${r.left - 6}px`, top: `${r.top - 6}px`, width: `${r.width + 12}px`, height: `${r.height + 12}px`,
      outline: "2px solid #ff6154", boxShadow: "0 0 0 9999px rgba(0,0,0,.35)",
    });

    // A readable editor next to it: the whole block, line breaks included.
    const box = document.createElement("div");
    box.className = "rb-textedit";
    const lines = original.split("\n").length;
    box.innerHTML = `
      <div class="rb-te-head"><b>Edit text</b><span>${lines > 1 ? `${lines} lines · ` : ""}${original.split(/\s+/).length} words</span></div>
      <textarea spellcheck="true" lang="en-US"></textarea>
      <div class="rb-te-foot"><span>⏎ save · ⇧⏎ new line · esc cancel</span>
        <button class="rb-b" data-te="cancel">Cancel</button><button class="rb-b pri" data-te="save">Save</button></div>`;
    const ta = box.querySelector("textarea");
    ta.value = initial ?? original;
    document.body.append(outline, box);
    const fit = () => {
      ta.style.height = "auto";
      ta.style.height = `${Math.min(innerHeight * 0.4, ta.scrollHeight + 2)}px`;
      // Below the text if it fits, otherwise above; always inside the window.
      const w = Math.min(560, innerWidth - 24);
      const h = box.offsetHeight;
      let top = r.bottom + 14;
      if (top + h > innerHeight - 12) top = Math.max(12, r.top - h - 14);
      const left = Math.max(12, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 12));
      Object.assign(box.style, { width: `${w}px`, left: `${left}px`, top: `${top}px` });
    };
    fit();
    ta.addEventListener("input", fit);
    ta.focus();
    ta.select();

    const t = await target().catch(() => null);
    const compStack = (await runTool("get_composition", {}).catch(() => null))?.stack;
    editing = { box, outline };
    let done = false;
    let saving = false;
    const picks = {};
    const close = () => {
      done = true;
      box.remove();
      outline.remove();
      document.removeEventListener("pointerdown", outside, true);
      editing = null;
    };
    const clean = (s) => s.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
    const finish = async (save) => {
      if (done || saving) return;
      const next = ta.value;
      if (!save || clean(next) === clean(original)) return close();
      saving = true;
      try {
        const res = await op("editText", { ...(t || {}), oldText: original, newText: next, compStack, picks });
        if (res.needsChoice) {
          // Same words in more than one place: ask, don't guess.
          const c = res.needsChoice;
          let pickEl = box.querySelector(".rb-te-pick");
          if (!pickEl) {
            pickEl = document.createElement("div");
            pickEl.className = "rb-te-pick";
            box.insertBefore(pickEl, box.querySelector(".rb-te-foot"));
          }
          pickEl.innerHTML = `<div class="rb-te-q">“${esc(c.text)}” is in ${c.candidates.length} places. Which one is this?</div>${c.candidates
            .map((x) => `<button class="rb-te-cand" data-pick="${esc(`${x.file}:${x.start}`)}"><b>${esc(x.file)}:${x.line}</b><span>${esc(x.preview)}</span></button>`)
            .join("")}`;
          pickEl.onclick = (e) => {
            const b = e.target.closest("[data-pick]");
            if (!b) return;
            picks[c.key] = b.dataset.pick;
            pickEl.remove();
            finish(true);
          };
          saving = false;
          return;
        }
        close();
        toast(res.changed ? `Text updated in ${res.file} (↶ undoes)` : "No change", false, true);
      } catch (err) {
        close();
        if (!open) toggle(true);
        toast(err.message, true);
      }
      saving = false;
    };
    // Keep Studio's shortcuts (space = play, Backspace = delete layer…) out.
    for (const ev of ["keydown", "keyup", "keypress"]) box.addEventListener(ev, (e) => e.stopPropagation());
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    });
    box.addEventListener("click", (e) => {
      const a = e.target.closest("[data-te]")?.dataset.te;
      if (a) finish(a === "save");
    });
    // Coming from on-canvas editing with an ambiguous match: go straight to "which one?".
    if (autoSave) finish(true);
    // Clicking elsewhere keeps what you typed.
    const outside = (e) => {
      if (!box.contains(e.target) && !box.querySelector(".rb-te-pick")) finish(true);
    };
    setTimeout(() => document.addEventListener("pointerdown", outside, true), 0);
  };
  // ── Edit text right on the canvas (default) ──
  // Studio's renderer owns the preview DOM, so the text isn't edited in place:
  // an exact copy of the block (same parent, so same font, size, color, scale
  // and per-word styling) is laid over it and made editable, and the original
  // is hidden until the saved change hot-reloads. What you type is what renders.
  // The mode is a hub-wide setting (launcher → Settings, or the Insert tab).
  const textMode = () => hubSettings?.textMode || "canvas";
  const setTextMode = (m) => setHubSetting({ textMode: m });

  /** Child-index path from `root` down to `node`, to find the same node in a clone. */
  const pathTo = (root, node) => {
    const path = [];
    for (let n = node; n && n !== root; n = n.parentNode) path.unshift([...n.parentNode.childNodes].indexOf(n));
    return path;
  };
  const nodeAt = (root, path) => path.reduce((n, i) => n?.childNodes[i], root);
  /** Character offset under (x, y) within a text node, by measuring its characters. */
  const charOffsetAt = (node, x, y) => {
    const r = document.createRange();
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < node.data.length; i++) {
      r.setStart(node, i);
      r.setEnd(node, i + 1);
      const b = r.getBoundingClientRect();
      if (!b.width && !b.height) continue;
      const d = Math.hypot(Math.max(b.left - x, 0, x - b.right), Math.max(b.top - y, 0, y - b.bottom));
      if (d < bestD) (bestD = d), (best = x > b.left + b.width / 2 ? i + 1 : i);
    }
    return best;
  };

  const startCanvasEdit = async (block, x, y, hitNode) => {
    if (editing) return;
    const original = blockText(block);
    if (!original) return;
    // Where the double-click landed, measured on the original before it's hidden.
    const clickPath = hitNode && block.contains(hitNode) ? pathTo(block, hitNode) : null;
    const clickOffset = clickPath ? charOffsetAt(hitNode, x, y) : 0;
    const parent = block.parentElement;
    const cs = getComputedStyle(block);
    const copy = block.cloneNode(true);
    copy.removeAttribute("id");
    // Same box, same spot: absolutely placed where the original sits in its offset parent.
    const inFlow = cs.position === "static" || cs.position === "relative" || cs.position === "sticky";
    if (inFlow) {
      Object.assign(copy.style, {
        position: "absolute",
        left: `${block.offsetLeft}px`,
        top: `${block.offsetTop}px`,
        width: `${block.offsetWidth}px`,
        minHeight: `${block.offsetHeight}px`,
        margin: "0",
        boxSizing: cs.boxSizing,
      });
    }
    Object.assign(copy.style, {
      zIndex: "2147483000",
      outline: "2px dashed rgba(255,97,84,.9)",
      outlineOffset: "6px",
      caretColor: "#ff6154",
      cursor: "text",
      whiteSpace: cs.whiteSpace === "normal" ? "pre-wrap" : cs.whiteSpace,
      pointerEvents: "auto",
      userSelect: "text",
      webkitUserSelect: "text",
    });
    // Words mid-animation stay as they look now; make every word fully editable.
    for (const el of copy.querySelectorAll("*")) {
      el.style.pointerEvents = "auto";
      el.style.userSelect = "text";
    }
    copy.contentEditable = "plaintext-only";
    copy.spellcheck = true;
    copy.lang = "en-US";
    copy.classList.add("rb-canvas-edit");
    parent.insertBefore(copy, block.nextSibling);
    const prevVisibility = block.style.visibility;
    block.style.visibility = "hidden";

    // Nudge: if the copy landed off by a few px (offset-parent quirks), line it up with the original.
    const a = block.getBoundingClientRect();
    const b = copy.getBoundingClientRect();
    const scale = a.width && block.offsetWidth ? a.width / block.offsetWidth : 1;
    if (inFlow && (Math.abs(a.left - b.left) > 1 || Math.abs(a.top - b.top) > 1)) {
      copy.style.left = `${block.offsetLeft + (a.left - b.left) / scale}px`;
      copy.style.top = `${block.offsetTop + (a.top - b.top) / scale}px`;
    }

    const hint = document.createElement("div");
    hint.className = "rb-canvas-hint";
    hint.innerHTML = `⏎ save · ⇧⏎ new line · esc cancel <button data-h="box">Edit in a box</button>`;
    const placeHint = () => {
      const r = copy.getBoundingClientRect();
      Object.assign(hint.style, { left: `${Math.max(8, r.left)}px`, top: `${r.top > 44 ? r.top - 36 : r.bottom + 10}px` });
    };
    document.body.append(hint);
    placeHint();

    copy.focus();
    // Double-click selects the word under the pointer, like any text field. The
    // copy has the same structure, so the same path finds the same text node.
    const sel = window.getSelection();
    const node = clickPath ? nodeAt(copy, clickPath) : null;
    if (node && node.nodeType === 3) {
      const rng = document.createRange();
      const t = node.textContent || "";
      let s0 = Math.min(clickOffset, t.length);
      let e0 = s0;
      while (s0 > 0 && /\S/.test(t[s0 - 1])) s0--;
      while (e0 < t.length && /\S/.test(t[e0])) e0++;
      rng.setStart(node, s0);
      rng.setEnd(node, e0);
      sel.removeAllRanges();
      sel.addRange(rng);
    }

    const t = await target().catch(() => null);
    const compStack = (await runTool("get_composition", {}).catch(() => null))?.stack;
    editing = { copy };
    let done = false;
    const clean = (s2) => s2.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
    const restore = () => {
      copy.remove();
      hint.remove();
      block.style.visibility = prevVisibility;
      editing = null;
    };
    const cleanup = () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", cancelOnResize);
    };
    const finish = async (save) => {
      if (done) return;
      done = true;
      cleanup();
      const next = blockText(copy);
      if (!save || clean(next) === clean(original)) return restore();
      copy.contentEditable = "false";
      copy.style.outline = "2px solid rgba(255,97,84,.5)";
      hint.textContent = "Saving…";
      try {
        const res = await op("editText", { ...(t || {}), oldText: original, newText: next, compStack });
        if (res.needsChoice) {
          restore();
          return startBoxEdit(block, next, true); // pick which one in the box
        }
        toast(res.changed ? `Text updated in ${res.file} (↶ undoes)` : "No change", false, true);
        // Keep showing the new words until Studio re-renders the original with them.
        const want = clean(next);
        const t0 = Date.now();
        const wait = () => {
          if (!block.isConnected || clean(blockText(block)) === want || Date.now() - t0 > 4000) restore();
          else setTimeout(wait, 120);
        };
        wait();
      } catch (err) {
        restore();
        if (!open) toggle(true);
        toast(err.message, true);
      }
    };
    // Keep Studio's shortcuts and canvas gestures (select, drag) out while typing.
    for (const ev of ["keydown", "keyup", "keypress"]) copy.addEventListener(ev, (e) => e.stopPropagation());
    for (const ev of ["pointerdown", "mousedown", "click", "dblclick", "pointerup", "mouseup"]) copy.addEventListener(ev, (e) => e.stopPropagation());
    copy.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    });
    // Paste as plain text only.
    copy.addEventListener("paste", (e) => {
      e.preventDefault();
      document.execCommand("insertText", false, (e.clipboardData?.getData("text/plain") || "").replace(/\r/g, ""));
    });
    hint.addEventListener("pointerdown", (e) => e.stopPropagation(), true);
    hint.addEventListener("click", (e) => {
      if (e.target.closest("[data-h=box]")) {
        setTextMode("box");
        const typed = blockText(copy);
        done = true;
        cleanup();
        restore();
        startBoxEdit(block, typed);
        toast("Text opens in a box from now on. Switch back in the Insert tab.", false, true);
      }
    });
    // Clicking anywhere else keeps what you typed.
    const outside = (e) => {
      if (!copy.contains(e.target) && !hint.contains(e.target)) finish(true);
    };
    const cancelOnResize = () => finish(true);
    setTimeout(() => {
      document.addEventListener("pointerdown", outside, true);
      window.addEventListener("resize", cancelOnResize);
    }, 0);
  };

  const startInlineEdit = (hit, x, y) => {
    const block = blockFor(hit.node);
    if (!block) return;
    return textMode() === "box" ? startBoxEdit(block) : startCanvasEdit(block, x, y, hit.node);
  };

  // Studio counts clicks itself: the 2nd click of a pair (event.detail === 2)
  // is its "double-click", which opens the code editor. Catch that click (and
  // the browser's dblclick after it) before Studio does when it lands on text.
  const onSecondClick = (e) => {
    if (e.button !== 0 || e.detail < 2 || e.target.closest?.(".rb-panel, .rb-fab, .rb-inline, .rb-textedit, .rb-canvas-edit, .rb-canvas-hint")) return;
    const hit = textAt(e.clientX, e.clientY);
    if (!hit) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === "click" && e.detail === 2) setTimeout(() => startInlineEdit(hit, e.clientX, e.clientY), 30);
  };
  window.addEventListener("click", onSecondClick, true);
  window.addEventListener("dblclick", onSecondClick, true);


  // ── "Choose folder…" next to the render dialog's Output name field.
  // Opens the macOS folder picker (via the hub) and keeps the file name.
  const setReactInput = (input, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const decorateOutputFields = () => {
    const found = STUDIO.outputNameLabels();
    for (let i = 0; i < found.snapshotLength; i++) {
      const label = found.snapshotItem(i);
      let row = label.parentElement;
      for (let j = 0; j < 4 && row && !row.querySelector("input"); j++) row = row.parentElement;
      const input = row?.querySelector("input");
      if (!input) continue;
      if (input.dataset.rbFolder) {
        syncValidation(row, input);
        continue;
      }
      input.dataset.rbFolder = "1";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Choose folder…";
      btn.title = "Pick the folder to save the render in";
      Object.assign(btn.style, {
        marginLeft: "8px",
        padding: "0 12px",
        height: `${Math.max(28, input.getBoundingClientRect().height)}px`,
        flexShrink: "0",
        borderRadius: "6px",
        border: "1px solid #3a3f47",
        background: "#2f363d",
        color: "#e6e6e6",
        font: "500 13px -apple-system, BlinkMacSystemFont, Inter, sans-serif",
        cursor: "pointer",
        whiteSpace: "nowrap",
      });
      btn.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const current = input.value || "out/video.mp4";
        const name = current.split("/").pop();
        btn.disabled = true;
        btn.textContent = "Choosing…";
        try {
          const r = await op("pickFolder", { current });
          if (!r.canceled) {
            setReactInput(input, r.dir ? `${r.dir}/${name}` : name);
            requestAnimationFrame(() => {
              input._rbFit?.();
              input.scrollLeft = input.scrollWidth; // if it still doesn't fit, show the file name
            });
          }
        } catch (err) {
          alertInline(btn, err.message);
        } finally {
          btn.disabled = false;
          btn.textContent = "Choose folder…";
        }
      });
      // Keep the field and button on one line.
      const host = input.parentElement;
      if (host && getComputedStyle(host).display !== "flex") Object.assign(host.style, { display: "flex", alignItems: "center" });
      input.insertAdjacentElement("afterend", btn);
      // Grow the field to fit its path, up to the room left in the row.
      const minW = input.getBoundingClientRect().width;
      const measure = document.createElement("canvas").getContext("2d");
      const fit = () => {
        const cs = getComputedStyle(input);
        measure.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        const want = measure.measureText(input.value).width + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + 6;
        const rowR = row.getBoundingClientRect();
        const labelR = label.getBoundingClientRect();
        const max = rowR.right - labelR.right - 32 - btn.getBoundingClientRect().width - 8;
        const w = Math.max(minW, Math.min(want, max));
        Object.assign(input.style, { width: `${w}px`, maxWidth: "none", flex: "0 0 auto" });
        if (host) Object.assign(host.style, { width: "auto", maxWidth: "none", flex: "0 0 auto" });
      };
      input.addEventListener("input", fit);
      fit();
      input._rbFit = fit;
      syncValidation(row, input);
    }
  };

  // Studio's output-name warnings/errors ("Exists, will be overwritten", invalid
  // name) are full message blocks under the field. Collapse them to a small
  // triangle beside it; the message is a tooltip, and clicking the triangle
  // runs the message's own action (e.g. open the existing file in Finder).
  const TRIANGLE = "0 0 576 512";
  const syncValidation = (row, input) => {
    const icons = [...row.querySelectorAll(`svg[viewBox="${TRIANGLE}"]`)].filter((svg) => !svg.closest(".rb-valid"));
    let badge = row.querySelector(".rb-valid");
    const msg = icons[0]?.closest("div[style*='max-width: 500px']") || icons[0]?.parentElement?.parentElement;
    if (!msg) {
      badge?.remove();
      return;
    }
    // Hide the block and the spacer Studio puts above it.
    msg.style.display = "none";
    const spacer = msg.previousElementSibling;
    if (spacer && !spacer.textContent && !spacer.querySelector("input")) spacer.style.display = "none";
    const text = msg.textContent.trim();
    const color = icons[0].style.fill || getComputedStyle(icons[0]).fill;
    const action = msg.querySelector("button");
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "rb-valid";
      Object.assign(badge.style, { position: "relative", display: "inline-flex", alignItems: "center", marginRight: "8px", flexShrink: "0", cursor: "default" });
      badge.innerHTML = `<svg viewBox="${TRIANGLE}" width="16" height="16"><path d="${icons[0].querySelector("path").getAttribute("d")}"/></svg><span class="rb-valid-tip"></span>`;
      const tip = badge.querySelector(".rb-valid-tip");
      Object.assign(tip.style, {
        position: "absolute", right: "0", bottom: "calc(100% + 8px)", display: "none", whiteSpace: "nowrap",
        padding: "6px 9px", borderRadius: "6px", background: "#111", border: "1px solid #3a3f47",
        color: "#eee", font: "12px -apple-system, Inter, sans-serif", zIndex: "2147483002", boxShadow: "0 6px 20px rgba(0,0,0,.5)",
      });
      badge.addEventListener("mouseenter", () => (tip.style.display = "block"));
      badge.addEventListener("mouseleave", () => (tip.style.display = "none"));
      badge.addEventListener("click", () => badge._action?.click());
      input.insertAdjacentElement("beforebegin", badge);
    }
    badge.querySelector("path").setAttribute("fill", color);
    badge._action = action || null;
    badge.style.cursor = action ? "pointer" : "default";
    badge.querySelector(".rb-valid-tip").textContent = action ? `${text} · click to show in Finder` : text;
  };

  const alertInline = (anchor, text) => {
    const n = document.createElement("div");
    n.textContent = text;
    Object.assign(n.style, { position: "fixed", zIndex: 2147483002, maxWidth: "320px", padding: "8px 10px", borderRadius: "8px", background: "#3a1d1d", color: "#ffb3b3", font: "12px -apple-system, Inter, sans-serif" });
    const r = anchor.getBoundingClientRect();
    Object.assign(n.style, { left: `${Math.max(8, r.right - 320)}px`, top: `${r.bottom + 6}px` });
    document.body.append(n);
    setTimeout(() => n.remove(), 6000);
  };
  // Only run the Output name check when a dialog/input actually mounts (never during normal playback ticks).
  let decorateTimer = 0;
  new MutationObserver((mutations) => {
    if (decorateTimer) return;
    let relevant = false;
    for (const m of mutations) {
      for (const n of m.addedNodes) {
        if (!(n instanceof HTMLElement) || n.closest(".rb-panel, .rb-mtb, .rb-fab")) continue;
        if (n.tagName === "INPUT" || n.tagName === "DIALOG" || n.getAttribute("role") === "dialog" || n.querySelector?.("input")) {
          relevant = true;
          break;
        }
      }
      if (relevant) break;
    }
    if (!relevant) return;
    decorateTimer = setTimeout(() => {
      decorateTimer = 0;
      decorateOutputFields();
    }, 250);
  }).observe(document.body, { childList: true, subtree: true });

  // ── Drop files anywhere on Studio → public/media → a clip at the playhead.
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    dragDepth++;
    dropZone.style.display = "flex";
  }, true);
  window.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    if (--dragDepth <= 0) {
      dragDepth = 0;
      dropZone.style.display = "none";
    }
  }, true);
  window.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  window.addEventListener("drop", async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth = 0;
    dropZone.style.display = "none";
    if (!open) toggle(true);
    for (const file of e.dataTransfer.files) {
      try {
        await doInsert("media", await upload(file));
      } catch (err) {
        toast(err.message, true);
      }
    }
  }, true);

  // ── Proof: spelling & grammar for on-screen copy (American English) ──
  // The hub finds the text viewers read (JSX text, props, data) and checks it
  // with a local LanguageTool. Fixes are regular checkpoints, so ↶ undoes them.
  const proof = { result: null, busy: false, error: "", at: 0 };
  const proofTab = () => panel.querySelector('.rb-tab[data-tab="proof"]');
  const renderProofBadge = () => {
    const n = proof.result?.issues.length;
    proofTab().innerHTML = `Proof${n === undefined ? "" : n ? `<span class="n">${n}</span>` : `<span class="n ok">✓</span>`}`;
  };
  const snippet = (i) => {
    const a = Math.max(0, i.offset - 50);
    const b = Math.min(i.text.length, i.offset + i.length + 50);
    return `${a > 0 ? "…" : ""}${esc(i.text.slice(a, i.offset))}<mark class="${i.category}">${esc(i.text.slice(i.offset, i.offset + i.length))}</mark>${esc(i.text.slice(i.offset + i.length, b))}${b < i.text.length ? "…" : ""}`;
  };
  const renderProof = () => {
    renderProofBadge();
    const el = pane("proof");
    if (!el) return;
    const r = proof.result;
    const issues = r?.issues ?? [];
    const names = [...new Set(issues.filter((i) => i.category === "spelling" && /^[A-Z][a-z]/.test(i.word)).map((i) => i.word))];
    el.innerHTML = `
      <div><div class="rb-h">Spelling &amp; grammar <span class="sp"></span><button class="rb-b" data-p="run" ${proof.busy ? "disabled" : ""}>${proof.busy ? "Checking…" : "Check again"}</button></div>
        <div class="rb-hint">American English, checked on this Mac. Covers the words viewers read: on-screen text, props and data.</div></div>
      ${proof.error ? `<div class="rb-status err">${esc(proof.error)}</div>` : ""}
      ${!r && !proof.error ? `<div class="rb-hint">${proof.busy ? "Reading the project…" : ""}</div>` : ""}
      ${r ? `<div class="rb-hint" style="color:${issues.length ? "#ddd" : "#3ecf8e"}">${issues.length ? `${issues.length} to look at` : "✓ No spelling or grammar issues"} · ${r.checkedStrings} lines of copy${r.ignoredCount ? ` · ${r.ignoredCount} ignored` : ""}</div>` : ""}
      ${names.length > 1 ? `<div class="rb-row"><button class="rb-b" data-p="names" title="${esc(names.join(", "))}">Add ${names.length} names to the dictionary</button><span class="rb-hint">product and people names</span></div>` : ""}
      ${issues.map((i, k) => `
        <div class="rb-pf" data-k="${k}">
          <div class="ctx">${snippet(i)}</div>
          <div class="msg">${esc(i.message)}</div>
          <div class="rb-row">
            ${i.replacements.slice(0, 3).map((rp, j) => `<button class="rb-sug" data-p="fix" data-j="${j}">${esc(rp || "(remove)")}</button>`).join("")}
            <button class="rb-b" data-p="ignore">Ignore</button>
            ${i.category === "spelling" && !/\s/.test(i.word) ? `<button class="rb-b" data-p="add">Add to dictionary</button>` : ""}
          </div>
          <button class="loc" data-p="open" title="Open in Cursor">${esc(i.file)}:${i.line}</button>
        </div>`).join("")}`;
  };
  let proofSeq = 0;
  const runProof = async (quiet = false) => {
    const seq = ++proofSeq;
    proof.busy = true;
    proof.error = "";
    if (!quiet) renderProof();
    try {
      const r = await op("proof", {});
      if (seq !== proofSeq) return;
      proof.result = r;
      proof.at = Date.now();
    } catch (e) {
      if (seq === proofSeq) proof.error = e.message;
    } finally {
      if (seq === proofSeq) {
        proof.busy = false;
        renderProof();
      }
    }
  };
  panel.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-p]");
    if (!b || !pane("proof").contains(b)) return;
    const act = b.dataset.p;
    if (act === "run") return runProof();
    if (act === "names") {
      const names = [...new Set(proof.result.issues.filter((i) => i.category === "spelling" && /^[A-Z][a-z]/.test(i.word)).map((i) => i.word))];
      await op("proofAddWords", { words: names }).catch((err) => toast(err.message, true));
      toast(`Added ${names.length} names to the dictionary`, false, true);
      return runProof(true);
    }
    const i = proof.result?.issues[Number(b.closest("[data-k]")?.dataset.k)];
    if (!i) return;
    try {
      if (act === "fix") {
        const replacement = i.replacements[Number(b.dataset.j)];
        await op("proofFix", { file: i.file, itemStart: i.itemStart, text: i.text, offset: i.offset, length: i.length, replacement });
        toast(`Fixed “${i.word}” → “${replacement}” (↶ undoes)`, false, true);
      } else if (act === "ignore") {
        await op("proofIgnore", { id: i.id });
      } else if (act === "add") {
        await op("proofAddWords", { words: [i.word] });
        toast(`Added “${i.word}” to the dictionary`, false, true);
      } else if (act === "open") {
        return void op("openInEditor", { file: i.file, line: i.line, col: i.col }).catch((err) => toast(err.message, true));
      }
    } catch (err) {
      toast(err.message, true);
    }
    runProof(true);
  });
  // Re-check after anything changes the project (chat turn, editor op, undo), and
  // now and then while the panel is open (edits made in an editor). One check
  // shortly after connecting fills in the tab's count.
  let proofTimer = 0;
  const proofSoon = (ms = 1500) => {
    clearTimeout(proofTimer);
    proofTimer = setTimeout(() => runProof(tab !== "proof"), ms);
  };
  setTimeout(() => proofSoon(0), 5000);
  setInterval(() => open && !proof.busy && Date.now() - proof.at > 90_000 && runProof(tab !== "proof"), 30_000);

  // Spell-check underlines while typing: Studio's props fields and our own
  // editors, in American English. Code-like fields (paths, ids) are left alone.
  const looksLikeProse = (v) => /[A-Za-z]{2}/.test(v) && (/\s/.test(v) || /^[A-Z][a-z]+$/.test(v)) && !/^[.\/~]|\.(mp4|mov|png|jpe?g|json|tsx?)$|^https?:/i.test(v);
  document.addEventListener(
    "focusin",
    (e) => {
      const t = e.target;
      if (!(t instanceof HTMLElement)) return;
      const field = t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && (t.type === "text" || t.type === "search")) || t.isContentEditable;
      if (!field) return;
      const value = t.value ?? t.textContent ?? "";
      if (t instanceof HTMLTextAreaElement || t.isContentEditable || looksLikeProse(value) || panel.contains(t)) {
        t.spellcheck = true;
        t.lang = "en-US";
      }
    },
    true,
  );

  // ── Text tool: every piece of text on screen right now, edit it in the panel ──
  // Tapping small text on a phone-sized preview is fiddly; this lists it instead.
  const textBlocks = () => {
    const root = canvasRoot();
    if (!root) return [];
    const seen = new Set();
    const out = [];
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode()); ) {
      if (!n.data.trim() || n.parentElement?.closest(".rb-canvas-edit")) continue;
      const b = blockFor(n);
      if (!b || seen.has(b)) continue;
      const r = b.getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(b).visibility === "hidden") continue;
      seen.add(b);
      const text = blockText(b);
      if (text) out.push({ el: b, text });
    }
    // Nested blocks (a card and its title): keep the innermost, so each text appears once.
    return out.filter((x) => !out.some((y) => y !== x && x.el.contains(y.el)));
  };
  // ── Music tab: Compose Track + this project's library (public/music) ──
  // Two ways to brief it: Auto (Claude watches the scenes, reads the on-screen
  // text and the project, and writes the direction, which you can edit), or
  // Describe it (your own prompt). The hub records Lyria RealTime takes, cuts
  // them to the scenes and saves each track as its own file.
  let musicJob = null;
  let musicBrief = null;
  let autoCompose = false;
  const MUSIC_PROMPT = "rb-music-prompt";
  const MUSIC_MODE = "rb-music-mode";
  const musicMode = () => {
    try {
      return localStorage.getItem(MUSIC_MODE) || "auto";
    } catch {
      return "auto";
    }
  };
  const trackUrl = (file, dl) => `${HUB}/bridge/music/${encodeURIComponent(projectId)}/${encodeURIComponent(file.split("/").pop())}${dl ? "?download=1" : ""}`;
  const fmtT = (f, fps) => {
    const s = f / fps;
    return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
  };
  const ROLE_COLOR = { build: "#7aa2ff", drop: "#ff6154", main: "#9a9a9a", breakdown: "#3ddc84", peak: "#ffb020", outro: "#b48cff" };
  const briefHtml = (b, fps) => `
    <div class="rb-trk" data-m="brief-card">
      <div class="rb-row"><input class="rb-field" data-b="title" value="${esc(b.title || "")}" style="flex:1;font-weight:650"><span class="rb-hint">${esc(b.model || "")}</span></div>
      ${b.summary ? `<div class="m">${esc(b.summary)}</div>` : ""}
      ${b.visual ? `<div class="m"><b>Claude saw:</b> ${esc(b.visual)}</div>` : ""}
      <div class="rb-h" style="margin:4px 0 0">Style · ${b.bpm} BPM</div>
      <textarea class="rb-field" data-b="style" style="min-height:64px">${esc(b.style || "")}</textarea>
      ${b.avoid?.length ? `<div class="m">Avoid: ${b.avoid.map(esc).join(" · ")}</div>` : ""}
      <div class="rb-h" style="margin:4px 0 0">Scenes</div>
      ${b.scenes.map((x, i) => `
        <div style="display:grid;gap:4px;padding:6px 0;border-top:1px solid #232323">
          <div class="rb-row" style="gap:6px;align-items:center">
            <b style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(x.name)}</b>
            <span class="rb-hint">${fmtT(x.from, fps)}–${fmtT(x.to, fps)}</span>
            <span style="font-size:10.5px;font-weight:700;color:${ROLE_COLOR[x.role] || "#999"};text-transform:uppercase">${esc(x.role)}</span>
          </div>
          <div class="rb-row" style="gap:6px;align-items:center">
            <div class="rb-prog" style="flex:1" title="energy ${x.energy}"><i style="width:${Math.round(x.energy * 100)}%;background:${ROLE_COLOR[x.role] || "#ff6154"}"></i></div>
            <span class="rb-hint" title="drums / bass">${x.drums ? "drums" : "no drums"} · ${x.bass ? "bass" : "no bass"}</span>
          </div>
          <input class="rb-field" data-b="scene" data-i="${i}" value="${esc(x.prompt || "")}" title="${esc(x.why || "")}">
        </div>`).join("")}
      <button class="rb-b pri" data-m="compose-brief" ${musicJob?.status === "running" ? "disabled" : ""}>Compose from brief</button>
    </div>`;
  const readBrief = (el) => {
    if (!musicBrief) return null;
    const card = el.querySelector('[data-m="brief-card"]');
    if (!card) return musicBrief;
    const b = JSON.parse(JSON.stringify(musicBrief));
    b.title = card.querySelector('[data-b="title"]').value.trim() || b.title;
    b.style = card.querySelector('[data-b="style"]').value.trim() || b.style;
    for (const inp of card.querySelectorAll('[data-b="scene"]')) b.scenes[Number(inp.dataset.i)].prompt = inp.value.trim();
    if (b.title !== musicBrief.title || b.style !== musicBrief.style) b.source = "user";
    return b;
  };
  const renderMusic = async (reloadLibrary = true) => {
    const el = pane("music");
    if (!el) return;
    const mode = musicMode();
    const running = musicJob?.status === "running";
    if (!el.querySelector(".rb-music")) {
      let prompt = "";
      try {
        prompt = localStorage.getItem(`${MUSIC_PROMPT}:${projectId}`) || "";
      } catch {}
      el.innerHTML = `
        <div class="rb-music">
          <div class="rb-row" style="gap:6px"><button class="rb-b" data-m="mode" data-v="auto">✨ Auto</button><button class="rb-b" data-m="mode" data-v="describe">Describe it</button></div>
          <div data-m="auto-pane" style="margin-top:8px">
            <div class="rb-hint">Claude watches each scene, reads the on-screen text and the project, then writes the music direction. Review and tweak it before composing, or go straight through.</div>
            <input class="rb-field" data-m="hint" placeholder="Steer it (optional): darker, lo-fi, no EDM, more cinematic…" style="width:100%;margin-top:8px">
            <div class="rb-row" style="margin-top:8px"><button class="rb-b" data-m="brief">Write brief</button><button class="rb-b pri" data-m="autocompose">Auto-compose</button></div>
            <div data-m="brief-view" style="margin-top:10px"></div>
          </div>
          <div data-m="describe-pane" style="margin-top:8px">
            <textarea class="rb-field" data-m="prompt" placeholder="Describe the music: genre, mood, instruments (e.g. energetic electro house, bright supersaw synths, punchy bass, confident)"></textarea>
            <div class="rb-row" style="margin-top:8px"><input class="rb-field" data-m="title" placeholder="Track name (optional)" style="flex:1">
              <input class="rb-field" data-m="bpm" placeholder="BPM: auto" inputmode="numeric" style="width:92px"></div>
            <div class="rb-row" style="margin-top:8px"><button class="rb-b pri" data-m="compose">Compose Track</button></div>
            <div class="rb-hint" style="margin-top:6px">Scored to this composition's scenes: a build into the first cut, the drop on it, a peak about ⅔ in, an outro on the last scene.</div>
          </div>
          <label class="rb-hint" style="display:block;margin-top:8px" title="Stretch the music so its kicks land exactly on the beat grid (experimental)"><input type="checkbox" data-m="warp"> Beat-warp (experimental)</label>
          <div data-m="job" style="margin-top:10px"></div></div>
        <div><div class="rb-h">Library<span class="sp"></span><button class="rb-b" data-m="refresh">Refresh</button></div><div data-m="lib"><div class="rb-hint">Loading…</div></div></div>`;
      el.querySelector('[data-m="prompt"]').value = prompt;
      el.addEventListener("click", onMusicClick);
    }
    for (const b of el.querySelectorAll('[data-m="mode"]')) b.classList.toggle("on", b.dataset.v === mode);
    el.querySelector('[data-m="auto-pane"]').hidden = mode !== "auto";
    el.querySelector('[data-m="describe-pane"]').hidden = mode !== "describe";
    const jobEl = el.querySelector('[data-m="job"]');
    jobEl.innerHTML = musicJob && (running || musicJob.status === "error")
      ? `<div class="rb-hint">${esc(musicJob.title)}: ${esc(musicJob.status === "error" ? musicJob.error || "failed" : musicJob.step)}</div>
         ${running ? `<div class="rb-prog" style="margin-top:6px"><i style="width:${Math.round((musicJob.progress || 0) * 100)}%"></i></div>` : ""}`
      : "";
    for (const k of ["compose", "brief", "autocompose", "compose-brief"]) {
      const b = el.querySelector(`[data-m="${k}"]`);
      if (b) b.disabled = running;
    }
    if (!reloadLibrary) return;
    try {
      const c = await runTool("get_composition", {}).catch(() => null);
      const r = await op("musicList", { composition: c?.compositionName });
      if (r.jobs?.length && !musicJob) musicJob = r.jobs.sort((a, b) => b.startedAt - a.startedAt)[0];
      if (r.brief && !musicBrief) musicBrief = r.brief;
      const bv = el.querySelector('[data-m="brief-view"]');
      if (bv && musicBrief && !bv.querySelector('[data-m="brief-card"]')) bv.innerHTML = briefHtml(musicBrief, c?.fps || 30);
      const lib = el.querySelector('[data-m="lib"]');
      lib.innerHTML = r.tracks.length
        ? r.tracks.map((t) => `<div class="rb-trk">
            <div><div class="t">${esc(t.title)}</div><div class="m">${t.seconds}s · ${t.bpm} BPM · ${new Date(t.createdAt).toLocaleString()} · ${esc(t.engine)}</div></div>
            <audio controls preload="none" src="${trackUrl(t.mp3 || t.file)}"></audio>
            <div class="rb-row"><button class="rb-b pri" data-m="use" data-f="${esc(t.file)}">Use in video</button>
              <a class="rb-b" href="${trackUrl(t.mp3 || t.file, true)}" download>Download</a>
              ${isMobile() ? "" : `<button class="rb-b" data-m="reveal" data-f="${esc(t.file)}">Show in Finder</button>`}
              <button class="rb-b" data-m="delete" data-f="${esc(t.file)}">Delete</button></div></div>`).join("")
        : `<div class="rb-hint">No tracks yet. Each composed track is saved here as its own file (public/music/…wav + .mp3).</div>`;
    } catch (e) {
      el.querySelector('[data-m="lib"]').innerHTML = `<div class="rb-hint">${esc(e.message)}</div>`;
    }
  };
  /** On-screen text through the video (up to 12 evenly spaced samples); the playhead goes back afterwards. */
  const sampleText = async (c) => {
    const n = Math.min(12, Math.max(5, Math.round(c.durationInFrames / (c.fps * 3))));
    const back = c.currentFrame ?? 0;
    const out = [];
    for (let i = 0; i < n; i++) {
      const frame = Math.round((i + 0.5) * (c.durationInFrames / n));
      await runTool("seek_to_frame", { frame }).catch(() => null);
      await new Promise((r) => setTimeout(r, 140));
      out.push({ frame, texts: textBlocks().map((b) => b.text).slice(0, 12) });
    }
    await runTool("seek_to_frame", { frame: back }).catch(() => null);
    return out;
  };
  const startCompose = async (extra) => {
    const el = pane("music");
    const c = await runTool("get_composition", {});
    const seq = await runTool("get_sequences", {});
    musicJob = await op("compose", {
      composition: c.compositionName,
      fps: c.fps,
      durationInFrames: c.durationInFrames,
      sequences: seq?.sequences || [],
      warp: el.querySelector('[data-m="warp"]').checked,
      ...extra,
    });
    renderMusic(false);
  };
  const startBrief = async () => {
    const el = pane("music");
    const c = await runTool("get_composition", {});
    musicJob = { title: "Music brief", status: "running", step: "Reading the on-screen text", progress: 0.02 };
    renderMusic(false);
    const textSamples = await sampleText(c);
    const seq = await runTool("get_sequences", {});
    musicJob = await op("musicBrief", {
      composition: c.compositionName,
      fps: c.fps,
      durationInFrames: c.durationInFrames,
      width: c.width,
      height: c.height,
      sequences: seq?.sequences || [],
      textSamples,
      hint: el.querySelector('[data-m="hint"]').value.trim() || undefined,
    });
    renderMusic(false);
  };
  // A brief arrived over the socket (from this tab or another device).
  const onBrief = (plan) => {
    musicBrief = plan;
    const el = pane("music");
    const bv = el?.querySelector('[data-m="brief-view"]');
    if (bv) bv.innerHTML = briefHtml(plan, 30);
    if (autoCompose) {
      autoCompose = false;
      startCompose({ plan, prompt: plan.style }).catch((e) => toast(e.message, true));
    }
  };
  const onMusicClick = async (e) => {
    const b = e.target.closest("[data-m]");
    if (!b || b.tagName === "A" || b.tagName === "INPUT" || b.tagName === "TEXTAREA") return;
    const el = pane("music");
    const act = b.dataset.m;
    try {
      if (act === "mode") {
        try {
          localStorage.setItem(MUSIC_MODE, b.dataset.v);
        } catch {}
        return renderMusic(false);
      }
      if (act === "refresh") return renderMusic();
      if (act === "brief" || act === "autocompose") {
        autoCompose = act === "autocompose";
        return await startBrief();
      }
      if (act === "compose-brief") {
        const plan = readBrief(el);
        if (!plan) return toast("Write a brief first.", true);
        return await startCompose({ plan, prompt: plan.style });
      }
      if (act === "compose") {
        const prompt = el.querySelector('[data-m="prompt"]').value.trim();
        if (!prompt) return toast("Describe the music first: genre, mood, instruments.", true);
        try {
          localStorage.setItem(`${MUSIC_PROMPT}:${projectId}`, prompt);
        } catch {}
        const bpm = Number(el.querySelector('[data-m="bpm"]').value) || undefined;
        return await startCompose({ prompt, title: el.querySelector('[data-m="title"]').value.trim() || undefined, bpm: bpm && bpm >= 60 && bpm <= 200 ? bpm : undefined });
      }
    } catch (err) {
      autoCompose = false;
      musicJob = null;
      renderMusic(false);
      return toast(err.message, true);
    }
    const file = b.dataset.f;
    if (act === "use") {
      // Already has music? Ask: replace a clip, or add this as a new track row.
      const card = b.closest(".rb-trk");
      try {
        const c = await runTool("get_composition", {});
        const targets = await op("musicTargets", { compStack: c?.stack });
        if (!targets.length) return doInsert("media", file, { playhead: 0 });
        card.querySelector(".rb-use")?.remove();
        card.insertAdjacentHTML(
          "beforeend",
          `<div class="rb-use" style="display:grid;gap:6px;border-top:1px solid #232323;padding-top:8px">
            <div class="rb-hint">${esc(c.compositionName)} already has music. Replace it, or add this as a new track?</div>
            ${targets.map((t) => `<div class="rb-row" style="align-items:center;gap:6px"><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(t.src)}">${esc(t.label)}</span><button class="rb-b" data-m="replace" data-f="${esc(file)}" data-t="${esc(t.id)}">Replace</button></div>`).join("")}
            <div class="rb-row"><button class="rb-b pri" data-m="add" data-f="${esc(file)}">Add as new track</button><button class="rb-b" data-m="use-cancel">Cancel</button></div>
          </div>`,
        );
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    if (act === "use-cancel") return b.closest(".rb-use")?.remove();
    if (act === "add") {
      b.closest(".rb-use")?.remove();
      return doInsert("media", file, { playhead: 0 });
    }
    if (act === "replace") {
      try {
        const r = await op("musicReplace", { file, target: b.dataset.t });
        b.closest(".rb-use")?.remove();
        toast(`Replaced the music in ${r.file.split("/").pop()}${r.removedUnused?.length ? ` (removed now-unused ${r.removedUnused.join(", ")})` : ""}. ↶ undoes`, false, true);
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    if (act === "reveal") return op("musicReveal", { file }).catch((err) => toast(err.message, true));
    if (act === "delete") {
      if (b.dataset.sure !== "1") {
        b.dataset.sure = "1";
        b.textContent = "Really delete?";
        return;
      }
      try {
        await op("musicDelete", { file });
        toast("Track deleted", false, true);
        renderMusic();
      } catch (err) {
        toast(err.message, true);
      }
    }
  };

  // For scripts/text-audit.mjs: the same text blocks the Text tab lists.
  B.debugTextBlocks = () => textBlocks().map((b) => b.text);
  let txBlocks = [];
  let flash = null;
  const flashBlock = (el) => {
    flash?.remove();
    const r = el.getBoundingClientRect();
    flash = document.createElement("div");
    Object.assign(flash.style, { position: "fixed", zIndex: 2147483000, pointerEvents: "none", left: `${r.left - 4}px`, top: `${r.top - 4}px`, width: `${r.width + 8}px`, height: `${r.height + 8}px`, outline: "2px solid #ff6154", borderRadius: "5px" });
    document.body.append(flash);
    setTimeout(() => flash?.remove(), 1600);
  };
  const renderText = () => {
    const el = pane("text");
    txBlocks = textBlocks();
    el.innerHTML = `
      <div><div class="rb-h">Text on screen<span class="sp"></span><button class="rb-b" data-tx="refresh">Refresh</button></div>
        <div class="rb-hint">Everything readable at this frame. Tap one to edit it${isMobile() ? ", or double-tap text on the video" : ", or double-click text on the video"}. Move the playhead to see other text.</div></div>
      ${txBlocks.length ? txBlocks.map((b, i) => `<div class="rb-tx" data-i="${i}"><div class="t">${esc(b.text)}</div></div>`).join("") : `<div class="rb-hint">No text on screen at this frame.</div>`}
      <div class="rb-status"></div>`;
  };
  pane("text").addEventListener("click", async (e) => {
    if (e.target.closest("[data-tx=refresh]")) return renderText();
    const item = e.target.closest(".rb-tx");
    if (!item) return;
    const b = txBlocks[Number(item.dataset.i)];
    if (!b) return;
    const act = e.target.closest("[data-tx]")?.dataset.tx;
    if (!item.querySelector("textarea")) {
      flashBlock(b.el);
      item.innerHTML = `<textarea spellcheck="true" lang="en-US"></textarea>
        <div class="rb-row"><button class="rb-b pri" data-tx="save">Save</button><button class="rb-b" data-tx="cancel">Cancel</button><span class="rb-hint">↶ undoes</span></div>`;
      const ta = item.querySelector("textarea");
      ta.value = b.text;
      ta.style.height = `${Math.min(220, ta.scrollHeight + 4)}px`;
      ta.focus();
      return;
    }
    if (act === "cancel") return renderText();
    if (act === "save" || act === "pick") {
      const next = item.querySelector("textarea").value;
      item.picks ??= {};
      if (act === "pick") item.picks[Number(e.target.closest("[data-key]").dataset.key)] = e.target.closest("[data-pick]").dataset.pick;
      try {
        const compStack = (await runTool("get_composition", {}).catch(() => null))?.stack;
        const res = await op("editText", { oldText: b.text, newText: next, compStack, picks: item.picks });
        if (res.needsChoice) {
          const c = res.needsChoice;
          item.querySelector(".rb-te-pick")?.remove();
          item.insertAdjacentHTML("beforeend", `<div class="rb-te-pick"><div class="rb-te-q">“${esc(c.text)}” is in ${c.candidates.length} places. Which one?</div>${c.candidates
            .map((x) => `<button class="rb-te-cand" data-tx="pick" data-key="${c.key}" data-pick="${esc(`${x.file}:${x.start}`)}"><b>${esc(x.file)}:${x.line}</b><span>${esc(x.preview)}</span></button>`)
            .join("")}</div>`);
          return;
        }
        toast(res.changed ? `Text updated in ${res.file}` : "No change", false, true);
        setTimeout(renderText, 1500); // after Studio re-renders
      } catch (err) {
        toast(err.message, true);
      }
    }
  });

  // ── Phones: CapCut-style toolbar + bottom sheet ──
  const mobileMQ = matchMedia("(max-width: 760px)");
  const isMobile = () => mobileMQ.matches;
  const ICONS = {
    chat: '<path d="M4 5h16v11H9l-5 4z"/>',
    insert: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 8v8M8 12h8"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    music: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
    proof: '<path d="M4 18 9 6l5 12M6 14h6M15 14l2.5 2.5L21 12"/>',
  };
  const TOOLS = [["chat", "Chat"], ["insert", "Insert"], ["edit", "Edit"], ["music", "Music"], ["proof", "Proof"]];
  const mtb = document.createElement("nav");
  mtb.className = "rb-mtb";
  mtb.innerHTML = TOOLS.map(([id, label]) => `<button data-tool="${id}"><svg viewBox="0 0 24 24">${ICONS[id]}</svg>${label}</button>`).join("");
  document.body.append(mtb);
  const renderToolbar = () => {
    for (const b of mtb.querySelectorAll("[data-tool]")) {
      b.classList.toggle("on", open && tab === b.dataset.tool);
      b.querySelector(".dot, .n")?.remove();
      if (b.dataset.tool === "chat" && (busy || unread)) b.insertAdjacentHTML("beforeend", `<span class="dot ${unread ? "unread" : ""}"></span>`);
      const n = proof.result?.issues.length;
      if (b.dataset.tool === "proof" && n) b.insertAdjacentHTML("beforeend", `<span class="n">${n}</span>`);
    }
  };
  // Short by default so the video stays visible above (drag up for more), like CapCut.
  const SHEET = { chat: "44dvh", text: "44dvh", proof: "46dvh" };
  mtb.addEventListener("click", (e) => {
    const t = e.target.closest("[data-tool]")?.dataset.tool;
    if (!t) return;
    if (open && tab === t) return toggle(false);
    panel.style.setProperty("--rb-sheet", SHEET[t] || "44dvh");
    setTab(t);
    if (!open) toggle(true);
    renderToolbar();
  });
  // Drag the sheet by its header: up to grow, down to shrink or close.
  let sheetDrag = null;
  panel.addEventListener("pointerdown", (e) => {
    if (!isMobile() || !e.target.closest(".rb-head") || e.target.closest("button")) return;
    sheetDrag = { y: e.clientY, h: panel.getBoundingClientRect().height };
    panel.classList.add("rb-dragging");
    e.target.closest(".rb-head").setPointerCapture(e.pointerId);
  });
  panel.addEventListener("pointermove", (e) => {
    if (!sheetDrag) return;
    panel.style.setProperty("--rb-sheet", `${Math.max(80, sheetDrag.h + sheetDrag.y - e.clientY)}px`);
  });
  const endSheetDrag = () => {
    if (!sheetDrag) return;
    const h = panel.getBoundingClientRect().height / innerHeight;
    panel.classList.remove("rb-dragging");
    sheetDrag = null;
    if (h < 0.28) return toggle(false);
    panel.style.setProperty("--rb-sheet", h > 0.66 ? "90dvh" : "46dvh");
  };
  panel.addEventListener("pointerup", endSheetDrag);
  panel.addEventListener("pointercancel", endSheetDrag);
  // Keep the sheet (and the chat box) above the on-screen keyboard.
  const vv = window.visualViewport;
  const onViewport = () => {
    if (!vv) return;
    // The sheet rests on the toolbar, or on the keyboard while typing.
    const kb = Math.max(0, innerHeight - vv.height - vv.offsetTop);
    document.documentElement.style.setProperty("--rb-bottom", `${Math.round(kb > 40 ? kb : mtb.offsetHeight || 64)}px`);
  };
  vv?.addEventListener("resize", onViewport);
  vv?.addEventListener("scroll", onViewport);
  // Double-tap text on the video to edit it in place (the keyboard needs the
  // focus to happen inside the tap, so no delay here).
  let lastTap = { t: 0, x: 0, y: 0 };
  window.addEventListener(
    "touchend",
    (e) => {
      if (e.changedTouches.length !== 1 || e.target.closest?.(".rb-panel, .rb-mtb, .rb-canvas-edit, .rb-canvas-hint, .rb-textedit")) return;
      const t = e.changedTouches[0];
      const now = Date.now();
      const hit = textAt(t.clientX, t.clientY);
      if (hit && now - lastTap.t < 330 && Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) < 30) {
        e.preventDefault();
        e.stopPropagation();
        lastTap = { t: 0, x: 0, y: 0 };
        startInlineEdit(hit, t.clientX, t.clientY);
      } else lastTap = { t: now, x: t.clientX, y: t.clientY };
    },
    { capture: true, passive: false },
  );
  const applyMobile = () => {
    document.documentElement.classList.toggle("rb-mobile", isMobile());
    onViewport();
    applyGeom();
    renderToolbar();
  };
  mobileMQ.addEventListener("change", applyMobile);

  // ── Timeline: side-scroll and scrub ──
  // Studio only side-scrolls its timeline once you're zoomed in (⌘/pinch), and
  // a mouse wheel can't side-scroll at all. Over the timeline:
  //   • sideways swipe or ⇧+wheel: scrolls sideways when zoomed in; when the
  //     whole video fits, scrubs the playhead instead (swipe distance ≈ playhead distance)
  //   • any wheel on the time ruler (top strip) does the same
  //   • ⌥+wheel/swipe: frame-by-frame scrub, anywhere on the timeline or the preview
  //   • ⌘/Ctrl+wheel and pinch stay Studio's zoom
  const scrub = { frame: null, dur: 0, fps: 30, acc: 0, last: 0, label: null, hideT: 0 };
  const tl = () => STUDIO.timelineScrollable();
  const showScrubLabel = (x, y) => {
    if (!scrub.label) {
      scrub.label = document.createElement("div");
      Object.assign(scrub.label.style, {
        position: "fixed", zIndex: 2147483002, pointerEvents: "none", padding: "4px 8px", borderRadius: "6px",
        background: "rgba(10,10,10,.88)", border: "1px solid #333", color: "#fff", font: "600 12px ui-monospace, Menlo, monospace",
      });
      document.body.append(scrub.label);
    }
    const f = scrub.frame;
    scrub.label.textContent = `${f} · ${(f / scrub.fps).toFixed(2)}s`;
    Object.assign(scrub.label.style, { left: `${x + 14}px`, top: `${y - 30}px`, display: "block" });
    clearTimeout(scrub.hideT);
    scrub.hideT = setTimeout(() => scrub.label && (scrub.label.style.display = "none"), 700);
  };
  // Where the playhead is and how long the video is, read once per gesture.
  let syncing = null;
  const syncScrub = () =>
    (syncing ??= (async () => {
      const [st, comp] = await Promise.all([
        runTool("get_playback_state", {}).catch(() => null),
        runTool("get_composition", {}).catch(() => null),
      ]);
      if (comp?.durationInFrames) {
        scrub.frame = st?.currentFrame ?? comp.currentFrame ?? 0;
        scrub.dur = comp.durationInFrames;
        scrub.fps = comp.fps || 30;
      }
    })().finally(() => (syncing = null)));
  const scrubBy = async (framesDelta, x, y) => {
    const now = performance.now();
    // A new gesture (the playhead may have moved another way since): re-read it.
    if (scrub.frame === null || now - scrub.last > 400) await syncScrub();
    if (!scrub.dur) return;
    scrub.last = now;
    const next = Math.max(0, Math.min(scrub.dur - 1, scrub.frame + framesDelta));
    if (next === scrub.frame) return;
    scrub.frame = next;
    runTool("seek_to_frame", { frame: next }).catch(() => {});
    showScrubLabel(x, y);
  };
  window.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey) return; // Studio's zoom
      const sc = tl();
      if (!sc || e.target.closest?.(".rb-panel, .rb-fab")) return;
      const r = sc.getBoundingClientRect();
      const inTimeline = e.clientY >= r.top && e.clientY <= r.bottom; // tracks + their labels
      const onRuler = inTimeline && e.clientX >= r.left && e.clientY <= r.top + 34;
      const onPreview = !!e.target.closest?.(".remotion-studio-composition-container");
      const px = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.width : 1;
      const dx = e.deltaX * px;
      const dy = e.deltaY * px;
      const sideways = Math.abs(dx) > Math.abs(dy) || e.shiftKey;
      const delta = Math.abs(dx) > Math.abs(dy) ? dx : dy;

      if (e.altKey && (inTimeline || onPreview)) {
        e.preventDefault();
        e.stopPropagation();
        // Frame by frame: one frame per wheel notch, or per 12 px of swipe.
        const notch = e.deltaMode !== 0 || Math.abs(delta) >= 50;
        if (notch) return void scrubBy(Math.sign(delta), e.clientX, e.clientY);
        scrub.acc += delta;
        const steps = Math.trunc(scrub.acc / 12);
        if (steps) {
          scrub.acc -= steps * 12;
          scrubBy(steps, e.clientX, e.clientY);
        }
        return;
      }
      if (!inTimeline || !(sideways || onRuler)) return;
      const zoomedIn = sc.scrollWidth > sc.clientWidth + 1;
      if (zoomedIn) {
        // Native sideways swipes already scroll it; make ⇧/vertical wheel and the ruler do the same.
        if (Math.abs(dx) > Math.abs(dy) && !onRuler) return;
        e.preventDefault();
        sc.scrollLeft += delta;
        return;
      }
      // Everything fits: move the playhead as if dragging along the timeline.
      e.preventDefault();
      e.stopPropagation();
      if (!scrub.dur) return void syncScrub();
      const pxPerFrame = Math.max(0.5, sc.clientWidth / Math.max(1, scrub.dur || 1));
      scrub.acc += delta;
      const steps = Math.trunc(scrub.acc / pxPerFrame);
      if (steps) {
        scrub.acc -= steps * pxPerFrame;
        scrubBy(steps, e.clientX, e.clientY);
      }
    },
    { capture: true, passive: false },
  );

  // ───────────── timeline: move, trim and ✂ audio/video clips ─────────────
  // Studio (4.0.5xx) moves and trims @remotion/media clips with literal timing
  // props itself (drag the body / an end; ⌘Z undoes), but draws no handles, and
  // splitting hides in the right-click menu. Every other clip (timing computed
  // in code like from={f(3)}, or an older <Audio> from "remotion" whose timing
  // sits on its <Sequence>) Studio won't drag at all, and won't even select.
  // Hovering a clip here shows grips on its ends and a ✂ at the playhead; the
  // clips Studio can't drag are dragged here, and on release a hub op rewrites
  // the source (f(3) → f(3) + 12). Clips are found in the source from their
  // own stack through the bundle's source map, never from Studio's selection.
  const tlStyle = document.createElement("style");
  tlStyle.textContent = `
    .rb-tl-split{position:fixed;z-index:2147483601;transform:translate(-50%,-50%);width:22px;height:22px;border-radius:11px;border:0;padding:0;background:#fff;color:#111;font:700 12px/22px -apple-system,system-ui,sans-serif;cursor:pointer;box-shadow:0 1px 6px rgba(0,0,0,.5)}
    .rb-tl-split:hover{background:#ffd60a}
    .rb-tl-grip{position:fixed;z-index:2147483599;pointer-events:none;width:4px;border-radius:2px;background:#fff;box-shadow:0 0 0 1px rgba(0,0,0,.45);transform:translateX(-50%);opacity:.9}
    .rb-tl-ghost{position:fixed;z-index:2147483600;pointer-events:none;box-sizing:border-box;border:2px solid #ffd60a;border-radius:4px;background:rgba(255,214,10,.18)}
    .rb-tl-tip{position:fixed;z-index:2147483601;pointer-events:none;transform:translate(-50%,-100%);padding:2px 6px;border-radius:4px;background:#ffd60a;color:#111;font:600 11px/16px -apple-system,system-ui,sans-serif;white-space:nowrap}
  `;
  document.head.appendChild(tlStyle);

  const TL_TYPES = new Set(["audio", "video", "sequence"]);
  const TL_EDGE = 8;
  /** Props of Studio's component behind a timeline bar: `s` (its sequence record), `fromCanUpdate`, … */
  const tlPropsOf = (bar) => STUDIO.timelinePropsOf(bar);
  const tlSeqOf = (bar) => tlPropsOf(bar)?.s ?? null;
  const tlBarAt = (el) => {
    const bar = STUDIO.timelineBarFromTarget(el);
    const p = bar && tlPropsOf(bar);
    if (!p || !TL_TYPES.has(p.s.type)) return null;
    // A <Sequence> Studio drags itself is a scene, not a clip; leave it alone.
    if (p.s.type === "sequence" && p.fromCanUpdate) return null;
    return { bar, s: p.s, props: p };
  };
  /** Which ends of a bar Studio renders its (invisible) trim handles on. */
  const tlNativeEdges = (bar) => {
    const r = bar.getBoundingClientRect();
    const out = { start: false, end: false };
    for (const el of bar.querySelectorAll("*")) {
      if (!/resize/.test(getComputedStyle(el).cursor)) continue;
      const h = el.getBoundingClientRect();
      if (h.width) out[h.left + h.width / 2 < r.left + r.width / 2 ? "start" : "end"] = true;
    }
    return out;
  };
  /** Clips Studio can't drag itself; re.motion drags them. */
  const tlOwn = (hit) => !hit.props.fromCanUpdate;
  const tlDiv = (cls) => {
    const d = document.createElement("div");
    d.className = cls;
    d.style.display = "none";
    document.body.appendChild(d);
    return d;
  };

  /** The clip's stack, then its parents' (an older <Audio>'s own stack is Remotion's internals). */
  const tlStacks = (seqs, id) => {
    const all = seqs?.sequences ?? [];
    const by = new Map(all.map((q) => [q.sequenceId, q]));
    // Remotion's own hidden sequences (inside an older <Audio>) aren't listed: then the
    // parent is the deepest listed sequence that encloses this one.
    const parentOf = (q) =>
      by.get(q.parentSequenceId) ??
      all
        .filter((p) => p.depth < q.depth && p.startFrame <= q.startFrame && p.endFrame >= q.endFrame)
        .sort((a, b) => b.depth - a.depth || a.durationInFrames - b.durationInFrames)[0];
    const out = [];
    for (let q = by.get(id), i = 0; q && i < 4; q = parentOf(q), i++) if (q.stack) out.push(q.stack);
    return out;
  };
  /** Per sequence id: can this clip be edited here ({ ok, label } | { ok: false, reason }), asked once. */
  const tlInfo = new Map();
  const tlInfoFor = (id, seqs) => {
    if (!tlInfo.has(id)) {
      const stacks = tlStacks(seqs, id);
      tlInfo.set(id, stacks.length ? op("clipAt", { stacks }).catch((e) => ({ ok: false, reason: e.message })) : Promise.resolve({ ok: false }));
      if (tlInfo.size > 200) tlInfo.delete(tlInfo.keys().next().value);
    }
    return tlInfo.get(id);
  };
  const tlLoad = () =>
    Promise.all([runTool("get_composition", {}).catch(() => null), runTool("get_sequences", {}).catch(() => null)]).then(([comp, seqs]) => ({ comp, seqs }));
  /** Pixels per frame: the median over every bar (an older <Audio>'s own bar can overhang its <Sequence>). */
  const tlScale = (seqs) => {
    const by = new Map((seqs?.sequences ?? []).map((q) => [q.sequenceId, q]));
    const r = [...document.querySelectorAll("[data-timeline-marquee-item]")]
      .map((b) => {
        const q = by.get(tlSeqOf(b)?.id);
        const w = b.getBoundingClientRect().width;
        return q?.durationInFrames > 0 && w > 0 ? w / q.durationInFrames : 0;
      })
      .filter(Boolean)
      .sort((a, b) => a - b);
    return r.length ? r[r.length >> 1] : null;
  };

  const tlSplitBtn = document.createElement("button");
  tlSplitBtn.className = "rb-tl-split";
  tlSplitBtn.textContent = "✂";
  tlSplitBtn.title = "Split at the playhead";
  tlSplitBtn.style.display = "none";
  document.body.appendChild(tlSplitBtn);
  const tlGrips = { start: tlDiv("rb-tl-grip"), end: tlDiv("rb-tl-grip") };
  const tlGhost = tlDiv("rb-tl-ghost");
  const tlTip = tlDiv("rb-tl-tip");
  let tlHover = null; // { bar, s, props, info?, self?, seqs?, at? }
  let tlHoverT = 0;
  let tlBusy = false;
  let tlDrag = null; // { hit, mode, x0, r, ppf, fps, frames, moved }

  const tlPlaceGrips = (hit) => {
    const r = hit?.info?.ok && hit.bar.isConnected && hit.bar.getBoundingClientRect();
    const edges = r && r.width >= 24 ? (tlOwn(hit) ? { start: true, end: true } : tlNativeEdges(hit.bar)) : {};
    for (const side of ["start", "end"]) {
      const g = tlGrips[side];
      if (!edges[side]) g.style.display = "none";
      else Object.assign(g.style, { display: "block", left: `${side === "start" ? r.left + 3 : r.right - 3}px`, top: `${r.top + r.height * 0.2}px`, height: `${r.height * 0.6}px` });
    }
    if (r && !hit.bar.style.cursor) hit.bar.style.cursor = "grab";
  };
  const tlHide = () => {
    tlSplitBtn.style.display = "none";
    tlPlaceGrips(null);
    tlHover = null;
  };
  /** Look the hovered clip up, then show grips and the ✂ (at the playhead, when it's inside the clip). */
  const tlRefresh = async (hit) => {
    const { comp, seqs } = await tlLoad();
    if (tlHover !== hit) return;
    hit.seqs = seqs;
    hit.self = seqs?.sequences?.find((q) => q.sequenceId === hit.s.id) ?? null;
    hit.fps = comp?.fps || 30;
    hit.info = await tlInfoFor(hit.s.id, seqs);
    if (tlHover !== hit || tlDrag) return;
    if (!hit.info.ok && hit.info.reason && hit.bar.isConnected) hit.bar.title = hit.info.reason;
    tlPlaceGrips(hit);
    const f = comp?.currentFrame;
    const self = hit.self;
    if (!hit.info.ok || !self || !Number.isFinite(f) || f <= self.startFrame || f > self.endFrame || !hit.bar.isConnected)
      return void (tlSplitBtn.style.display = "none");
    const r = hit.bar.getBoundingClientRect();
    hit.at = f;
    Object.assign(tlSplitBtn.style, {
      display: "block",
      left: `${r.left + ((f - self.startFrame) / Math.max(1, self.durationInFrames)) * r.width}px`,
      top: `${r.top + r.height / 2}px`,
    });
  };

  window.addEventListener(
    "pointerover",
    (e) => {
      if (e.target === tlSplitBtn) return clearTimeout(tlHoverT);
      if (tlDrag) return;
      const hit = e.pointerType !== "touch" && tlBarAt(e.target);
      clearTimeout(tlHoverT);
      if (!hit) {
        if (tlHover) tlHoverT = setTimeout(tlHide, 250);
        return;
      }
      if (tlHover?.s.id === hit.s.id && tlHover.bar === hit.bar) return;
      tlHide();
      tlHover = hit;
      tlRefresh(hit);
    },
    true,
  );
  for (const t of ["pointerdown", "mousedown"]) tlSplitBtn.addEventListener(t, (e) => e.stopPropagation());

  /** Run a clip op against the hovered/dragged clip, found by its stacks. */
  const tlRun = async (hit, name, args, [verb, done]) => {
    tlBusy = true;
    try {
      const stacks = tlStacks(hit.seqs, hit.s.id);
      if (!stacks.length || !hit.self) throw new Error("Couldn't find this clip in the source.");
      toast(`${verb}…`);
      const label = hit.info?.label ?? "clip";
      await op(name, { stacks, label, startFrame: hit.self.startFrame, endFrame: hit.self.endFrame, ...args });
      toast(`${done} ${label}`, false, true);
    } catch (err) {
      toast(err.message, true);
    } finally {
      tlBusy = false;
      tlInfo.clear(); // the source moved under every cached lookup
    }
  };
  tlSplitBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const h = tlHover;
    if (!h?.info?.ok || !h.self || tlBusy) return;
    tlSplitBtn.style.display = "none";
    tlRun(h, "splitClip", { at: h.at }, ["Splitting", "Split"]);
  });

  // Dragging clips Studio won't: the body moves it, an end (8px) trims it.
  const tlEdgeAt = (hit, x) => {
    const r = hit.bar.getBoundingClientRect();
    if (r.width < 3 * TL_EDGE) return null;
    return x - r.left < TL_EDGE ? "trimStart" : r.right - x < TL_EDGE ? "trimEnd" : null;
  };
  const tlEndDrag = () => {
    tlDrag = null;
    tlGhost.style.display = tlTip.style.display = "none";
  };
  window.addEventListener(
    "pointerdown",
    (e) => {
      const hit = tlBarAt(e.target);
      // While Studio drags a clip, the grips would lag behind it.
      if (hit) tlPlaceGrips(null);
      if (!hit || e.button !== 0 || e.pointerType === "touch" || tlBusy || e.shiftKey || e.metaKey || e.ctrlKey || !tlOwn(hit)) return;
      const h = tlHover?.s.id === hit.s.id ? tlHover : null;
      if (!h?.info?.ok || !h.self) return;
      tlDrag = { hit: h, mode: tlEdgeAt(hit, e.clientX) ?? "move", x0: e.clientX, r: hit.bar.getBoundingClientRect(), ppf: tlScale(h.seqs) ?? 0, frames: 0, moved: false };
    },
    true,
  );
  window.addEventListener(
    "pointermove",
    (e) => {
      const d = tlDrag;
      if (!d) {
        // Say what a press will do: trim at an end, move elsewhere.
        const hit = e.pointerType !== "touch" && !tlBusy && tlBarAt(e.target);
        if (hit && tlOwn(hit) && tlHover?.s.id === hit.s.id && tlHover.info?.ok) hit.bar.style.cursor = tlEdgeAt(hit, e.clientX) ? "ew-resize" : "grab";
        return;
      }
      const dx = e.clientX - d.x0;
      if (!d.moved && Math.abs(dx) < 4) return;
      d.moved = true;
      if (!d.ppf) return;
      const len = Math.max(1, d.hit.self.durationInFrames);
      let n = Math.round(dx / d.ppf);
      if (d.mode === "trimStart") n = Math.min(n, len - 1);
      if (d.mode === "trimEnd") n = Math.max(n, 1 - len);
      d.frames = n;
      const px = n * d.ppf;
      const left = d.r.left + (d.mode === "trimEnd" ? 0 : px);
      const width = d.r.width + (d.mode === "move" ? 0 : d.mode === "trimStart" ? -px : px);
      Object.assign(tlGhost.style, { display: "block", left: `${left}px`, top: `${d.r.top}px`, width: `${width}px`, height: `${d.r.height}px` });
      tlTip.textContent = `${d.mode === "move" ? "Move" : "Trim"} ${n < 0 ? "−" : "+"}${(Math.abs(n) / (d.hit.fps || 30)).toFixed(2)}s (${n > 0 ? "+" : ""}${n}f)`;
      Object.assign(tlTip.style, { display: "block", left: `${d.mode === "trimEnd" ? left + width : d.mode === "move" ? left + width / 2 : left}px`, top: `${d.r.top - 4}px` });
      tlPlaceGrips(null);
      tlSplitBtn.style.display = "none";
    },
    true,
  );
  window.addEventListener(
    "pointerup",
    () => {
      const d = tlDrag;
      tlEndDrag();
      if (d?.moved && d.frames) tlRun(d.hit, "retimeClip", { [d.mode]: d.frames }, d.mode === "move" ? ["Moving", "Moved"] : ["Trimming", "Trimmed"]);
      else if (tlHover) setTimeout(() => tlHover && !tlDrag && tlPlaceGrips(tlHover), 50);
    },
    true,
  );
  window.addEventListener("pointercancel", tlEndDrag, true);
  window.addEventListener("keydown", (e) => e.key === "Escape" && tlDrag && tlEndDrag(), true);

  // Follow the playhead (playback, arrow keys) and Studio's re-rendered bars.
  setInterval(() => {
    if (!tlHover || tlBusy || tlDrag || document.visibilityState !== "visible") return;
    if (!tlHover.bar.isConnected) {
      const bar = [...document.querySelectorAll("[data-timeline-marquee-item]")].find((b) => tlSeqOf(b)?.id === tlHover.s.id);
      const props = bar && tlPropsOf(bar);
      if (!props) return tlHide();
      tlHover = { bar, s: props.s, props };
    }
    tlRefresh(tlHover);
  }, 400);
  B.debugTimeline = { seqOf: tlSeqOf, barAt: tlBarAt, nativeEdges: tlNativeEdges, info: tlInfo };

  // The server's "hello" replaces the optimistic user/assistant pair on reconnect.
  renderAll();
  applyMobile();
  setTab(tab);
  connect();
})();
