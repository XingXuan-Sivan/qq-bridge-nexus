// 侧栏折叠引导（CSP 友好）：把上次的折叠状态在样式表之前写到 <html data-sidebar>。
// 与 theme-boot.js 同一个理由：等 components/sidebar 的模块跑起来再写，首屏会先按展开渲染、
// 再跳一下收起（模块脚本要等整份 import 图加载完）。所以 index.html 里用普通 <script src>，
// 放在 <link rel="stylesheet"> 之前；sidebar.js 之后只做状态同步与无障碍。
(function () {
  var state;
  try {
    var saved = localStorage.getItem('qq-console-sidebar');
    state = saved === 'collapsed' || saved === 'expanded' ? saved : 'expanded';
  } catch (error) {
    state = 'expanded';
  }
  document.documentElement.dataset.sidebar = state;
})();
