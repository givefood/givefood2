var gfChartColors = ["#3366CC", "#DC3912", "#FF9900", "#109618", "#990099", "#3B3EAC", "#0099C6", "#DD4477", "#66AA00", "#B82E2E", "#316395", "#994499", "#22AA99", "#AAAA11", "#6633CC", "#E67300", "#8B0707", "#329262", "#5574A6", "#3B3EAC"];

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
