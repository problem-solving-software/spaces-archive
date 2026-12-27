/* Spaceskit Host replay. Plain JavaScript, no dependencies, no network. */
(function () {
  "use strict";

  var DATA = window.SPACESKIT_LEDGER;
  if (!DATA) {
    document.getElementById("room").textContent = "ledger.js did not load.";
    return;
  }

  // Figures about the code base, measured from the archived repositories (see README.md).
  var BUILT = [
    { value: "970", label: "commits in the v3 repository alone" },
    { value: "175k", label: "Host source lines, tests excluded" },
    { value: "90k", label: "lines of Host tests" },
    { value: String(DATA.about.tableCount), label: "SQLite tables in the Host schema" }
  ];

  var EVENTS = DATA.events;
  var DB = {};
  DATA.databases.forEach(function (d) { DB[d.id] = d; });

  var KIND_LABEL = {
    PARTICIPANT_KIND_HUMAN: "human",
    PARTICIPANT_KIND_HOSTED_AGENT: "hosted agent",
    PARTICIPANT_KIND_EXTERNAL_AGENT: "external agent"
  };

  var PEOPLE_NOTES = {
    "Transport Test Owner": "The test identity the developer used in the app and CLI. Every message typed into Spaces came from here.",
    "Synthetic Ask Fixture": "A fixture identity the CLI used to raise one confirmation, to prove the app could render it.",
    "Gate 3A Synthetic Asker (Development Only)": "A fixture identity that raised one question so the app could prove it renders and answers asks.",
    "Echo Agent (Development Only)": "A hosted agent with provider spaces.gate3a.echo and model echo-v1. It replies \u201cConnected through SpacesKit. I received: \u201d plus whatever it was sent.",
    "Second Echo Agent (Development Only)": "The same echo, under a second identity, to prove two agents could be addressed in one thread."
  };

  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function dayLabel(day) {
    var p = day.split("-");
    return Number(p[2]) + " " + MONTHS[Number(p[1]) - 1];
  }
  function timeLabel(when) {
    if (when.utc) {
      var t = when.utc.slice(11, 19) + " UTC";
      return dayLabel(when.day) + " 2026, " + (when.approximate ? "about " : "") + t;
    }
    return dayLabel(when.day) + " 2026";
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === undefined || v === null || v === false) return;
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = v;
        else if (k === "html") node.innerHTML = v;
        else if (k.slice(0, 2) === "on") node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? "" : v);
      });
    }
    (children || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return node;
  }

  function shortUid(uid) {
    if (!uid) return "";
    var parts = uid.split("_");
    return parts[0] + "_\u2026" + parts[1].slice(-6);
  }

  function participant(dbId, uid) {
    var list = DB[dbId].participants;
    for (var i = 0; i < list.length; i++) if (list[i].participantUid === uid) return list[i];
    return { participantUid: uid, displayName: shortUid(uid), kind: "PARTICIPANT_KIND_UNSPECIFIED" };
  }
  function spaceRecord(dbId, uid) {
    var list = DB[dbId].spaces;
    for (var i = 0; i < list.length; i++) if (list[i].spaceUid === uid) return list[i];
    return { spaceUid: uid, name: shortUid(uid) };
  }
  function initials(name) {
    if (/echo/i.test(name)) return /second/i.test(name) ? "E2" : "E";
    if (/synthetic/i.test(name)) return "S";
    return name.split(/\s+/).map(function (w) { return w[0]; }).join("").slice(0, 2).toUpperCase();
  }
  function isAgent(p) { return p.kind === "PARTICIPANT_KIND_HOSTED_AGENT" || p.kind === "PARTICIPANT_KIND_EXTERNAL_AGENT"; }
  function textOf(parts) {
    return (parts || []).map(function (p) { return p.text ? p.text.text : ""; }).join("");
  }
  function statusWord(s) { return (s || "").replace(/^[A-Z]+_STATUS_/, "").replace(/^ASK_STATE_/, "").toLowerCase(); }

  /* ---------- replay state ---------- */

  function emptyState() { return { db: null, spaces: [], spaceMap: {}, turns: {}, asks: {}, dispatches: {}, reset: false }; }

  function ensureSpace(state, dbId, spaceUid) {
    if (!state.spaceMap[spaceUid]) {
      var rec = spaceRecord(dbId, spaceUid);
      var s = { uid: spaceUid, name: rec.name, thread: null, items: [], lastDay: null };
      state.spaceMap[spaceUid] = s;
      state.spaces.push(s);
    }
    return state.spaceMap[spaceUid];
  }

  function addItem(space, ev, item) {
    if (space.lastDay !== ev.when.day) {
      space.items.push({ type: "day", day: ev.when.day, key: "day:" + space.uid + ":" + ev.when.day });
      space.lastDay = ev.when.day;
    }
    item.fromEvent = ev.index;
    space.items.push(item);
  }

  // Applies one ledger event. Returns the key of the element it touched.
  function apply(state, ev) {
    if (state.db !== ev.database) {
      if (state.db !== null) state.reset = true;
      state.db = ev.database;
      state.spaces = []; state.spaceMap = {}; state.turns = {}; state.asks = {}; state.dispatches = {};
    }
    var space = ensureSpace(state, ev.database, ev.spaceUid);
    var kind = ev.kind;
    var body = ev.envelope.ledger[kind] || {};
    var key = null;

    if (kind === "threadCreated" || kind === "threadUpdated") {
      var th = body.thread;
      var prev = space.thread;
      space.thread = { uid: th.threadUid, title: th.title, status: th.status };
      key = "space:" + space.uid;
      if (kind === "threadUpdated" && prev && prev.status !== th.status) {
        addItem(space, ev, { type: "note", key: "note:" + ev.index,
          text: th.status === "THREAD_STATUS_ARCHIVED" ? "Thread \u201c" + th.title + "\u201d archived" : "Thread \u201c" + th.title + "\u201d restored" });
        key = "note:" + ev.index;
      }
    } else if (kind === "dispatchCreated") {
      var d = body.dispatch;
      var input = body.inputTurn;
      var targets = (d.targets || []).map(function (t) { return { participantUid: t.participantUid, turnUid: t.turnUid, status: t.turnStatus }; });
      state.dispatches[d.dispatchUid] = { uid: d.dispatchUid, status: d.status, targets: targets };
      var inTurn = { type: "turn", key: "turn:" + input.turnUid, uid: input.turnUid, participantUid: input.participantUid,
        text: textOf(input.parts), status: input.status, dispatchUid: d.dispatchUid, isInput: true, pinned: false };
      state.turns[input.turnUid] = inTurn;
      addItem(space, ev, inTurn);
      (body.targetTurns || []).forEach(function (t) {
        var at = { type: "turn", key: "turn:" + t.turnUid, uid: t.turnUid, participantUid: t.participantUid, text: "",
          status: t.status, dispatchUid: d.dispatchUid, isInput: false, pinned: false };
        state.turns[t.turnUid] = at;
        addItem(space, ev, at);
      });
      key = inTurn.key;
    } else if (kind === "turnStarted") {
      var tt = state.turns[body.turn.turnUid];
      if (tt) { tt.status = body.turn.status; tt.provider = body.turn.providerRef; tt.model = body.turn.modelRef; key = tt.key; }
      setTargetStatus(state, body.turn.dispatchUid, body.turn.turnUid, body.turn.status);
    } else if (kind === "partAdded") {
      var ta = state.turns[body.turnUid];
      if (ta) { ta.text = textOf([body.part]); ta.typing = true; key = ta.key; }
    } else if (kind === "partDelta") {
      var td = state.turns[body.turnUid];
      if (td) { td.text += body.appendText; td.typing = true; td.lastDelta = body.appendText; key = td.key; }
    } else if (kind === "turnCompleted") {
      var tc = state.turns[body.turnUid];
      if (tc) { tc.status = "TURN_STATUS_COMPLETED"; tc.typing = false; key = tc.key; }
      var dsc = body.dispatchStatusChanged;
      if (dsc && state.dispatches[dsc.dispatchUid]) {
        state.dispatches[dsc.dispatchUid].status = dsc.status;
        (dsc.targets || []).forEach(function (t) { setTargetStatus(state, dsc.dispatchUid, t.turnUid, t.turnStatus); });
      }
    } else if (kind === "askRaised") {
      var a = body.ask;
      var ask = { type: "ask", key: "ask:" + a.askUid, uid: a.askUid, prompt: a.prompt, body: a.body, options: a.options || [],
        state: a.state, askingParticipantUid: a.askingParticipantUid, kind: a.kind, turnUid: a.turnUid };
      state.asks[a.askUid] = ask;
      addItem(space, ev, ask);
      key = ask.key;
      if (a.turnUid && state.turns[a.turnUid]) state.turns[a.turnUid].typing = false;
    } else if (kind === "askResolved") {
      var ar = state.asks[body.askUid];
      if (ar) {
        ar.state = body.state;
        var ans = body.resolution && body.resolution.answer;
        if (ans) { ar.selected = ans.selectedOptionKey; ar.answeredBy = ans.answeringParticipantUid; ar.freeText = ans.freeText; }
        key = ar.key;
      }
    } else if (kind === "annotationChanged") {
      var an = body.annotation;
      var at2 = state.turns[an.turnUid];
      var active = body.active === true;
      if (at2) at2.pinned = active;
      var pinnedText = at2 && at2.text ? "\u201c" + at2.text + "\u201d" : "a turn";
      addItem(space, ev, { type: "note", key: "note:" + ev.index, text: (active ? "Pinned " : "Unpinned ") + pinnedText });
      key = "note:" + ev.index;
    }
    return key;
  }

  function setTargetStatus(state, dispatchUid, turnUid, status) {
    var d = state.dispatches[dispatchUid];
    if (!d) return;
    d.targets.forEach(function (t) { if (t.turnUid === turnUid) t.status = status; });
  }

  function stateAt(position) {
    var state = emptyState();
    var touched = null;
    for (var i = 0; i < position; i++) touched = apply(state, EVENTS[i]);
    state.touched = touched;
    if (position === 0) state.reset = false;
    // the reset banner only matters for the first events after the switch
    if (position > 0 && EVENTS[position - 1].database === "durable") {
      var firstDurable = EVENTS.findIndex(function (e) { return e.database === "durable"; });
      state.reset = position - 1 < firstDurable + 2;
    }
    return state;
  }

  /* ---------- rendering: room ---------- */

  var roomEl = document.getElementById("room");
  var roomDbEl = document.getElementById("room-db");

  function renderRoom(position, state, animate) {
    roomEl.textContent = "";
    if (position === 0) {
      roomDbEl.textContent = "";
      roomEl.appendChild(el("div", { class: "empty-room" }, [
        svgMark(),
        el("p", { class: "big", text: "The surviving ledger starts here." }),
        el("p", { text: "Press play, drag the scrubber, or use the arrow keys. " + EVENTS.length + " events follow; that is all of them." })
      ]));
      return;
    }
    var dbRec = DB[state.db];
    roomDbEl.textContent = "";
    roomDbEl.appendChild(el("b", { text: dbRec.label }));
    roomDbEl.appendChild(document.createTextNode(" \u00b7 " + dbRec.counts.events + " events, " + dbRec.counts.spaces + (dbRec.counts.spaces === 1 ? " space" : " spaces")));

    if (state.reset) {
      roomEl.appendChild(el("div", { class: "reset-banner",
        text: "18 August: the development database was backed up and reset. Everything before this point survives only in that backup; the same fixture ids were reused, so the next Space has the same id as the one called \u201ctest\u201d." }));
    }

    state.spaces.slice().reverse().forEach(function (s) {
      var thread = s.thread || { title: "Main", status: "THREAD_STATUS_ACTIVE" };
      var archived = thread.status === "THREAD_STATUS_ARCHIVED";
      var card = el("article", { class: "space item", "data-key": "space:" + s.uid }, [
        el("header", { class: "space-head" }, [
          el("span", { class: "space-name", text: s.name }),
          el("span", { class: "space-thread", text: "# " + thread.title }),
          archived ? el("span", { class: "chip chip--archived", text: "archived" }) : null,
          el("span", { class: "uid", text: s.uid })
        ]),
        renderTimeline(s, state)
      ]);
      roomEl.appendChild(card);
    });

    if (animate && state.touched) {
      var target = roomEl.querySelector('[data-key="' + cssEscape(state.touched) + '"]');
      if (target) {
        target.classList.add("flash");
        if (playing) scrollIntoViewIfNeeded(target);
      }
    }
  }

  function renderTimeline(space, state) {
    var list = el("ol", { class: "timeline" });
    space.items.forEach(function (item) {
      var li;
      if (item.type === "day") {
        li = el("li", { class: "day-divider", text: dayLabel(item.day) + " 2026" });
      } else if (item.type === "note") {
        li = el("li", { class: "note item", "data-key": item.key, text: item.text });
      } else if (item.type === "turn") {
        li = el("li", { class: "item", "data-key": item.key }, [renderTurn(item, state)]);
      } else if (item.type === "ask") {
        li = el("li", { class: "item", "data-key": item.key }, [renderAsk(item, state)]);
      }
      if (li) list.appendChild(li);
    });
    return list;
  }

  function renderTurn(turn, state) {
    var p = participant(state.db, turn.participantUid);
    var agent = isAgent(p);
    var meta = [el("span", { class: "msg-who", text: p.displayName })];
    if (turn.pinned) meta.push(el("span", { class: "pin", text: "\u2022 pinned" }));
    if (agent) {
      if (turn.model) meta.push(el("span", { text: turn.provider + " / " + turn.model }));
      meta.push(el("span", { class: "chip chip--" + statusWord(turn.status), text: statusWord(turn.status) }));
    }
    var bodyNode;
    if (agent && !turn.text) {
      bodyNode = el("div", { class: "msg-body msg-body--empty",
        text: turn.status === "TURN_STATUS_QUEUED" ? "Queued. It never started." : "Waiting for output\u2026" });
    } else {
      bodyNode = el("div", { class: "msg-body" }, [el("span", { class: turn.typing ? "typing" : "", text: turn.text })]);
    }
    var children = [
      el("div", { class: "avatar " + (agent ? "avatar--agent" : "avatar--human"), "aria-hidden": "true", text: initials(p.displayName) }),
      el("div", {}, [el("div", { class: "msg-meta" }, meta), bodyNode, turn.isInput ? renderDispatchLine(turn, state) : null])
    ];
    return el("div", { class: "msg " + (agent ? "msg--agent" : "msg--human") }, children);
  }

  function renderDispatchLine(turn, state) {
    var d = state.dispatches[turn.dispatchUid];
    if (!d) return null;
    var parts = [el("span", { text: "dispatch" })];
    if (!d.targets.length) {
      parts.push(el("span", { text: "with no agent addressed: stored as a note" }));
    } else {
      d.targets.forEach(function (t) {
        parts.push(el("span", { text: "\u2192 " + participant(state.db, t.participantUid).displayName }));
      });
    }
    parts.push(el("span", { class: "chip chip--" + statusWord(d.status), text: statusWord(d.status) }));
    return el("div", { class: "dispatch-line" }, parts);
  }

  function renderAsk(ask, state) {
    var asker = participant(state.db, ask.askingParticipantUid);
    var answered = ask.state === "ASK_STATE_ANSWERED";
    var opts = ask.options.map(function (o) {
      return el("span", { class: "ask-option" + (answered && ask.selected === o.optionKey ? " ask-option--chosen" : "") }, [
        o.label, o.description ? el("small", { text: o.description }) : null
      ]);
    });
    return el("div", { class: "ask" }, [
      el("div", { class: "ask-head" }, [
        el("span", { class: "ask-label", text: ask.kind === "ASK_KIND_CONFIRMATION" ? "Ask \u00b7 confirmation" : "Ask \u00b7 question" }),
        el("span", { text: "from " + asker.displayName }),
        el("span", { class: "chip chip--" + statusWord(ask.state), text: statusWord(ask.state) })
      ]),
      el("p", { class: "ask-prompt", text: ask.prompt }),
      ask.body ? el("p", { class: "ask-body", text: ask.body }) : null,
      el("div", { class: "ask-options" }, opts),
      answered ? el("div", { class: "ask-answer", text: "Answered by " + participant(state.db, ask.answeredBy).displayName }) : null
    ]);
  }

  function svgMark() {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 1024 1024");
    svg.setAttribute("aria-hidden", "true");
    var rect = document.createElementNS(ns, "rect");
    rect.setAttribute("width", "1024"); rect.setAttribute("height", "1024"); rect.setAttribute("rx", "229");
    rect.setAttribute("class", "mark-bg");
    var use = document.createElementNS(ns, "use");
    use.setAttribute("href", "#disc-x");
    use.setAttribute("class", "mark-fg");
    svg.appendChild(rect); svg.appendChild(use);
    return svg;
  }

  function cssEscape(s) { return window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/"/g, '\\"'); }

  function scrollIntoViewIfNeeded(node) {
    var r = node.getBoundingClientRect();
    var vh = window.innerHeight || document.documentElement.clientHeight;
    if (r.top < 80 || r.bottom > vh - 100) {
      node.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
    }
  }
  function reducedMotion() { return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches; }

  /* ---------- rendering: inspector ---------- */

  var inspectorEl = document.getElementById("inspector");

  function summary(ev) {
    var dbId = ev.database;
    var body = ev.envelope.ledger[ev.kind] || {};
    var actor = participant(dbId, ev.envelope.participantUid).displayName;
    var space = spaceRecord(dbId, ev.spaceUid).name;
    switch (ev.kind) {
      case "threadCreated": return "The thread \u201c" + body.thread.title + "\u201d is created in the Space \u201c" + space + "\u201d.";
      case "threadUpdated": return "The thread is " + (body.thread.status === "THREAD_STATUS_ARCHIVED" ? "archived." : "restored.");
      case "dispatchCreated":
        var t = (body.dispatch.targets || []).map(function (x) { return participant(dbId, x.participantUid).displayName; });
        return actor + " sends \u201c" + textOf(body.inputTurn.parts) + "\u201d" + (t.length ? " to " + t.join(", ") + "." : ", addressed to no agent.");
      case "turnStarted": return actor + " starts its turn (" + body.turn.providerRef + " / " + body.turn.modelRef + ").";
      case "partAdded": return actor + " adds a text part: \u201c" + textOf([body.part]) + "\u201d";
      case "partDelta": return actor + " streams more text: \u201c" + body.appendText + "\u201d";
      case "turnCompleted": return actor + " completes its turn; the dispatch is " + statusWord(body.dispatchStatusChanged && body.dispatchStatusChanged.status) + ".";
      case "askRaised": return actor + " asks: \u201c" + body.ask.prompt + "\u201d";
      case "askResolved": return actor + " answers: " + ((body.resolution && body.resolution.answer && body.resolution.answer.selectedOptionKey) || statusWord(body.state)) + ".";
      case "annotationChanged": return actor + (body.active ? " pins" : " unpins") + " a turn.";
      default: return ev.kind;
    }
  }

  function renderInspector(position) {
    inspectorEl.textContent = "";
    if (position === 0) {
      inspectorEl.appendChild(el("p", { class: "inspector-empty", html:
        "Each step applies one ledger event. Here you will see the event and its <b>raw decoded envelope</b> exactly as the Host stored it." }));
      return;
    }
    var ev = EVENTS[position - 1];
    var actor = participant(ev.database, ev.envelope.participantUid);
    var json = JSON.stringify(ev.envelope, null, 2);
    var copyBtn = el("button", { type: "button", class: "copy-btn", text: "Copy", onclick: function () {
      var done = function () { copyBtn.textContent = "Copied"; setTimeout(function () { copyBtn.textContent = "Copy"; }, 1400); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(json).then(done, function () {});
    } });
    inspectorEl.appendChild(el("div", { class: "ev-head" }, [
      el("span", { class: "ev-index" }, [String(position), el("small", { text: " / " + EVENTS.length })]),
      el("span", { class: "ev-kind", text: ev.kind })
    ]));
    inspectorEl.appendChild(el("p", { class: "ev-summary", text: summary(ev) }));
    inspectorEl.appendChild(el("dl", { class: "ev-facts" }, [
      el("dt", { text: "Space" }), el("dd", { text: spaceRecord(ev.database, ev.spaceUid).name + " \u00b7 seq " + ev.seq }),
      el("dt", { text: "By" }), el("dd", { text: actor.displayName + " (" + (KIND_LABEL[actor.kind] || "system") + ")" }),
      el("dt", { text: "When" }), el("dd", {}, [timeLabel(ev.when), el("span", { class: "basis", text: ev.when.basis })]),
      el("dt", { text: "Source" }), el("dd", { text: DB[ev.database].label })
    ]));
    inspectorEl.appendChild(el("div", { class: "raw-head" }, [
      el("span", { class: "raw-title", text: "Raw envelope, decoded from protobuf (spaces.v1.EventEnvelope)" }), copyBtn
    ]));
    var pre = el("pre", { class: "json", tabindex: "0", "aria-label": "Raw decoded envelope" });
    pre.innerHTML = highlight(json);
    inspectorEl.appendChild(pre);
  }

  function escapeHtml(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
  function highlight(json) {
    return escapeHtml(json).replace(/("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
      function (m, str, colon, lit) {
        if (str) return colon ? '<span class="j-key">' + str + "</span>" + colon : '<span class="j-str">' + str + "</span>";
        if (lit) return '<span class="j-lit">' + m + "</span>";
        return '<span class="j-num">' + m + "</span>";
      });
  }

  /* ---------- static sections ---------- */

  function renderStats() {
    var built = document.getElementById("stats-built");
    BUILT.forEach(function (s) {
      built.appendChild(el("div", { class: "stat" }, [el("dt", { text: s.label }), el("dd", { text: s.value })]));
    });
    var people = uniqueParticipants();
    var humans = people.filter(function (p) { return !isAgent(p); }).length;
    var agents = people.length - humans;
    var synthetic = people.filter(function (p) { return !isAgent(p) && /synthetic/i.test(p.displayName); }).length;
    var asks = 0, answered = 0, agentReplies = 0;
    DATA.databases.forEach(function (d) {
      d.finalState.asks.forEach(function (a) { asks++; if (a.state === "ASK_STATE_ANSWERED") answered++; });
      d.finalState.turns.forEach(function (t) {
        var p = participant(d.id, t.participantUid);
        if (isAgent(p) && t.parts && t.parts.length) agentReplies++;
      });
    });
    var recorded = [
      { value: String(EVENTS.length), label: "ledger events, from first to last" },
      { value: String(people.length), label: "participants: " + (humans - synthetic) + " test owner, " + synthetic + " synthetic askers, " + agents + " echo agents" },
      { value: String(agentReplies), label: "agent replies, each repeating its input" },
      { value: "0", label: "users other than the developer", zero: true }
    ];
    var rec = document.getElementById("stats-recorded");
    recorded.forEach(function (s) {
      rec.appendChild(el("div", { class: "stat" + (s.zero ? " stat--zero" : "") }, [el("dt", { text: s.label }), el("dd", { text: s.value })]));
    });
  }

  function uniqueParticipants() {
    var seen = {}, out = [];
    DATA.databases.forEach(function (d) {
      d.participants.forEach(function (p) {
        if (!seen[p.participantUid]) { seen[p.participantUid] = true; out.push(Object.assign({ db: d.id }, p)); }
      });
    });
    return out;
  }

  function renderPeople() {
    var host = document.getElementById("people");
    uniqueParticipants().forEach(function (p) {
      var count = EVENTS.filter(function (e) { return e.envelope.participantUid === p.participantUid; }).length;
      var agent = isAgent(p);
      host.appendChild(el("div", { class: "person" }, [
        el("div", { class: "person-top" }, [
          el("div", { class: "avatar " + (agent ? "avatar--agent" : "avatar--human"), "aria-hidden": "true", text: initials(p.displayName) }),
          el("div", {}, [
            el("div", { class: "person-name", text: p.displayName }),
            el("div", { class: "person-kind person-kind--" + (agent ? "agent" : "human"), text: KIND_LABEL[p.kind] + " \u00b7 " + count + (count === 1 ? " event" : " events") })
          ])
        ]),
        el("p", { text: PEOPLE_NOTES[p.displayName] || "" }),
        el("span", { class: "uid", text: p.participantUid })
      ]));
    });
  }

  function renderTables() {
    var grid = document.getElementById("tables-grid");
    var tip = el("div", { class: "table-tip", "aria-live": "polite" });
    grid.parentNode.insertBefore(tip, grid.nextSibling);
    var used = DATA.tables.filter(function (t) { return t.rows > 0; }).length;
    var empty = DATA.tables.length - used;
    document.getElementById("tables-note").textContent =
      "The durable Host database: " + DATA.tables.length + " tables and " + DATA.about.indexCount + " indexes at schema version " +
      DATA.about.schemaVersion + ". Each square is a table. " + empty + " of them are empty in this snapshot. Hover or tap a square for its name.";
    DATA.tables.forEach(function (t) {
      var label = t.name + " \u2014 " + t.rows + (t.rows === 1 ? " row" : " rows");
      var sq = el("span", { class: "sq" + (t.rows > 0 ? " sq--used" : ""), role: "listitem", title: label, "aria-label": label, tabindex: "0" });
      var show = function () { tip.textContent = label; };
      sq.addEventListener("mouseenter", show); sq.addEventListener("focus", show); sq.addEventListener("click", show);
      grid.appendChild(sq);
    });
  }

  function renderStopped() {
    var host = document.getElementById("stopped");
    var durable = DB.durable;
    var last = EVENTS[EVENTS.length - 1];
    var pending = durable.finalState.asks.filter(function (a) { return a.state === "ASK_STATE_PENDING"; })[0];
    var queued = durable.finalState.turns.filter(function (t) { return t.status === "TURN_STATUS_QUEUED"; })[0];
    var queuedInput = queued && durable.finalState.turns.filter(function (t) { return t.turnUid === queued.rootTurnUid; })[0];
    host.appendChild(el("div", { class: "stop-card" }, [
      el("h3", { text: "The last event" }),
      el("p", {}, ["#" + EVENTS.length + ", " + last.kind + ", " + timeLabel(last.when) + ". No later event survives in these ledgers. The project was archived on 9 September 2026."])
    ]));
    if (pending) {
      var asker = participant("durable", pending.askingParticipantUid).displayName;
      host.appendChild(el("div", { class: "stop-card stop-card--stuck" }, [
        el("h3", { text: "A question nobody answered" }),
        el("p", {}, [asker + " asked ", el("span", { class: "quote", text: "\u201c" + pending.prompt + "\u201d" }),
          " Its turn is still running and the Ask is still pending."])
      ]));
    }
    if (queued) {
      host.appendChild(el("div", { class: "stop-card stop-card--stuck" }, [
        el("h3", { text: "A dispatch that never ran" }),
        el("p", {}, ["The message ", el("span", { class: "quote", text: "\u201c" + (queuedInput ? textOf(queuedInput.parts) : "") + "\u201d" }),
          " was queued for " + participant("durable", queued.participantUid).displayName +
          " and never started. The project's own acceptance notes kept it on purpose, as a reproduction of a bug fixed the same day."])
      ]));
    }
  }

  function renderAbout() {
    var a = DATA.about;
    var host = document.getElementById("about-body");
    var blocks = [
      ["What this is", a.description],
      ["Where it comes from", a.source + " The decoder and the build script are in replay/tools/."],
      ["Two databases", DB["before-reset"].description + " " + DB.durable.description +
        " A third copy, taken on 18 August after the reset, holds exactly the first eight durable events and adds nothing."],
      ["What is missing", "A few interactive checks on 21 August ran against throwaway copies of the database, and a signed build of the app ran in early September; those databases were deleted and are not reconstructed here. The project\u2019s 6 September review records that the signed build completed one on-device Foundation Models turn. Automated test suites create and destroy thousands of temporary databases; none of that is activity."],
      ["About the clock", a.clock],
      ["How it was reviewed", a.review + " " + a.additions]
    ];
    blocks.forEach(function (b) { host.appendChild(el("div", {}, [el("h3", { text: b[0] }), el("p", { text: b[1] })])); });
  }

  /* ---------- log ---------- */

  var logEl = document.getElementById("log");
  var logRows = [];
  function renderLog() {
    document.getElementById("log-title").textContent = "All " + EVENTS.length + " events";
    var lastDb = null;
    EVENTS.forEach(function (ev, i) {
      if (ev.database !== lastDb) {
        lastDb = ev.database;
        var d = DB[ev.database];
        logEl.appendChild(el("li", { class: "log-group", text: d.label + " \u2014 " + d.counts.events + " events" }));
      }
      var actor = participant(ev.database, ev.envelope.participantUid).displayName;
      var row = el("li", { class: "log-row" }, [
        el("button", { type: "button", onclick: function () { pause(); go(i + 1, true); scrollToPlayer(); } }, [
          el("span", { class: "log-n", text: String(i + 1) }),
          el("span", { class: "log-day", text: dayLabel(ev.when.day) }),
          el("span", { class: "log-kind", text: ev.kind }),
          el("span", { class: "log-space", text: spaceRecord(ev.database, ev.spaceUid).name }),
          el("span", { class: "log-actor", text: actor })
        ])
      ]);
      logRows.push(row);
      logEl.appendChild(row);
    });
  }
  function scrollToPlayer() {
    var p = document.querySelector(".player");
    if (p) p.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
  }

  /* ---------- transport ---------- */

  var position = 0;
  var playing = false;
  var timer = null;
  var scrubber = document.getElementById("scrubber");
  var playBtn = document.getElementById("btn-play");
  var posLabel = document.getElementById("position-label");
  var speedSel = document.getElementById("speed");

  function setupScrubber() {
    scrubber.max = String(EVENTS.length);
    var marks = document.getElementById("scrub-marks");
    var lastDay = null, lastDb = null;
    EVENTS.forEach(function (ev, i) {
      var isReset = lastDb !== null && ev.database !== lastDb;
      if (isReset || ev.when.day !== lastDay) {
        // Event i becomes visible at scrubber value i + 1; mark the gap before it.
        var frac = (i + 0.5) / EVENTS.length;
        marks.appendChild(el("div", {
          class: "scrub-mark" + (isReset ? " scrub-mark--reset" : ""),
          style: "left: calc(8px + (100% - 16px) * " + frac.toFixed(4) + ")"
        }, [el("span", { text: isReset ? "reset" : dayLabel(ev.when.day) })]));
      }
      lastDay = ev.when.day; lastDb = ev.database;
    });
  }

  function go(p, animate) {
    position = Math.max(0, Math.min(EVENTS.length, p));
    var state = stateAt(position);
    renderRoom(position, state, animate);
    renderInspector(position);
    scrubber.value = String(position);
    scrubber.style.setProperty("--fill", (position / EVENTS.length) * 100 + "%");
    scrubber.setAttribute("aria-valuetext", position === 0 ? "Before the first event" : "Event " + position + " of " + EVENTS.length);
    posLabel.textContent = position === 0
      ? "Before the first event \u00b7 " + EVENTS.length + " to come"
      : "Event " + position + " of " + EVENTS.length + " \u00b7 " + timeLabel(EVENTS[position - 1].when);
    logRows.forEach(function (r, i) {
      r.classList.toggle("is-current", i === position - 1);
      r.classList.toggle("is-future", i >= position);
    });
    try { history.replaceState(null, "", position ? "#e=" + position : location.pathname + location.search); } catch (e) { /* file:// may refuse */ }
  }

  function delayFor(next) {
    var speed = Number(speedSel.value) || 1;
    var base = 1500;
    var ev = EVENTS[next];
    var prev = EVENTS[next - 1];
    if (ev && prev && (ev.when.day !== prev.when.day || ev.database !== prev.database)) base = 2600;
    if (ev && ev.kind === "partDelta") base = 1100;
    return base / speed;
  }

  function tick() {
    if (position >= EVENTS.length) { pause(); return; }
    go(position + 1, true);
    if (position >= EVENTS.length) { pause(); return; }
    timer = setTimeout(tick, delayFor(position));
  }

  function play() {
    if (playing) return;
    if (position >= EVENTS.length) go(0, false);
    playing = true;
    document.body.classList.add("is-playing");
    playBtn.setAttribute("aria-label", "Pause");
    timer = setTimeout(tick, position === 0 ? 300 : 500);
  }
  function pause() {
    playing = false;
    clearTimeout(timer);
    document.body.classList.remove("is-playing");
    playBtn.setAttribute("aria-label", "Play");
  }

  playBtn.addEventListener("click", function () { playing ? pause() : play(); });
  document.getElementById("btn-prev").addEventListener("click", function () { pause(); go(position - 1, true); });
  document.getElementById("btn-next").addEventListener("click", function () { pause(); go(position + 1, true); });
  document.getElementById("btn-start").addEventListener("click", function () { pause(); go(0, false); });
  document.getElementById("btn-end").addEventListener("click", function () { pause(); go(EVENTS.length, true); });
  scrubber.addEventListener("input", function () { pause(); go(Number(scrubber.value), false); });

  document.addEventListener("keydown", function (e) {
    var t = e.target;
    if (t && (t.tagName === "INPUT" && t.type !== "range" || t.tagName === "SELECT" || t.tagName === "TEXTAREA")) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === " " && !(t && t.tagName === "BUTTON")) { e.preventDefault(); playing ? pause() : play(); }
    else if (e.key === "ArrowRight" && t !== scrubber) { e.preventDefault(); pause(); go(position + 1, true); }
    else if (e.key === "ArrowLeft" && t !== scrubber) { e.preventDefault(); pause(); go(position - 1, true); }
    else if (e.key === "Home") { pause(); go(0, false); }
    else if (e.key === "End") { pause(); go(EVENTS.length, true); }
  });

  /* ---------- theme ---------- */

  var themeBtn = document.getElementById("theme-toggle");
  var THEMES = ["auto", "light", "dark"];
  function readTheme() { try { return localStorage.getItem("spaceskit-replay-theme") || "auto"; } catch (e) { return "auto"; } }
  function applyTheme(t) {
    if (t === "auto") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", t);
    themeBtn.querySelector(".theme-label").textContent = t[0].toUpperCase() + t.slice(1);
    themeBtn.setAttribute("aria-label", "Colour theme: " + (t === "auto" ? "automatic" : t));
  }
  themeBtn.addEventListener("click", function () {
    var next = THEMES[(THEMES.indexOf(readTheme()) + 1) % THEMES.length];
    try { localStorage.setItem("spaceskit-replay-theme", next); } catch (e) { /* private mode */ }
    applyTheme(next);
  });
  applyTheme(readTheme());

  /* ---------- start ---------- */

  renderStats();
  renderPeople();
  renderTables();
  renderStopped();
  renderAbout();
  renderLog();
  setupScrubber();

  var m = /#e=(\d+)/.exec(location.hash);
  go(m ? Number(m[1]) : 0, false);
})();
