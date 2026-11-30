/* Shared lazy Plotly loader.
 *
 * Pages that need Plotly call window.BBPlotly.load(cb, onFail).
 * The CDN script is appended at most once no matter how many
 * callers race (e.g. the DNA card and the lap-progression chart
 * on the same page). */
window.BBPlotly = (function() {
    var SRC = "https://cdn.plot.ly/plotly-3.4.0.min.js";
    var INTEGRITY = "sha384-pFOQ7loGBChmUyS4Tszy+he8OWeYkwTFjc2xii4aJUWWiGwf2u2OEc04T5iDRpMp";
    var pending = null;

    function load(cb, onFail) {
        if (window.Plotly) { cb(); return; }
        if (!pending) {
            pending = new Promise(function(resolve, reject) {
                var script = document.createElement("script");
                script.src = SRC;
                script.integrity = INTEGRITY;
                script.crossOrigin = "anonymous";
                script.onload = resolve;
                script.onerror = reject;
                document.head.appendChild(script);
            });
        }
        pending.then(cb, function() {
            if (onFail) onFail();
        });
    }

    return { load: load };
})();
