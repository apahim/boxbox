/* Track DNA card section (reference-lap methodology).
 *
 * Fetches /api/tracks/<id>/dna and renders the card for someone
 * learning the track: the interpretation block (headline, chips,
 * blurb), driving notes (corner-by-corner, human units), the lap
 * strip (the circuit unrolled) and the corner table (apex speeds).
 * The technical layers — DNA fingerprint radar and the full
 * dimension table — live in a collapsed Details section.
 *
 * The reference lap replays as a sighting lap: a dot painted on a
 * canvas over the page's single MapKit map (pixel-exact on the line,
 * same approach as the race-line analysis) at lap-time pace, with the
 * the camera dropped to a close follow altitude; synced cursors
 * sweep the lap strip and the elevation profile, corner blocks
 * light as they are passed, and a live callout names the current
 * or next turn with BRAKE flashes before braking zones. The lap
 * strip doubles as the player timeline — click or drag it to scrub
 * the lap forwards and backwards — and the replay runs at 2× by
 * default.
 *
 * Cross-linking: hovering a driving note, lap-strip segment or
 * corner-table row highlights the matching arc on the map — for
 * as long as the hover lasts — and lights the same turn
 * everywhere it appears.
 *
 * The template provides the slots this renders into: #dna-player
 * (replay controls, the lap strip as the scrubber and the elevation
 * profile, under the sticky map so the player sits next to the map
 * it drives), #dna-main (score, summary, driving notes) beside the
 * map, and #dna-lower (corner table, collapsed details) below. A
 * loading skeleton shows after 200ms; a track without a card gets a
 * quiet notice and a failed fetch an inline warning.
 */
window.TrackDNA = (function() {
    var container = null;
    var mainSlot = null;         // #dna-main (or the container itself)
    var lowerSlot = null;        // #dna-lower, when the template has one
    var playerSlot = null;       // #dna-player, under the map — the
                                 // replay controls + scrubber live
                                 // next to the map they drive
    var trackId = null;
    var card = null;
    var userBestLap = null;
    var compareSessionId = null;   // user's best session here -> raceline

    var stripCursor = null;      // lap-strip replay cursor element
    // replay defaults to 2×: 1× crawls at kart pace
    var replay = { raf: null, playing: false, speed: 2,
                   canvas: null,
                   dot: { visible: false, lat: null, lon: null },
                   played: 0, t0: 0, btn: null, map: null };

    /* the elevation profile rides the player too: its Plotly chart
     * (trace 1 is the cursor marker) tracks the current lap position
     * while the sighting lap plays or the strip is scrubbed */
    var elevationChart = null;
    var elevationPoints = null;
    var elevationLastUpdate = 0;

    /* the follow-cam altitude during the sighting lap (metres above
     * ground). The map's default camera floor (250 m) is a whole-track
     * overview — far too high to ride along — so the range is widened
     * and the camera drops to this for the replay. */
    var FOLLOW_CAMERA_M = 60;
    var hoverOverlay = null;     // persistent hover arc on the map
    var hoverGen = 0;            // guards async races on hover changes

    var STRIP_W = 1000;          // strip viewBox width
    var CORNER_COLORS = { slow: "#e74c3c", medium: "#f39c12",
                          fast: "#2ecc71" };

    function api(path) {
        return fetch("/api/tracks/" + trackId + path,
                     { credentials: "same-origin" })
            .then(function(r) {
                if (!r.ok) throw new Error("HTTP " + r.status);
                return r.json();
            });
    }

    function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }

    function svgEl(tag, attrs) {
        var node = document.createElementNS(
            "http://www.w3.org/2000/svg", tag);
        for (var k in attrs) node.setAttribute(k, attrs[k]);
        return node;
    }

    function hint(parent, text) {
        parent.appendChild(el("div", "text-muted", text));
    }

    function fmt(value, unit) {
        if (value === null || value === undefined) return "—";
        return (typeof value === "number" ? +value.toFixed(2) : value)
            + (unit || "");
    }

    function fmtLap(t) {
        if (t === null || t === undefined) return "—";
        var m = Math.floor(t / 60);
        var s = t - 60 * m;
        return m + ":" + (s < 10 ? "0" : "") + s.toFixed(3);
    }

    /* s -> {lat, lon} by linear interpolation on the stored trajectory
     * (points are [[s, lat, lon], ...], monotone s). */
    function trajAt(points, s) {
        if (!points || !points.length) return null;
        var last = points[points.length - 1];
        if (s <= points[0][0])
            return { lat: points[0][1], lon: points[0][2] };
        if (s >= last[0]) return { lat: last[1], lon: last[2] };
        var lo = 0, hi = points.length - 1;
        while (hi - lo > 1) {
            var mid = (lo + hi) >> 1;
            if (points[mid][0] <= s) lo = mid; else hi = mid;
        }
        var a = points[lo], b = points[hi];
        var frac = (s - a[0]) / (b[0] - a[0]);
        return { lat: a[1] + frac * (b[1] - a[1]),
                 lon: a[2] + frac * (b[2] - a[2]) };
    }

    function withTrackMap(fn) {
        if (!window.BBTrackMapPromise) return;
        window.BBTrackMapPromise.then(function(tm) { fn(tm); });
    }

    function pulseAt(pos) {
        if (!pos) return;
        withTrackMap(function(tm) {
            if (tm.pulse) tm.pulse(pos.lat, pos.lon);
        });
    }

    /* Persistent hover highlight: draw an arc of the reference
     * trajectory between two lap-frame s positions (metres). Stays
     * on until the next highlight or clearHoverHighlight(). */
    function highlightArc(sFrom, sTo) {
        clearHoverHighlight();
        var traj = card && card.support && card.support.trajectory;
        if (!traj || !traj.points || !(traj.length_m > 0)) return;
        if (!isFinite(sFrom) || !isFinite(sTo)) return;
        var gen = hoverGen;      // current value, set by the clear above
        withTrackMap(function(tm) {
            if (gen !== hoverGen || !tm.addPolyline || !tm.remove) return;
            var L = traj.length_m;
            var a = ((sFrom % L) + L) % L, b = ((sTo % L) + L) % L;
            var pts = traj.points.filter(function(p) {
                var s = ((p[0] % L) + L) % L;
                return a <= b ? (s >= a && s <= b) : (s >= a || s <= b);
            });
            if (pts.length < 2) return;
            var coords = pts.map(function(p) {
                return new mapkit.Coordinate(p[1], p[2]);
            });
            var ov = tm.addPolyline(coords, { lineWidth: 6,
                strokeColor: "#f59e0b", strokeOpacity: 0.95 });
            if (gen !== hoverGen) { tm.remove(ov); return; }
            hoverOverlay = ov;
        });
    }

    function clearHoverHighlight() {
        hoverGen++;
        var ov = hoverOverlay;
        hoverOverlay = null;
        if (ov) withTrackMap(function(tm) {
            if (tm.remove) tm.remove(ov);
        });
    }

    // the arc of a consensus corner, by its 1-based turn number
    function highlightTurnArc(turn) {
        var corners = ((card.support || {}).consensus || {}).corners || [];
        var c = corners[turn - 1];
        if (c) highlightArc(c.s_start, c.s_end);
    }

    // highlight one turn everywhere it appears: corner-table row,
    // lap-strip segment, driving note
    function highlightTurn(turn, on) {
        var row = document.getElementById("dna-corner-" + turn);
        if (row) row.classList.toggle("table-active", on);
        var note = document.getElementById("dna-note-" + turn);
        if (note) note.classList.toggle("dna-note-active", on);
        document.querySelectorAll(
            '.strip-seg[data-type="corner"][data-index="' + turn + '"]')
            .forEach(function(seg) {
                seg.classList.toggle("strip-hi", on);
            });
    }

    // ---- interpretation block ------------------------------------------------------

    function renderSummary(body, card) {
        var sum = card.summary;
        if (!sum) return;
        var block = el("div", "dna-summary mb-3");
        if (sum.headline) {
            block.appendChild(el("div", "dna-headline", sum.headline));
        }
        if (sum.chips && sum.chips.length) {
            var chips = el("div", "d-flex flex-wrap gap-1 mt-2");
            sum.chips.forEach(function(text) {
                chips.appendChild(el("span",
                    "badge bg-secondary-subtle text-secondary-emphasis "
                    + "border border-secondary-subtle dna-chip", text));
            });
            block.appendChild(chips);
        }
        if (sum.blurb) {
            block.appendChild(el("div", "dna-blurb mt-2", sum.blurb));
        }
        body.appendChild(block);
    }

    // ---- you vs the reference lap --------------------------------------------------

    function renderComparison(meta, card) {
        var lap = card.dataset && card.dataset.lap_time_s;
        if (!lap || !userBestLap) return;
        var deltaPct = (userBestLap - lap) / lap * 100.0;
        var line = el("div",
            deltaPct <= 0 ? "text-success" : "text-warning");
        line.textContent = "Reference " + lap.toFixed(2) + "s · your best "
            + fmtLap(userBestLap) + " ("
            + (deltaPct <= 0 ? "" : "+") + deltaPct.toFixed(1) + "%)";
        meta.appendChild(line);
    }

    // ---- driving notes: the track, taught corner by corner --------------------------

    function renderDrivingNotes(body, card) {
        var notes = card.driving_notes || [];
        if (!notes.length) return;

        var holder = el("div");
        body.appendChild(holder);
        holder.appendChild(el("h6", "mt-3 mb-2", "Driving notes"));

        var list = el("div", "dna-notes");
        holder.appendChild(list);
        notes.forEach(function(n) {
            var item = el("div", "dna-note");
            item.id = "dna-note-" + n.turn;
            item.appendChild(el("div", "dna-note-title", n.title));
            if (n.note) {
                item.appendChild(el("div", "dna-note-text", n.note));
            }
            item.addEventListener("mouseenter", function() {
                highlightTurnArc(n.turn);
                highlightTurn(n.turn, true);
            });
            item.addEventListener("mouseleave", function() {
                clearHoverHighlight();
                highlightTurn(n.turn, false);
            });
            list.appendChild(item);
        });
    }

    // ---- lap strip: the circuit unrolled --------------------------------------------

    function stripX(s, lengthM) {
        var wrapped = ((s % lengthM) + lengthM) % lengthM;
        return wrapped / lengthM * STRIP_W;
    }

    function stripRect(svg, x1, x2, y, h, fill, opacity, data) {
        // a segment may wrap s=0: split into [x1, W] and [0, x2]
        var spans = x2 > x1 ? [[x1, x2]] : [[x1, STRIP_W], [0, x2]];
        var rects = [];
        spans.forEach(function(span) {
            if (span[1] - span[0] < 0.5) return;
            var rect = svgEl("rect", {
                x: span[0].toFixed(1), y: y,
                width: (span[1] - span[0]).toFixed(1),
                height: h, rx: 2, fill: fill, opacity: opacity,
                "class": "strip-seg" });
            for (var k in data) rect.dataset[k] = data[k];
            svg.appendChild(rect);
            rects.push(rect);
        });
        return rects;
    }

    function renderLapStrip(body, card) {
        var traj = card.support && card.support.trajectory;
        var corners = (card.support.consensus
            && card.support.consensus.corners) || [];
        var braking = card.support.braking || {};
        var zones = braking.zones || [];
        var minors = braking.minor_zones || [];
        if (!traj || !traj.points || !traj.points.length
            || !(traj.length_m > 0)) return;
        var L = traj.length_m;

        var holder = el("div");
        body.appendChild(holder);
        holder.appendChild(el("div", "dna-strip-hint",
            "Lap timeline · click or drag to scrub"));

        var strip = el("div", "dna-strip");
        holder.appendChild(strip);

        var svg = svgEl("svg", { viewBox: "0 0 " + STRIP_W + " 60",
            preserveAspectRatio: "none" });
        strip.appendChild(svg);

        // base band: the straights
        svg.appendChild(svgEl("rect", {
            x: 0, y: 24, width: STRIP_W, height: 12, rx: 3,
            fill: "rgba(128,128,128,0.22)" }));

        // S/F line at s=0
        svg.appendChild(svgEl("line", {
            x1: 0.5, y1: 12, x2: 0.5, y2: 48,
            stroke: "#2ecc71", "stroke-width": 2, "stroke-dasharray": "4 3",
            "vector-effect": "non-scaling-stroke" }));

        var labels = el("div");
        labels.style.position = "absolute";
        labels.style.inset = "0";
        strip.appendChild(labels);

        function label(text, s, cls) {
            var node = el("span", "strip-label " + cls, text);
            node.style.left = (stripX(s, L) / STRIP_W * 100) + "%";
            labels.appendChild(node);
        }

        function wireCornerHover(node, turn) {
            node.addEventListener("mouseenter", function() {
                highlightTurnArc(turn);
                highlightTurn(turn, true);
            });
            node.addEventListener("mouseleave", function() {
                clearHoverHighlight();
                highlightTurn(turn, false);
            });
        }

        function wireZoneHover(node, zone) {
            node.addEventListener("mouseenter", function() {
                // peak speed -> slowest point: the braking portion
                highlightArc(
                    isFinite(zone.s_peak) ? zone.s_peak
                        : zone.s_trough - 30,
                    zone.s_trough);
            });
            node.addEventListener("mouseleave", clearHoverHighlight);
        }

        // corner blocks, colored by class
        corners.forEach(function(c, i) {
            var color = CORNER_COLORS[c.class] || "#f39c12";
            var x1 = stripX(c.s_start, L), x2 = stripX(c.s_end, L);
            var blocks = stripRect(svg, x1, x2, 20, 20, color, 0.8,
                { type: "corner", index: i + 1 });
            blocks.forEach(function(node) {
                wireCornerHover(node, i + 1);
            });
            label("T" + (i + 1), c.s_apex, "corner d-none d-sm-block");
        });

        // braking zones: intensity markers at s_trough
        function zoneMarker(z, i, minor) {
            var x = stripX(z.s_trough, L);
            var w = Math.max(5, (z.reduction_pct || 30) / 100 * 22);
            var rect = svgEl("rect", {
                x: (x - w / 2).toFixed(1), y: 8, width: w.toFixed(1),
                height: 44, rx: 3,
                fill: minor ? "#e67e22" : "#e74c3c",
                opacity: minor ? 0.35 : 0.55,
                "class": "strip-seg" });
            rect.dataset.type = "zone";
            svg.appendChild(rect);
            wireZoneHover(rect, z);
            if (!minor) label("B" + (i + 1), z.s_trough, "zone");
        }
        zones.forEach(function(z, i) { zoneMarker(z, i, false); });
        minors.forEach(function(z) { zoneMarker(z, -1, true); });

        // replay cursor (positioned by the replay loop)
        stripCursor = el("div", "dna-strip-cursor");
        strip.appendChild(stripCursor);

        // the strip doubles as the player timeline: click or
        // press-and-drag to move the sighting lap forwards and
        // backwards (below the driving notes, where the eye already
        // is while reading them)
        var scrubbing = false;
        function scrubS(e) {
            var rect = strip.getBoundingClientRect();
            var frac = (e.clientX - rect.left) / rect.width;
            frac = Math.max(0.0, Math.min(1.0, frac));
            return frac * L;
        }
        strip.addEventListener("pointerdown", function(e) {
            if (e.button !== undefined && e.button !== 0) return;
            scrubbing = true;
            try { strip.setPointerCapture(e.pointerId); } catch (err) {}
            seekTo(scrubS(e));
            e.preventDefault();
        });
        strip.addEventListener("pointermove", function(e) {
            if (scrubbing) seekTo(scrubS(e));
        });
        var endScrub = function() { scrubbing = false; };
        strip.addEventListener("pointerup", endScrub);
        strip.addEventListener("pointercancel", endScrub);
    }

    // ---- DNA fingerprint radar -------------------------------------------------------

    function renderRadar(body, card) {
        var dims = (card.dimensions || []).filter(function(d) {
            return d.score !== null && d.score !== undefined;
        });
        if (dims.length < 3) return;      // not enough axes to read
        var chartDiv = el("div", "dna-radar");
        chartDiv.style.height = "300px";
        body.appendChild(chartDiv);
        var r = dims.map(function(d) { return d.score; });
        var theta = dims.map(function(d) { return d.display; });
        r.push(r[0]); theta.push(theta[0]);
        Plotly.react(chartDiv, [{
            type: "scatterpolar", r: r, theta: theta, fill: "toself",
            line: { color: "#3b82f6", width: 2 },
            marker: { size: 4, color: "#3b82f6" },
            hovertemplate: "%{theta}: %{r:.1f}/10<extra></extra>"
        }], {
            polar: {
                bgcolor: "transparent",
                radialaxis: { range: [0, 10], showticklabels: false,
                              gridcolor: "rgba(128,128,128,0.15)" },
                angularaxis: { direction: "clockwise", rotation: 90,
                               gridcolor: "rgba(128,128,128,0.15)",
                               tickfont: { size: 9 } }
            },
            margin: { l: 70, r: 70, t: 30, b: 30 },
            paper_bgcolor: "transparent",
            font: { size: 10, color: "#adb5bd" },
            showlegend: false
        }, { displayModeBar: false, responsive: true });
    }

    // ---- Details (collapsed): fingerprint radar + full dimension table ---------------

    function renderDetails(body, card) {
        var toggle = el("button",
            "btn btn-sm btn-outline-secondary mt-3 mb-2");
        toggle.type = "button";
        toggle.setAttribute("data-bs-toggle", "collapse");
        toggle.setAttribute("data-bs-target", "#dna-details");
        toggle.setAttribute("aria-expanded", "false");
        toggle.innerHTML = '<i class="bi bi-sliders"></i> Details';
        body.appendChild(toggle);

        var col = el("div", "collapse");
        col.id = "dna-details";
        body.appendChild(col);

        // the fingerprint radar lives in here — analyst material,
        // out of the learner's way. There is deliberately no
        // "overall score" anywhere in the UI: the dimensions pull
        // in different interpretive directions (longer AND more
        // corners both score up), so their weighted mean answers
        // no user question. The per-dimension labels below carry
        // the character; overall_score stays in the API payload.
        loadPlotly(function() { renderRadar(col, card); }, col);

        var wrap = el("div", "table-responsive");
        var table = el("table", "table table-hover table-sm mb-0");
        var thead = el("thead");
        thead.innerHTML = "<tr><th>Dimension</th><th>Value</th>"
            + "<th>Character</th><th>Score</th></tr>";
        table.appendChild(thead);
        var tbody = el("tbody");
        card.dimensions.forEach(function(dim) {
            var tr = el("tr");
            tr.appendChild(el("td", null, dim.display));
            tr.appendChild(el("td", null, fmt(dim.value, dim.unit)));
            tr.appendChild(el("td", "text-muted", dim.class || "—"));
            var score = dim.score === null || dim.score === undefined
                ? "—" : dim.score.toFixed(1) + "/10";
            tr.appendChild(el("td", null, score));
            tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        wrap.appendChild(table);
        col.appendChild(wrap);
    }

    // ---- corner table -----------------------------------------------------------------

    function renderCorners(body, card) {
        var corners = card.support && card.support.consensus
            && card.support.consensus.corners;
        if (!corners || !corners.length) return;
        var holder = el("div");
        body.appendChild(holder);
        holder.appendChild(el("h6", "mt-3 mb-2", "Corners"));
        var wrap = el("div", "table-responsive");
        var table = el("table", "table table-hover table-sm mb-0");
        var thead = el("thead");
        thead.innerHTML = "<tr><th>Turn</th><th>Type</th>"
            + "<th>Apex speed</th><th>Side</th></tr>";
        table.appendChild(thead);
        var tbody = el("tbody");
        corners.forEach(function(c, i) {
            var tr = el("tr");
            tr.id = "dna-corner-" + (i + 1);
            tr.appendChild(el("td", null, "Turn " + (i + 1)));
            tr.appendChild(el("td", null, c.class || "—"));
            tr.appendChild(el("td", null,
                c.apex_speed_kmh
                    ? "~" + Math.round(c.apex_speed_kmh) + " km/h"
                    : "—"));
            tr.appendChild(el("td", null, c.sign < 0 ? "Right" : "Left"));
            // hovering the row highlights the corner's arc on the map
            // and lights the same turn in the notes and the strip
            tr.addEventListener("mouseenter", function() {
                highlightTurnArc(i + 1);
                highlightTurn(i + 1, true);
            });
            tr.addEventListener("mouseleave", function() {
                clearHoverHighlight();
                highlightTurn(i + 1, false);
            });
            tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        wrap.appendChild(table);
        holder.appendChild(wrap);
    }

    // ---- map overlays: trajectory + corner markers on the page map ---------------

    function addDnaOverlays(card) {
        var traj = card.support && card.support.trajectory;
        if (!traj || !traj.points || !traj.points.length) return;
        withTrackMap(function(tm) {
            var pts = traj.points;

            /* the reference lap's line, loop closed implicitly. With
             * the long-G channel each segment is coloured by
             * longitudinal acceleration — red under braking, green
             * under acceleration, the same RdYlGn scale the lap
             * deep-dive's Braking & Acceleration map uses. This
             * replaced the B#/b# zone-marker labels: zone troughs
             * localise imprecisely, and the coloured line tells the
             * same story continuously. Cards without the channel
             * (pre-2.2) fall back to a plain blue line. */
            var lg = traj.long_g;
            var absmax = traj.long_g_absmax;
            if (lg && lg.length === pts.length && absmax > 0
                    && window.MapHelpers
                    && MapHelpers.colorscaleRGB) {
                var toCoord = function(p) {
                    return new mapkit.Coordinate(p[1], p[2]);
                };
                for (var i = 0; i < pts.length; i++) {
                    var j = (i + 1) % pts.length;
                    var g = (lg[i] + lg[j]) / 2;
                    var frac = Math.max(0.0, Math.min(1.0,
                        0.5 + g / (2.0 * absmax)));
                    var rgb = MapHelpers.colorscaleRGB("RdYlGn", frac);
                    tm.addPolyline([toCoord(pts[i]), toCoord(pts[j])], {
                        lineWidth: 4,
                        strokeColor: "rgb(" + rgb[0] + "," + rgb[1]
                            + "," + rgb[2] + ")",
                        strokeOpacity: 0.95 });
                }
            } else {
                var coords = pts.map(function(p) {
                    return new mapkit.Coordinate(p[1], p[2]);
                });
                coords.push(coords[0]);
                tm.addPolyline(coords, { lineWidth: 3,
                    strokeColor: "#3b82f6", strokeOpacity: 0.95 });
            }

            // corner markers at the apexes: the same T1..Tn the
            // driving notes, lap strip and corner table use, colored
            // by speed class (the manual gates stay off this map)
            var corners = (card.support.consensus || {}).corners || [];
            corners.forEach(function(c, i) {
                var pos = trajAt(traj.points, c.s_apex);
                if (!pos) return;
                var side = c.sign < 0 ? "right" : "left";
                var title = "Turn " + (i + 1) + " — "
                    + (c.class || "corner") + " " + side;
                if (c.apex_speed_kmh)
                    title += " · ~" + Math.round(c.apex_speed_kmh)
                        + " km/h";
                tm.addLabel(new mapkit.Coordinate(pos.lat, pos.lon),
                    "T" + (i + 1),
                    CORNER_COLORS[c.class] || "#3498db", title);
            });

            tm.refit(traj.points.map(function(p) {
                return { lat: p[1], lon: p[2] };
            }));
        });
    }

    // ---- reference-lap replay ---------------------------------------------------------

    function renderReplayControls(body, card) {
        var lap = card.dataset && card.dataset.lap_time_s;
        var traj = card.support && card.support.trajectory;
        var canReplay = !!(lap && traj && traj.points.length
            && window.BBTrackMapPromise);

        var wrap = el("div",
            "d-flex align-items-center gap-2 flex-wrap dna-controls");
        var btn = el("button", "btn btn-sm "
            + (canReplay ? "btn-outline-warning" : "btn-outline-secondary"));
        btn.type = "button";
        btn.disabled = !canReplay;
        btn.innerHTML = '<i class="bi bi-play-fill"></i> Replay reference lap';
        if (!canReplay) btn.title = "Needs a map and a stored lap time";
        wrap.appendChild(btn);
        replay.btn = btn;

        var speed = el("select", "form-select form-select-sm");
        speed.style.width = "auto";
        [[1, "1×"], [2, "2×"], [4, "4×"]].forEach(function(opt) {
            var o = el("option", null, opt[1]);
            o.value = String(opt[0]);
            speed.appendChild(o);
        });
        speed.value = String(replay.speed);      // default 2×
        speed.addEventListener("change", function() {
            // restart the elapsed clock at the current position
            if (replay.playing) {
                replay.played = currentReplayElapsed();
                replay.t0 = performance.now();
            }
            replay.speed = parseInt(speed.value, 10);
        });
        wrap.appendChild(speed);
        if (!canReplay) speed.disabled = true;

        // live callout while the sighting lap plays ("Turn 3 —
        // medium left · ~52 km/h", BRAKE before zone troughs)
        var callout = el("div", "dna-callout");
        wrap.appendChild(callout);
        replay.callout = callout;

        // where am I losing time? — straight into the raceline tool
        if (compareSessionId) {
            var link = el("a", "btn btn-sm btn-outline-primary");
            link.href = "/dashboard/" + compareSessionId + "#raceline";
            link.innerHTML = '<i class="bi bi-signpost-split"></i>'
                + ' Compare your laps to this reference';
            wrap.appendChild(link);
        }

        body.appendChild(wrap);

        btn.addEventListener("click", function() { toggleReplay(); });
    }

    function setMapInteraction(map, enabled) {
        if (!map) return;
        // page-scroll stays clean either way: pan is press-to-unlock
        // (see the track-detail template). The replay locks it
        // outright so the follow-cam is not fought; it re-locks
        // until the next press on the map.
        map.isZoomEnabled = enabled;
        map.isRotationEnabled = enabled;
        if (!enabled) map.isScrollEnabled = false;
    }

    function currentReplayElapsed() {
        if (!replay.playing) return replay.played;
        return replay.played + (performance.now() - replay.t0) / 1000
            * replay.speed;
    }

    function toggleReplay() {
        if (replay.playing) {
            replay.played = currentReplayElapsed();
            replay.playing = false;
            cancelAnimationFrame(replay.raf);
            setMapInteraction(replay.map, true);
            replay.btn.innerHTML = '<i class="bi bi-play-fill"></i>'
                + ' Resume';
            return;
        }
        startReplay();
    }

    /* ---- the replay dot: a canvas over the map ------------------------
     *
     * Drawn exactly like the race-line analysis dot — projected with
     * convertCoordinateToPointOnPage and painted with ctx.arc — so it
     * lands pixel-exact on the trajectory. A mapkit.Annotation would
     * anchor its element at the bottom centre, floating the dot off
     * the racing line. */
    function ensureReplayLayer(tm) {
        if (replay.canvas || !tm.map) return;
        var container = document.getElementById("map-container");
        if (!container) return;
        var canvas = document.createElement("canvas");
        canvas.className = "dna-replay-canvas";
        container.appendChild(canvas);
        replay.canvas = canvas;
        replay.map = tm.map;
        // the dot must follow the map: press-to-pan, refits, window
        // scroll and resize all move it under the canvas
        var redraw = function() { drawReplayDot(); };
        tm.map.addEventListener("region-change-end", redraw);
        window.addEventListener("resize", redraw);
        window.addEventListener("scroll", redraw, true);
    }

    function drawReplayDot() {
        var canvas = replay.canvas;
        if (!canvas || !replay.map) return;
        var dpr = window.devicePixelRatio || 1;
        var rect = canvas.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        canvas.width = rect.width * dpr;
        canvas.height = rect.height * dpr;
        var ctx = canvas.getContext("2d");
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, rect.width, rect.height);
        if (!replay.dot.visible || replay.dot.lat === null) return;
        var pt = replay.map.convertCoordinateToPointOnPage(
            new mapkit.Coordinate(replay.dot.lat, replay.dot.lon));
        if (!pt) return;
        var x = pt.x - rect.left - window.scrollX;
        var y = pt.y - rect.top - window.scrollY;
        if (x < -20 || y < -20 || x > rect.width + 20
                || y > rect.height + 20) return;
        ctx.beginPath();
        ctx.arc(x, y, 7, 0, 6.283);
        ctx.fillStyle = "#f59e0b";
        ctx.shadowColor = "rgba(245,158,11,0.95)";
        ctx.shadowBlur = 10;
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#fff";
        ctx.stroke();
    }

    /* seek the sighting lap to a lap-frame s position — the lap strip
     * doubles as the player timeline. Moves the dot, cursor, callout
     * and passed marks; the clock continues from there whether the
     * replay is playing or paused. */
    function seekTo(s) {
        var lap = card.dataset && card.dataset.lap_time_s;
        var traj = card.support && card.support.trajectory;
        if (!lap || !traj || !traj.points.length
                || !(traj.length_m > 0)) return;
        var L = traj.length_m;
        s = Math.max(0.0, Math.min(L, s));
        replay.played = s / L * lap;
        replay.t0 = performance.now();
        withTrackMap(function(tm) {
            ensureReplayLayer(tm);
            replay.dot.visible = true;
            var pos = trajAt(traj.points, s);
            if (pos) {
                replay.dot.lat = pos.lat;
                replay.dot.lon = pos.lon;
                drawReplayDot();
                // the camera rides along with the timeline, playing
                // or paused — that is the point of scrubbing
                tm.map.setCenterAnimated(
                    new mapkit.Coordinate(pos.lat, pos.lon), false);
            }
        });
        if (stripCursor) {
            stripCursor.style.display = "block";
            stripCursor.style.left = (s / L * 100) + "%";
        }
        updateCallout(s);
        markPassed(s);
        updateElevationCursor(s, true);
        if (!replay.playing && replay.btn) {
            replay.btn.innerHTML = '<i class="bi bi-play-fill"></i>'
                + ' Play from here';
        }
    }

    function setCallout(text, brake) {
        if (!replay.callout) return;
        replay.callout.textContent = text || "";
        replay.callout.classList.toggle("dna-callout-brake", !!brake);
    }

    /* the sighting-lap commentary: name the corner we are in, or the
     * one coming up, with a BRAKE flash when a zone trough is close */
    function updateCallout(s) {
        var support = card.support || {};
        var consensus = support.consensus || {};
        var corners = consensus.corners || [];
        var zones = (support.braking || {}).zones || [];
        var L = (support.trajectory || {}).length_m || 0;
        if (!corners.length || !L) { setCallout(""); return; }

        var wrapped = ((s % L) + L) % L;
        var i, c, start, end, inside;

        // inside a corner right now?
        for (i = 0; i < corners.length; i++) {
            c = corners[i];
            start = ((c.s_start % L) + L) % L;
            end = ((c.s_end % L) + L) % L;
            inside = start <= end
                ? (wrapped >= start && wrapped <= end)
                : (wrapped >= start || wrapped <= end);
            if (inside) {
                var side = c.sign < 0 ? "right" : "left";
                var text = "Turn " + (i + 1) + " — "
                    + (c.class || "corner") + " " + side;
                if (c.apex_speed_kmh)
                    text += " · ~" + Math.round(c.apex_speed_kmh)
                        + " km/h";
                setCallout(text, false);
                return;
            }
        }

        // between corners: the next one by apex
        var best = Infinity, nextIdx = -1;
        for (i = 0; i < corners.length; i++) {
            var d = ((corners[i].s_apex % L) + L) % L - wrapped;
            if (d <= 0) d += L;
            if (d > 0 && d < best) { best = d; nextIdx = i; }
        }
        if (nextIdx < 0) { setCallout(""); return; }
        var nc = corners[nextIdx];
        var nside = nc.sign < 0 ? "right" : "left";

        // brake flash when a zone trough sits just ahead
        var brake = false;
        for (i = 0; i < zones.length; i++) {
            var dz = ((zones[i].s_trough % L) + L) % L - wrapped;
            if (dz <= 0) dz += L;
            if (dz <= 35) { brake = true; break; }
        }
        setCallout(brake
            ? "BRAKE — Turn " + (nextIdx + 1) + " ahead"
            : "Next: Turn " + (nextIdx + 1) + " — "
              + (nc.class || "corner") + " " + nside, brake);
    }

    /* light corner blocks on the strip as the replay passes them */
    function markPassed(s) {
        var corners = ((card.support || {}).consensus || {}).corners || [];
        corners.forEach(function(c, i) {
            var passed = (s > c.s_end)
                && (c.s_start <= c.s_end || s < c.s_start);
            document.querySelectorAll(
                '.strip-seg[data-type="corner"][data-index="'
                + (i + 1) + '"]')
                .forEach(function(seg) {
                    seg.classList.toggle("passed", passed);
                });
        });
    }

    function clearPassed() {
        document.querySelectorAll(".dna-strip .strip-seg.passed")
            .forEach(function(seg) { seg.classList.remove("passed"); });
    }

    function startReplay() {
        var lap = card.dataset && card.dataset.lap_time_s;
        var traj = card.support && card.support.trajectory;
        var L = traj.length_m;
        withTrackMap(function(tm) {
            replay.map = tm.map;
            setMapInteraction(tm.map, false);
            ensureReplayLayer(tm);
            // drop the camera to the follow altitude — the map's
            // default camera floor is a whole-track overview, far
            // too high to ride along at kart scale
            try {
                tm.map.cameraZoomRange = new mapkit.CameraZoomRange(
                    FOLLOW_CAMERA_M, 5000000);
                tm.map.setCameraDistanceAnimated(FOLLOW_CAMERA_M, true);
            } catch (err) { /* keep the current zoom */ }
            replay.dot.visible = true;
            replay.playing = true;
            replay.t0 = performance.now();
            replay.btn.innerHTML = '<i class="bi bi-pause-fill"></i>'
                + ' Pause';
            if (stripCursor) stripCursor.style.display = "block";
            pulseAt({ lat: traj.points[0][1],        // S/F flash
                      lon: traj.points[0][2] });

            function frame(now) {
                if (!replay.playing) return;
                var elapsed = replay.played
                    + (now - replay.t0) / 1000 * replay.speed;
                if (elapsed >= lap) {
                    stopReplay(true);
                    return;
                }
                var s = elapsed * L / lap;
                var pos = trajAt(traj.points, s);
                if (pos) {
                    replay.dot.lat = pos.lat;
                    replay.dot.lon = pos.lon;
                    drawReplayDot();
                    // keep the dot visible when zoomed in: follow it
                    // (same as the race line comparison)
                    tm.map.setCenterAnimated(
                        new mapkit.Coordinate(pos.lat, pos.lon), false);
                }
                if (stripCursor)
                    stripCursor.style.left = (s / L * 100) + "%";
                updateCallout(s);
                markPassed(s);
                updateElevationCursor(s, true);
                replay.raf = requestAnimationFrame(frame);
            }
            replay.raf = requestAnimationFrame(frame);
        });
    }

    function stopReplay(finished) {
        replay.playing = false;
        cancelAnimationFrame(replay.raf);
        replay.played = 0;
        setMapInteraction(replay.map, true);
        replay.dot.visible = false;
        drawReplayDot();
        hideElevationCursor();
        if (stripCursor) stripCursor.style.display = "none";
        setCallout("");
        clearPassed();
        replay.btn.innerHTML = '<i class="bi bi-play-fill"></i>'
            + ' Replay reference lap';
        if (finished) {
            var traj = card.support && card.support.trajectory;
            if (traj && traj.points.length) {
                pulseAt({ lat: traj.points[0][1],
                          lon: traj.points[0][2] });
                // back to the whole-track overview after the ride
                withTrackMap(function(tm) {
                    if (tm.refit) tm.refit(traj.points.map(function(p) {
                        return { lat: p[1], lon: p[2] };
                    }));
                });
            }
        }
    }

    // ---- elevation profile --------------------------------------------------------

    function loadPlotly(cb, holder) {
        window.BBPlotly.load(cb, holder ? function() {
            hint(holder, "Charts unavailable (Plotly failed to load).");
        } : null);
    }

    function renderElevation(holder, card) {
        var profile = card.support && card.support.elevation
            && card.support.elevation.profile;
        if (!profile || !profile.points || profile.points.length < 2) return;
        holder.appendChild(el("div", "dna-strip-hint",
            "Elevation profile"));
        var chartDiv = el("div", "dna-elevation");
        holder.appendChild(chartDiv);
        var xs = profile.points.map(function(p) { return p[0]; });
        var ys = profile.points.map(function(p) { return p[1]; });
        Plotly.react(chartDiv, [{
            x: xs, y: ys, mode: "lines",
            line: { color: "#3b82f6", width: 2, shape: "spline" },
            fill: "tozeroy", fillcolor: "rgba(59,130,246,0.08)"
        }, {
            // the player cursor — hidden until the lap plays or the
            // strip is scrubbed
            x: [null], y: [null], mode: "markers",
            marker: { size: 9, color: "#f59e0b",
                      line: { color: "#fff", width: 2 } },
            hoverinfo: "skip", showlegend: false, visible: false
        }], {
            margin: { l: 45, r: 10, t: 5, b: 24 },
            xaxis: { title: { text: "Distance (m)" },
                     gridcolor: "rgba(128,128,128,0.15)" },
            yaxis: { gridcolor: "rgba(128,128,128,0.15)" },
            paper_bgcolor: "transparent",
            plot_bgcolor: "transparent",
            font: { size: 10 },
            showlegend: false
        }, { displayModeBar: false, responsive: true });
        elevationChart = chartDiv;
        elevationPoints = profile.points;
        elevationLastUpdate = 0;
    }

    /* move the elevation cursor to a lap-frame s position: interpolate
     * the profile grid there and restyle the marker trace. Throttled
     * during playback (Plotly restyles are not free); the scrubber
     * calls it the same way — 100 ms is plenty for a dot to read as
     * moving with the lap. */
    function updateElevationCursor(s, throttle) {
        if (!elevationChart || !elevationPoints) return;
        var now = performance.now();
        if (throttle && now - elevationLastUpdate < 100) return;
        elevationLastUpdate = now;
        var pts = elevationPoints;
        var span = pts[pts.length - 1][0];
        if (!(span > 0)) return;
        var wrapped = ((s % span) + span) % span;
        var lo = 0, hi = pts.length - 1;
        while (hi - lo > 1) {
            var mid = (lo + hi) >> 1;
            if (pts[mid][0] <= wrapped) lo = mid; else hi = mid;
        }
        var a = pts[lo], b = pts[hi];
        var frac = (wrapped - a[0]) / (b[0] - a[0] || 1);
        var h = a[1] + frac * (b[1] - a[1]);
        Plotly.restyle(elevationChart,
            { x: [[wrapped]], y: [[h]], visible: true }, [1]);
    }

    function hideElevationCursor() {
        if (!elevationChart) return;
        Plotly.restyle(elevationChart, { visible: false }, [1]);
    }

    // ---- card rendering ---------------------------------------------------------

    function datasetLine(card) {
        var d = card.dataset || {};
        var parts = ["admin-selected reference lap"];
        if (d.lap_number !== null && d.lap_number !== undefined)
            parts.push("lap " + d.lap_number);
        if (d.lap_time_s) parts.push(d.lap_time_s + "s");
        if (d.date) parts.push(d.date);
        if (d.device) parts.push(d.device);
        return parts.join(" · ");
    }

    function renderHeader(body, card) {
        var meta = el("div",
            "text-muted d-flex flex-wrap align-items-baseline gap-2 mb-2");
        meta.style.fontSize = "0.8rem";
        meta.appendChild(el("span", null, datasetLine(card)));
        if (card.reference_ok === false) {
            var broken = el("div", "text-warning");
            broken.textContent = "⚠ reference lap is no longer usable — "
                + (card.reference_error || "it will be re-picked");
            meta.appendChild(broken);
        }
        renderComparison(meta, card);
        if (card.computed_at)
            meta.appendChild(el("div", null,
                "computed " + card.computed_at.slice(0, 10)
                + " · methodology v" + card.methodology_version));
        body.appendChild(meta);
    }

    function render() {
        mainSlot.innerHTML = "";
        var mainCard = document.getElementById("dna-main-card");
        if (mainCard) mainCard.hidden = false;

        // the player (play/pause, speed, callout + the lap strip as
        // the scrubber, and the elevation profile with its synced
        // cursor) renders into #dna-player under the map when the
        // template provides it — the controls belong next to the
        // map they drive, especially on mobile where the content
        // column is a long scroll away
        var player = playerSlot || mainSlot;
        renderReplayControls(player, card);
        renderLapStrip(player, card);
        loadPlotly(function() {
            renderElevation(player, card);
        }, player);

        renderHeader(mainSlot, card);
        renderSummary(mainSlot, card);
        renderDrivingNotes(mainSlot, card);

        if (lowerSlot) {
            lowerSlot.innerHTML = "";
            renderCorners(lowerSlot, card);
            renderDetails(lowerSlot, card);
            var lowerCard = document.getElementById("dna-lower-card");
            if (lowerCard) lowerCard.hidden = false;
        }

        addDnaOverlays(card);
    }

    // ---- skeleton while loading ----------------------------------------------------

    function showSkeleton() {
        mainSlot.innerHTML = "";
        var block = el("div", "dna-skel");
        for (var i = 0; i < 3; i++) {
            block.appendChild(el("div", "dna-skel-bar"));
        }
        mainSlot.appendChild(block);
        var mainCard = document.getElementById("dna-main-card");
        if (mainCard) mainCard.hidden = false;
    }

    // ---- quiet states ---------------------------------------------------------------

    function showUnavailable() {
        mainSlot.innerHTML = "";
        mainSlot.appendChild(el("div", "text-muted",
            "Track DNA isn't available for this circuit yet — it needs an "
            + "admin-selected reference lap."));
    }

    function showError() {
        mainSlot.innerHTML = "";
        var alert = el("div", "alert alert-warning mb-0");
        alert.textContent = "Couldn't load Track DNA — try refreshing "
            + "the page.";
        mainSlot.appendChild(alert);
    }

    function init() {
        container = document.getElementById("track-dna");
        if (!container) return;
        mainSlot = container.querySelector("#dna-main") || container;
        lowerSlot = container.querySelector("#dna-lower");
        playerSlot = container.querySelector("#dna-player");
        trackId = parseInt(container.dataset.trackId, 10);
        var best = parseFloat(container.dataset.userBestLap);
        userBestLap = isFinite(best) ? best : null;
        var cs = parseInt(container.dataset.compareSession, 10);
        compareSessionId = isFinite(cs) ? cs : null;

        var timer = setTimeout(function() { showSkeleton(); }, 200);

        api("/dna").then(function(payload) {
            clearTimeout(timer);
            if (!payload || !payload.card) {
                showUnavailable();
                return;
            }
            card = payload.card;
            // one numbering everywhere (driving notes, lap strip,
            // corner table, map labels): corners in apex order
            // along the lap from s=0
            var cons = card.support && card.support.consensus;
            if (cons && cons.corners) {
                cons.corners.sort(function(a, b) {
                    return a.s_apex - b.s_apex;
                });
            }
            render();
        }).catch(function(err) {
            clearTimeout(timer);
            // surface the real cause (HTTP failure or a render bug)
            // in the console — the alert alone hides too much
            if (window.console && console.error) console.error(err);
            showError();
        });
    }

    return { init: init };
})();

window.TrackDNA.init();
