/* Lap-time progression chart (track detail page).
 *
 * Renders the user's best lap per session at this track as a
 * Plotly line chart — the "am I getting faster" view the flat
 * sessions table can't give. Data arrives server-rendered in
 * #lap-progression's data-laps attribute as [{date, lap, id}, ...]
 * oldest first. Points are clickable and open that session's
 * dashboard; the best lap is highlighted green. */
(function() {
    var holder = document.getElementById("lap-progression");
    if (!holder) return;
    var laps;
    try { laps = JSON.parse(holder.dataset.laps || "[]"); }
    catch (e) { return; }
    if (!laps.length || laps.length < 2) return;

    function fmtLap(t) {
        var m = Math.floor(t / 60);
        var s = t - 60 * m;
        return m + ":" + (s < 10 ? "0" : "") + s.toFixed(3);
    }

    var best = Math.min.apply(null, laps.map(function(l) {
        return l.lap;
    }));
    var xs = laps.map(function(l) { return l.date; });
    var ys = laps.map(function(l) { return l.lap; });

    window.BBPlotly.load(function() {
        Plotly.react(holder, [{
            x: xs, y: ys, mode: "lines+markers",
            line: { color: "#3b82f6", width: 2, shape: "spline" },
            marker: {
                size: 8,
                color: laps.map(function(l) {
                    return l.lap === best ? "#22c55e" : "#3b82f6";
                }),
                line: { width: 1, color: "#0d1117" }
            },
            customdata: laps.map(function(l) {
                return [l.id, fmtLap(l.lap)];
            }),
            hovertemplate: "%{x}<br>%{customdata[1]}<extra></extra>"
        }], {
            margin: { l: 60, r: 10, t: 10, b: 32 },
            xaxis: { type: "category",
                     gridcolor: "rgba(128,128,128,0.15)" },
            yaxis: { title: { text: "Best lap (s)" },
                     gridcolor: "rgba(128,128,128,0.15)" },
            paper_bgcolor: "transparent",
            plot_bgcolor: "transparent",
            font: { size: 11 },
            showlegend: false
        }, { displayModeBar: false, responsive: true });

        holder.on("plotly_click", function(ev) {
            var pt = ev.points && ev.points[0];
            if (pt && pt.customdata && pt.customdata[0])
                window.location.href = "/dashboard/" + pt.customdata[0];
        });
    }, function() {
        holder.textContent = "Chart unavailable (Plotly failed to load).";
        holder.className = "text-muted";
    });
})();
