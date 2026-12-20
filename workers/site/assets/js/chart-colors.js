// Colours and dark mode for the dashboards' ECharts charts.
//
// Loaded right after static/js/echarts.js, as a plain blocking script and
// on its own, not in gf.js: each dashboard's inline script draws its chart
// as the page is parsed, before any deferred script runs, and reads
// gfChartColors and the patched echarts.init below.
//
// gfChartColors is the series palette: Google Charts' default colours.
var gfChartColors = ["#3366CC", "#DC3912", "#FF9900", "#109618", "#990099", "#3B3EAC", "#0099C6", "#DD4477", "#66AA00", "#B82E2E", "#316395", "#994499", "#22AA99", "#AAAA11", "#6633CC", "#E67300", "#8B0707", "#329262", "#5574A6", "#3B3EAC"];

// In dark mode (on a page with a dark theme, see page.njk's color-scheme
// meta) every chart is drawn with ECharts' built-in dark theme on a
// transparent background, so it sits on the page's own dark colour.
if (window.echarts && document.querySelector('meta[name="color-scheme"][content~="dark"]') && matchMedia('(prefers-color-scheme: dark)').matches) {
    const gfEchartsInit = echarts.init;
    echarts.init = function (dom, theme, opts) {
        const chart = gfEchartsInit(dom, theme || 'dark', opts);
        const setOption = chart.setOption;
        chart.setOption = function (option) {
            if (option && !option.backgroundColor) option.backgroundColor = 'transparent';
            return setOption.apply(chart, arguments);
        };
        return chart;
    };
}
